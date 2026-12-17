import { projectItemLookup, sourceRangeMediaEndError } from "./source-range-bounds.js";
import { sourceRangeProperties, sourceRangeError, type SourceRangeArgs } from "../bridge/source-range.js";
import { pointUnitsError } from "./point-units.js";
import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";
import { sendCommand, BridgeOptions } from "../bridge/file-bridge.js";
import { AUDIO_KEYFRAME_READBACK, dbToPremiereLevel, PREMIERE_MAX_LEVEL_DB } from "./audio.js";
import type { UxpWebSocketBridge } from "../bridge/uxp-websocket-bridge.js";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CAPTION_EXPORT_FORMATS, countTtmlCues, parseSubtitles, writeCaptions, type CaptionExportFormat } from "../ai/caption-export.js";
import { resolveContainedOutputPath } from "./caption-authoring.js";

type CaptionExportRequest = { format: CaptionExportFormat; output_path: string; approved_workspace_path: string; track_index?: number };

function parseCaptionExportRequest(value: unknown): CaptionExportRequest | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("export must be an object with format, output_path and approved_workspace_path");
  const raw = value as Record<string, unknown>;
  const format = raw.format;
  if (typeof format !== "string" || !(CAPTION_EXPORT_FORMATS as readonly string[]).includes(format)) throw new Error(`export.format must be one of: ${CAPTION_EXPORT_FORMATS.join(", ")}`);
  if (typeof raw.output_path !== "string" || typeof raw.approved_workspace_path !== "string") throw new Error("export.output_path and export.approved_workspace_path are required");
  if (raw.track_index !== undefined && (!Number.isInteger(raw.track_index) || (raw.track_index as number) < 0)) throw new Error("export.track_index must be a non-negative integer");
  const target = resolveContainedOutputPath(raw.approved_workspace_path, raw.output_path);
  if (path.extname(target).toLocaleLowerCase() !== `.${format}`) throw new Error(`export.output_path must end in .${format}`);
  return { format: format as CaptionExportFormat, output_path: raw.output_path, approved_workspace_path: raw.approved_workspace_path, ...(raw.track_index !== undefined ? { track_index: raw.track_index as number } : {}) };
}

type HostCaption = { trackIndex?: unknown; startSeconds?: unknown; endSeconds?: unknown; text?: unknown };
type QaReadyCue = { start_seconds: number; end_seconds: number; text: string };

/** Captions with finite start, end after start, and non-empty text, in QA shape; null if any caption is unreadable. */
function readableCaptionCues(captions: HostCaption[]): QaReadyCue[] | null {
  if (!captions.length) return null;
  const cues: QaReadyCue[] = [];
  for (const c of captions) {
    if (typeof c.startSeconds !== "number" || typeof c.endSeconds !== "number" || !Number.isFinite(c.startSeconds) || !Number.isFinite(c.endSeconds)) return null;
    if (c.endSeconds <= c.startSeconds || typeof c.text !== "string" || !c.text.trim()) return null;
    cues.push({ start_seconds: c.startSeconds, end_seconds: c.endSeconds, text: c.text });
  }
  return cues;
}

const captionTrackOf = (c: HostCaption): number => (typeof c.trackIndex === "number" ? c.trackIndex : 0);

/** Readable cues per caption track (tracks with an unreadable caption are left out), in track order. */
function cuesByTrack(captions: HostCaption[]): Array<{ track_index: number; cues: QaReadyCue[] }> {
  const indices = [...new Set(captions.map(captionTrackOf))].sort((a, b) => a - b);
  const out: Array<{ track_index: number; cues: QaReadyCue[] }> = [];
  for (const index of indices) {
    const cues = readableCaptionCues(captions.filter((c) => captionTrackOf(c) === index));
    if (cues) out.push({ track_index: index, cues });
  }
  return out;
}

function exportReadableCaptions(request: CaptionExportRequest, captions: HostCaption[], trackCount: number) {
  const tracks = new Set(captions.map(captionTrackOf));
  let chosen = captions;
  if (request.track_index !== undefined) {
    const known = Math.max(trackCount, tracks.size ? Math.max(...tracks) + 1 : 0);
    if (known > 0 && request.track_index >= known) {
      return { written: false, refused: true, reason: `export.track_index ${request.track_index} matches no caption track: the host reports ${known} caption track${known === 1 ? "" : "s"} (index 0${known > 1 ? ` to ${known - 1}` : ""}). Nothing was exported.` };
    }
    chosen = captions.filter((c) => c.trackIndex === request.track_index);
  } else if (tracks.size > 1) return { written: false, refused: true, reason: `The sequence has captions on ${tracks.size} caption tracks; pass export.track_index to choose one.` };
  const cues = readableCaptionCues(chosen);
  if (!cues) {
    return {
      written: false,
      refused: true,
      reason: "This Premiere host did not expose text and start/end times for every caption, so nothing was exported: most CEP builds expose no caption text. Export from the plan file or the SRT that create_caption_track import_plan wrote, or use Premiere's File > Export > Captions by hand.",
    };
  }
  const exportCues = cues.map((c) => ({ start: c.start_seconds, end: c.end_seconds, lines: c.text.split(/\r\n?|\n/) }));
  const out = writeCaptions(request.format, exportCues);
  const target = resolveContainedOutputPath(request.approved_workspace_path, request.output_path);
  writeFileSync(target, out.text, { encoding: "utf8", flag: "wx" });
  const text = readFileSync(target, "utf8");
  const readback = request.format === "ttml" ? countTtmlCues(text) : parseSubtitles(text, request.format).cues.length;
  return {
    written: readback === cues.length,
    refused: false,
    format: request.format,
    path: target,
    bytes: Buffer.byteLength(out.text, "utf8"),
    cue_count: cues.length,
    cue_count_readback: readback,
    warnings: out.warnings,
  };
}

type BatchTimelineClip = SourceRangeArgs & {
  item_id: string;
  track_index?: number;
  start_seconds?: number;
  audio_track_index?: number;
};

type DuckingWindow = {
  start_seconds: number;
  end_seconds: number;
  ducked_db: number;
};

type ClipPropertyBatchItem = {
  units?: "pixels" | "normalized";
  node_id: string;
  opacity?: number;
  scale?: number;
  position_x?: number;
  position_y?: number;
  rotation?: number;
  speed?: number;
};

function finiteNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function finiteNonNegativeNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function resultFromUxp(
  bridge: UxpWebSocketBridge,
  command: string,
  args: Record<string, unknown>,
) {
  return bridge.request(command, args)
    .then((result) => ({ success: true, data: { backend: "uxp", result } }))
    .catch((error: unknown) => ({
      success: false,
      error: error instanceof Error ? error.message : String(error),
    }));
}

/**
 * Tools that close concrete interoperability gaps without pretending CEP can
 * safely automate Premiere APIs which open modal UI or block the panel.
 */
export function getCompetitorGapTools(
  bridgeOptions: BridgeOptions,
  uxpBridge?: UxpWebSocketBridge,
) {
  return {
    import_edl: {
      description:
        "Unavailable by design: CMX 3600 EDL import opens Premiere UI that can block the CEP bridge. No import is attempted; convert the EDL to FCP7 XML and use import_fcp_xml for unattended interchange.",
      parameters: {
        type: "object" as const,
        properties: {
          file_path: {
            type: "string",
            description: "Absolute path to the CMX 3600 .edl file that was requested for import.",
          },
        },
        required: ["file_path"],
      },
      handler: async (args: { file_path: string }) => ({
        success: false,
        error:
          "CMX 3600 EDL import is not run through the unattended CEP bridge because Premiere can open an interactive sequence/source-media dialog and block the panel. No mutation was attempted. Convert '" +
          args.file_path +
          "' to FCP7 XML, then call import_fcp_xml.",
      }),
    },

    add_to_timeline_batch: {
      description:
        "Optionally supply paired source_in_seconds/source_out_seconds per clip, with source/restoration readback. Insert up to 32 project items with insert-edit semantics in one validated CEP request. Experimental QE sync-lock handling may ripple or split earlier placements. The tool preflights items and tracks, then verifies every placement again in the final sequence; changed placements return committed_unverified with their observed final positions.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          clips: {
            type: "array",
            minItems: 1,
            maxItems: 32,
            description:
              "Ordered placements. They use the same insert-edit semantics as add_to_timeline; later placements must not share a target video-track start time.",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                ...sourceRangeProperties,
                item_id: { type: "string", minLength: 1, maxLength: 512, description: "Project item node ID or unique name." },
                track_index: { type: "integer", minimum: 0, description: "Video track index (defaults to 0)." },
                start_seconds: { type: "number", minimum: 0, description: "Timeline insertion time in seconds (defaults to 0)." },
                audio_track_index: { type: "integer", minimum: 0, description: "Audio target for linked source audio (defaults to 0)." },
              },
              required: ["item_id"],
            },
          },
        },
        required: ["clips"],
      },
      handler: async (args: { clips: BatchTimelineClip[] }) => {
        if (!Array.isArray(args.clips) || args.clips.length < 1 || args.clips.length > 32) {
          return { success: false, error: "clips must contain between 1 and 32 placements." };
        }

        const starts = new Set<string>();
        const clips: Array<Required<Omit<BatchTimelineClip,keyof SourceRangeArgs>> & SourceRangeArgs> = [];
        for (let index = 0; index < args.clips.length; index++) {
          const item = args.clips[index];
          const rangeError=sourceRangeError(item??{});if(rangeError)return {success:false,error:`clips[${index}]: ${rangeError}`,data:{outcome:"not_applied",mutationAttempted:false}};
          const trackIndex = item.track_index ?? 0;
          const startSeconds = item.start_seconds ?? 0;
          const audioTrackIndex = item.audio_track_index ?? 0;
          if (!item || typeof item.item_id !== "string" || item.item_id.length < 1 || item.item_id.length > 512) {
            return { success: false, error: `clips[${index}].item_id must be a non-empty string no longer than 512 characters.` };
          }
          if (!finiteNonNegativeInteger(trackIndex) || !finiteNonNegativeInteger(audioTrackIndex) || !finiteNonNegativeNumber(startSeconds)) {
            return {
              success: false,
              error: `clips[${index}] requires non-negative integer track indexes and a finite non-negative start_seconds.`,
            };
          }
          // Equal-time insertions on the same video track are order-dependent.
          // Refuse them rather than silently producing a different edit.
          const startKey = `${trackIndex}:${startSeconds}`;
          if (starts.has(startKey)) {
            return {
              success: false,
              error: `clips[${index}] shares video track ${trackIndex} and start_seconds ${startSeconds} with another placement; split this into explicit sequential edits.`,
            };
          }
          starts.add(startKey);
          clips.push({ item_id: item.item_id, track_index: trackIndex, start_seconds: startSeconds, audio_track_index: audioTrackIndex, ...(item.source_in_seconds===undefined?{}:{source_in_seconds:item.source_in_seconds,source_out_seconds:item.source_out_seconds}) });
        }
        const mediaEndError = await sourceRangeMediaEndError(bridgeOptions, args.clips.map((clip, index) => ({ expression: projectItemLookup(clip.item_id), range: clip, label: `clips[${index}]: ` })));
        if (mediaEndError) return { success: false, error: mediaEndError, data: { outcome: "not_applied", mutationAttempted: false } };

        // Ascending positions reduce shifting on the same track, but inserts on
        // other sync-locked tracks can still split or move earlier placements.
        clips.sort((left, right) => left.start_seconds - right.start_seconds);
        const emittedClips = clips.map((item) => `
          {
            itemId: "${escapeForExtendScript(item.item_id)}",
            trackIndex: ${item.track_index},
            startSeconds: ${item.start_seconds},
            audioTrackIndex: ${item.audio_track_index},
            sourceInTicks: ${item.source_in_seconds===undefined?"null":`__secondsToTicks(${item.source_in_seconds})`},
            sourceOutTicks: ${item.source_out_seconds===undefined?"null":`__secondsToTicks(${item.source_out_seconds})`}
          }`).join(",");

        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");
          var placements = [${emittedClips}];
          var i;

          function expectedStream(item, mediaType) {
            try {
              var span = parseFloat(item.getOutPoint(mediaType).ticks) - parseFloat(item.getInPoint(mediaType).ticks);
              return !isFinite(span) || span !== 0;
            } catch (eStreamSpan) { return true; }
          }

          // Preflight every mutable dependency before the first insert. This
          // avoids the common partial batch caused by a typo late in the list.
          for (i = 0; i < placements.length; i++) {
            var preflight = placements[i];
            if (!seq.videoTracks[preflight.trackIndex]) {
              return __error("Video track index " + preflight.trackIndex + " is out of range for placement " + i + ". No placement was attempted.");
            }
            if (!seq.audioTracks[preflight.audioTrackIndex]) {
              return __error("Audio track index " + preflight.audioTrackIndex + " is out of range for placement " + i + ". No placement was attempted.");
            }
            preflight.item = __findProjectItem(preflight.itemId);
            if (!preflight.item) {
              return __error("Project item not found for placement " + i + ": " + preflight.itemId + ". No placement was attempted.");
            }
            if(preflight.sourceInTicks!==null&&!__sourceRangeCanRestore(seq,preflight.item,preflight.trackIndex,preflight.audioTrackIndex))return __refuse("Source marks for placement "+i+" cannot be restored reliably; no batch write attempted");
            preflight.expectedVideo = expectedStream(preflight.item, 1);
            preflight.expectedAudio = expectedStream(preflight.item, 2);
          }

          var results = [];
          var placementSnapshots = [];
          function readFinalPlacements() {
            var finalPlacements = [];
            var driftedPlacements = [];
            for (var ri = 0; ri < placementSnapshots.length; ri++) {
              var snapshot = placementSnapshots[ri];
              var finalComponents = [];
              var allVerified = snapshot.components.length > 0;
              var verifiedVideo = false;
              var verifiedAudio = false;
              for (var rj = 0; rj < snapshot.components.length; rj++) {
                var component = snapshot.components[rj];
                var finalTrack = null;
                var finalClip = null;
                try {
                  finalTrack = component.type === "video" ? seq.videoTracks[component.trackIndex] : seq.audioTracks[component.trackIndex];
                  for (var rk = 0; finalTrack && rk < finalTrack.clips.numItems; rk++) {
                    if (String(finalTrack.clips[rk].nodeId) === component.nodeId) { finalClip = finalTrack.clips[rk]; break; }
                  }
                } catch (eFinalTrack) {
                  finalClip = null;
                }
                var finalStartTicks = NaN;
                var finalEndTicks = NaN;
                try { if (finalClip) { finalStartTicks = parseFloat(finalClip.start.ticks); finalEndTicks = parseFloat(finalClip.end.ticks); } } catch (eFinalSpan) {}
                var finalSourceId = "";
                try { finalSourceId = String(finalClip.projectItem.nodeId); } catch (eFinalSource) {}
                var componentVerified = !!finalClip && finalSourceId === component.itemId &&
                  isFinite(component.startTicks) && isFinite(component.endTicks) &&
                  isFinite(finalStartTicks) && isFinite(finalEndTicks) &&
                  Math.abs(finalStartTicks - component.startTicks) <= __TICK_MATCH_TOL &&
                  Math.abs(finalEndTicks - component.endTicks) <= __TICK_MATCH_TOL;
                if(componentVerified&&snapshot.sourceRange){try{var sourceIn=Number(finalClip.inPoint.ticks),sourceOut=Number(finalClip.outPoint.ticks),half=Number(seq.timebase)/2;componentVerified=isFinite(sourceIn)&&isFinite(sourceOut)&&Math.abs(sourceIn-Number(snapshot.sourceRange.requested.inTicks))<=half&&Math.abs(sourceOut-Number(snapshot.sourceRange.requested.outTicks))<=half;}catch(sourceRangeError){componentVerified=false;}}
                if (!componentVerified) allVerified = false;
                else if (component.type === "video") verifiedVideo = true;
                else if (component.type === "audio") verifiedAudio = true;
                finalComponents.push({
                  type: component.type, trackIndex: component.trackIndex, nodeId: component.nodeId,
                  finalStartSeconds: finalClip && isFinite(finalStartTicks) ? __ticksToSeconds(finalStartTicks) : null,
                  finalEndSeconds: finalClip && isFinite(finalEndTicks) ? __ticksToSeconds(finalEndTicks) : null,
                  finalVerified: componentVerified
                });
              }
              var missingStreams = [];
              if (snapshot.expectedVideo && !verifiedVideo) missingStreams.push("video");
              if (snapshot.expectedAudio && !verifiedAudio) missingStreams.push("audio");
              if (missingStreams.length) allVerified = false;
              var primary = finalComponents[0] || null;
              var finalPlacement = {
                item: results[ri].item, itemId: results[ri].itemId,
                videoTrackIndex: results[ri].videoTrackIndex,
                audioTrackIndex: results[ri].audioTrackIndex,
                verifiedTrackType: results[ri].verifiedTrackType,
                requestedStartSeconds: results[ri].requestedStartSeconds,
                actualStartSeconds: results[ri].actualStartSeconds,
                finalStartSeconds: primary ? primary.finalStartSeconds : null,
                finalEndSeconds: primary ? primary.finalEndSeconds : null,
                insertedTrackItems: results[ri].insertedTrackItems,
                finalComponents: finalComponents,
                missingStreams: missingStreams,
                finalVerified: allVerified
              };
              if(snapshot.sourceRange)finalPlacement.sourceRange=snapshot.sourceRange;
              finalPlacements.push(finalPlacement);
              if (!allVerified) driftedPlacements.push({ index: ri, item: results[ri].item, finalStartSeconds: finalPlacement.finalStartSeconds, finalEndSeconds: finalPlacement.finalEndSeconds, finalComponents: finalComponents });
            }
            return { placements: finalPlacements, driftedPlacements: driftedPlacements };
          }
          for (i = 0; i < placements.length; i++) {
            var placement = placements[i];
            var videoTrack = seq.videoTracks[placement.trackIndex];
            var audioTrack = seq.audioTracks.numTracks > 0 ? seq.audioTracks[placement.audioTrackIndex] : null;
            var beforeVideoIds = {};
            var beforeAudioIds = {};
            var c;
            for (c = 0; c < videoTrack.clips.numItems; c++) beforeVideoIds[videoTrack.clips[c].nodeId] = true;
            if (audioTrack) {
              for (c = 0; c < audioTrack.clips.numItems; c++) beforeAudioIds[audioTrack.clips[c].nodeId] = true;
            }

            try {
              var placementStartTicks = __secondsToTickDigits(placement.startSeconds);
              var performPlacement = function () { return __insertClipHonoringSyncLock(seq, placement.item, placementStartTicks, placement.trackIndex, placement.audioTrackIndex, "sync_locked"); };
              var outcome = placement.sourceInTicks === null ? performPlacement() : __placeWithSourceRange(seq, placement.item, placementStartTicks, placement.trackIndex, placement.audioTrackIndex, placement.sourceInTicks, placement.sourceOutTicks, performPlacement);
              if (!outcome.ok) {
                var partialFailure = readFinalPlacements();
                return __error("Batch insertion " + i + " failed after " + results.length + " completed placement(s): " + outcome.error,
                  outcome.changed || results.length ? { timelineChanged: true, outcome: "committed_unverified", verified: false, displacedTails: outcome.displacedTails, placedOn: outcome.placedOn, missingStreams: outcome.missingStreams, failedPlacement: i, completedPlacements: partialFailure.placements, driftedPlacements: partialFailure.driftedPlacements } : null);
              }
            } catch (insertError) {
              var partialThrow = readFinalPlacements();
              return __error("Batch insertion " + i + " threw after " + results.length + " completed placement(s): " + insertError.toString(),
                { timelineChanged: true, outcome: "committed_unverified", verified: false, failedPlacement: i, completedPlacements: partialThrow.placements, driftedPlacements: partialThrow.driftedPlacements });
            }

            var matched = null;
            var matchedType = null;
            var insertedComponents = [];
            var requestedTicks = __secondsToTicks(placement.startSeconds);
            var matchFrameTicks = parseFloat(seq.timebase);
            if (!matchFrameTicks || isNaN(matchFrameTicks)) matchFrameTicks = TICKS_PER_SECOND / 24;
            var addedCount = 0;
            for (c = 0; c < videoTrack.clips.numItems; c++) {
              var videoClip = videoTrack.clips[c];
              if (!beforeVideoIds[videoClip.nodeId]) {
                addedCount++;
                if (videoClip.projectItem && videoClip.projectItem.nodeId === placement.item.nodeId &&
                    Math.abs(parseFloat(videoClip.start.ticks) - requestedTicks) < matchFrameTicks) {
                  insertedComponents.push({ nodeId: String(videoClip.nodeId), itemId: String(placement.item.nodeId), type: "video", trackIndex: placement.trackIndex, startTicks: parseFloat(videoClip.start.ticks), endTicks: parseFloat(videoClip.end.ticks) });
                  if (!matched) { matched = videoClip; matchedType = "video"; }
                }
              }
            }
            if (audioTrack) {
              for (c = 0; c < audioTrack.clips.numItems; c++) {
                var audioClip = audioTrack.clips[c];
                if (!beforeAudioIds[audioClip.nodeId]) {
                  addedCount++;
                  if (audioClip.projectItem && audioClip.projectItem.nodeId === placement.item.nodeId &&
                      Math.abs(parseFloat(audioClip.start.ticks) - requestedTicks) < matchFrameTicks) {
                    insertedComponents.push({ nodeId: String(audioClip.nodeId), itemId: String(placement.item.nodeId), type: "audio", trackIndex: placement.audioTrackIndex, startTicks: parseFloat(audioClip.start.ticks), endTicks: parseFloat(audioClip.end.ticks) });
                    if (!matched) { matched = audioClip; matchedType = "audio"; }
                  }
                }
              }
            }
            if (!matched) {
              var missingPartial = readFinalPlacements();
              return __error("Batch insertion " + i + " did not produce the requested project item after " + results.length + " completed placement(s). The batch is not reported as verified.",
                { timelineChanged: true, outcome: "committed_unverified", verified: false, failedPlacement: i, completedPlacements: missingPartial.placements, driftedPlacements: missingPartial.driftedPlacements });
            }
            var frameTicks = parseFloat(seq.timebase);
            if (!frameTicks || isNaN(frameTicks)) frameTicks = TICKS_PER_SECOND / 24;
            var tolerance = __ticksToSeconds(frameTicks);
            var actualStart = __ticksToSeconds(matched.start.ticks);
            if (Math.abs(actualStart - placement.startSeconds) > tolerance) {
              var wrongStartPartial = readFinalPlacements();
              return __error("Batch insertion " + i + " landed at " + actualStart + "s instead of " + placement.startSeconds + "s after " + results.length + " completed placement(s). The batch is not reported as verified.",
                { timelineChanged: true, outcome: "committed_unverified", verified: false, failedPlacement: i, completedPlacements: wrongStartPartial.placements, driftedPlacements: wrongStartPartial.driftedPlacements });
            }
            placementSnapshots.push({ components: insertedComponents, expectedVideo: placement.expectedVideo, expectedAudio: placement.expectedAudio, sourceRange:outcome.sourceRange||null });
            results.push({
              item: placement.item.name,
              itemId: placement.item.nodeId,
              videoTrackIndex: placement.trackIndex,
              audioTrackIndex: placement.audioTrackIndex,
              verifiedTrackType: matchedType,
              requestedStartSeconds: placement.startSeconds,
              actualStartSeconds: actualStart,
              insertedTrackItems: addedCount
            });
          }

          var finalReadback = readFinalPlacements();
          if (finalReadback.driftedPlacements.length) {
            return __error("Batch inserts changed " + finalReadback.driftedPlacements.length + " earlier placement(s) after their initial readback. The timeline changed; inspect the final sequence and use Undo if needed.",
              { timelineChanged: true, outcome: "committed_unverified", verified: false, placementCount: results.length, placements: finalReadback.placements, driftedPlacements: finalReadback.driftedPlacements });
          }
          return __result({ inserted: true, verified: true, placementCount: results.length, placements: finalReadback.placements });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    crop_clip: {
      description:
        "Apply or update Premiere's Crop effect on one video clip and read back every requested value. Adding Crop uses the legacy QE catalog only when the clip does not already contain it.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          node_id: { type: "string", minLength: 1, maxLength: 512, description: "Timeline video-clip node ID." },
          left: { type: "number", minimum: 0, maximum: 100, description: "Percent cropped from the left edge." },
          right: { type: "number", minimum: 0, maximum: 100, description: "Percent cropped from the right edge." },
          top: { type: "number", minimum: 0, maximum: 100, description: "Percent cropped from the top edge." },
          bottom: { type: "number", minimum: 0, maximum: 100, description: "Percent cropped from the bottom edge." },
          edge_feather: { type: "number", minimum: 0, maximum: 100, description: "Crop edge feather percentage." },
          zoom: { type: "boolean", description: "Whether Crop should scale the remaining image to fill the frame." },
        },
        required: ["node_id"],
      },
      handler: async (args: {
        node_id: string;
        left?: number;
        right?: number;
        top?: number;
        bottom?: number;
        edge_feather?: number;
        zoom?: boolean;
      }) => {
        const numeric = [args.left, args.right, args.top, args.bottom, args.edge_feather];
        if (!args.node_id || numeric.some((value) => value !== undefined && (!finiteNumber(value) || value < 0 || value > 100))) {
          return { success: false, error: "node_id is required and crop percentages must be finite numbers from 0 through 100." };
        }
        if (numeric.every((value) => value === undefined) && args.zoom === undefined) {
          return { success: false, error: "crop_clip requires at least one crop value or zoom setting; no effect was added." };
        }

        const changes: Array<{ name: string; value: string }> = [];
        if (args.left !== undefined) changes.push({ name: "Left", value: String(args.left) });
        if (args.right !== undefined) changes.push({ name: "Right", value: String(args.right) });
        if (args.top !== undefined) changes.push({ name: "Top", value: String(args.top) });
        if (args.bottom !== undefined) changes.push({ name: "Bottom", value: String(args.bottom) });
        if (args.edge_feather !== undefined) changes.push({ name: "Edge Feather", value: String(args.edge_feather) });
        if (args.zoom !== undefined) changes.push({ name: "Zoom", value: args.zoom ? "1" : "0" });
        const emittedChanges = changes.map((change) => `{ name: "${change.name}", value: ${change.value} }`).join(", ");

        const script = buildToolScript(`
          var found = __findClip("${escapeForExtendScript(args.node_id)}");
          if (!found) return __refuse("Clip not found: ${escapeForExtendScript(args.node_id)}");
          if (found.trackType !== "video") return __refuse("crop_clip only supports video timeline clips.");
          var clip = found.clip;
          var crop = null;
          var componentIndex = -1;
          var i;
          for (i = 0; i < clip.components.numItems; i++) {
            var component = clip.components[i];
            if (component && (component.displayName === "Crop" || component.matchName === "AE.ADBE AECrop")) {
              crop = component;
              componentIndex = i;
              break;
            }
          }

          var effectAdded = false;
          if (!crop) {
            var catalog = __getQeEffectCatalog("video");
            if (!catalog.ok) return __error(catalog.error + " Crop was not added.");
            var cropEffect = null;
            for (i = 0; i < catalog.effects.numItems; i++) {
              if (catalog.effects[i].name === "Crop") { cropEffect = __qeEffectObject("video", catalog.effects[i]); break; }
            }
            if (!cropEffect) return __error("The legacy QE video-effect catalog does not contain Crop. No effect was added.");
            var qeSeq = qe.project.getActiveSequence();
            if (!qeSeq) return __error("No active sequence is available through QE. Crop was not added.");
            var qeTrack = qeSeq.getVideoTrackAt(found.trackIndex);
            if (!qeTrack) return __error("QE video track was not found. Crop was not added.");
            // QE item indexes include gaps, so use the DOM clip start rather
            // than assuming its DOM array index addresses the QE item.
            var qeClip = null;
            var expectedStart = parseFloat(clip.start.ticks);
            for (i = 0; i < qeTrack.numItems; i++) {
              var candidate = qeTrack.getItemAt(i);
              if (!candidate || String(candidate.type) !== "Clip") continue;
              if (candidate.start && Math.abs(parseFloat(candidate.start.ticks) - expectedStart) < 1) { qeClip = candidate; break; }
            }
            if (!qeClip || typeof qeClip.addVideoEffect !== "function") return __error("QE could not address the target video clip for Crop. Crop was not added.");
            try { qeClip.addVideoEffect(cropEffect); } catch (addError) { return __error("Premiere rejected the Crop effect addition: " + addError.toString()); }
            for (i = 0; i < clip.components.numItems; i++) {
              component = clip.components[i];
              if (component && (component.displayName === "Crop" || component.matchName === "AE.ADBE AECrop")) {
                crop = component;
                componentIndex = i;
                break;
              }
            }
            if (!crop) return __error("Premiere accepted the Crop addition but the component did not appear on the target clip.");
            effectAdded = true;
          }

          var requests = [${emittedChanges}];
          var resolved = [];
          for (i = 0; i < requests.length; i++) {
            var request = requests[i];
            var property = null;
            var candidates = [];
            for (var p = 0; p < crop.properties.numItems; p++) {
              if (String(crop.properties[p].displayName) === request.name) { property = crop.properties[p]; candidates.push(p); }
            }
            if (candidates.length > 1) return __error("Crop property '" + request.name + "' is ambiguous at property indices [" + candidates.join(", ") + "]; no crop values were written.");
            if (!property) return __error("Crop does not expose the '" + request.name + "' property on this host. No requested crop value was written.");
            resolved.push({ name: request.name, requested: request.value, property: property });
          }
          var written = [];
          for (i = 0; i < resolved.length; i++) {
            var target = resolved[i];
            try { target.property.setValue(target.requested, true); } catch (writeError) {
              return __error("Premiere rejected Crop " + target.name + ": " + writeError.toString());
            }
            var actual;
            try { actual = target.property.getValue(); } catch (readError) {
              return __error("Premiere did not provide Crop " + target.name + " after writing it; the crop is not reported as verified.");
            }
            if (Math.abs(Number(actual) - Number(target.requested)) > 0.0001) {
              return __error("Premiere read back Crop " + target.name + " as " + actual + " instead of " + target.requested + "; the crop is not reported as verified.");
            }
            written.push({ name: target.name, value: actual });
          }
          return __result({
            updated: true,
            verified: true,
            renderVerified: false,
            verificationScope: "Premiere component readback only; verify playback or an exported frame before delivery.",
            clipName: clip.name,
            effectAdded: effectAdded,
            componentIndex: componentIndex,
            values: written
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    setup_ducking: {
      description:
        "Build a verified Volume > Level keyframe curve for one audio clip. Ducking-window times are relative to that clip's start; overlapping or out-of-range windows are rejected before any keyframe write.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          node_id: { type: "string", minLength: 1, maxLength: 512, description: "Timeline audio-clip node ID." },
          base_db: { type: "number", description: "Normal clip level in dB (defaults to 0; maximum +15 dB)." },
          ducking_windows: {
            type: "array",
            minItems: 0,
            maxItems: 32,
            description: "Non-overlapping windows during which this clip should be quieter.",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                start_seconds: { type: "number", minimum: 0, description: "Window start, relative to clip start." },
                end_seconds: { type: "number", minimum: 0, description: "Window end, relative to clip start." },
                ducked_db: { type: "number", description: "Level during the window, in dB (maximum +15 dB)." },
              },
              required: ["start_seconds", "end_seconds", "ducked_db"],
            },
          },
          fade_seconds: { type: "number", exclusiveMinimum: 0, description: "Fade length on each side of a window in seconds (defaults to 0.2)." },
        },
        required: ["node_id", "ducking_windows"],
      },
      handler: async (args: { node_id: string; base_db?: number; ducking_windows: DuckingWindow[]; fade_seconds?: number }) => {
        const baseDb = args.base_db ?? 0;
        const fadeSeconds = args.fade_seconds ?? 0.2;
        if (!args.node_id || !finiteNumber(baseDb) || baseDb > PREMIERE_MAX_LEVEL_DB || (!Number.isFinite(dbToPremiereLevel(baseDb)) || dbToPremiereLevel(baseDb) <= 0) || !finiteNumber(fadeSeconds) || fadeSeconds <= 0 || !Array.isArray(args.ducking_windows) || args.ducking_windows.length > 32) {
          return { success: false, error: "node_id, base_db at most +15 dB (Premiere's maximum clip level), 0–32 ducking windows, and a finite positive fade_seconds are required." };
        }
        const windows = args.ducking_windows.map((window, index) => ({ ...window, index })).sort((left, right) => left.start_seconds - right.start_seconds);
        for (let index = 0; index < windows.length; index++) {
          const window = windows[index];
          if (!finiteNonNegativeNumber(window.start_seconds) || !finiteNonNegativeNumber(window.end_seconds) || !finiteNumber(window.ducked_db) || window.ducked_db > PREMIERE_MAX_LEVEL_DB || (!Number.isFinite(dbToPremiereLevel(window.ducked_db)) || dbToPremiereLevel(window.ducked_db) <= 0) || window.end_seconds <= window.start_seconds) {
            return { success: false, error: `ducking_windows[${window.index}] needs finite non-negative bounds with end_seconds greater than start_seconds and ducked_db at most +15 dB (Premiere's maximum clip level).` };
          }
          if (index > 0 && window.start_seconds < windows[index - 1].end_seconds) {
            return { success: false, error: "ducking_windows must not overlap; merge intersecting windows before applying automation." };
          }
        }
        const emittedWindows = windows.map((window) => `{ startSeconds: ${window.start_seconds}, endSeconds: ${window.end_seconds}, duckedDb: ${window.ducked_db} }`).join(", ");
        const emittedLevelAmplitudes = Array.from(new Set([baseDb, ...windows.map((window) => window.ducked_db)]))
          .map((db) => `${JSON.stringify(String(db))}: ${dbToPremiereLevel(db)}`)
          .join(", ");

        const script = buildToolScript(`
          var found = __findClip("${escapeForExtendScript(args.node_id)}");
          if (!found) return __refuse("Clip not found: ${escapeForExtendScript(args.node_id)}");
          if (found.trackType !== "audio") return __refuse("setup_ducking only supports audio timeline clips. Target the music or SFX audio clip, not its linked video clip.");
          var clip = found.clip;
          var base = __clipKeyframeBase(clip);
          if (!base.ok) return __refuse(base.error);
          var duration = base.durationSeconds;
          if (!isFinite(duration) || duration <= 0) return __refuse("The audio clip has no readable positive duration; no automation was written.");
          var windows = [${emittedWindows}];
          var i;
          for (i = 0; i < windows.length; i++) {
            if (windows[i].endSeconds > duration) {
              return __error("Ducking window " + i + " ends at " + windows[i].endSeconds + "s but the clip duration is " + duration + "s. No automation was written.");
            }
          }
          var level = null;
          for (i = 0; i < clip.components.numItems; i++) {
            var component = clip.components[i];
            var volumeMatchName = String(component.matchName || "");
            if (component.displayName === "Volume" || component.displayName === "Volumen" || volumeMatchName.indexOf("Internal Volume") === 0 || volumeMatchName === "audioVolume") {
              for (var p = 0; p < component.properties.numItems; p++) {
                var propertyName = String(component.properties[p].displayName);
                if (propertyName === "Level" || propertyName === "Nivel") { level = component.properties[p]; break; }
              }
            }
            if (level) break;
          }
          if (!level) return __error("Could not find the audio Volume > Level property. No automation was written.");

          ${AUDIO_KEYFRAME_READBACK}
          var durationTicks;
          var inTicks;
          try { audioKeys(level); inTicks = audioTick(clip.inPoint.ticks); durationTicks = audioTick(clip.end.ticks) - audioTick(clip.start.ticks); audioTick(inTicks + durationTicks); }
          catch (preflightError) { return __error("Audio key storage or clock could not be read; no automation was written."); }
          var keyMap = {};
          function putKey(seconds, db) {
            var bounded = Math.max(0, Math.min(duration, seconds));
            var offset = Math.min(durationTicks, Math.round(bounded * 254016000000));
            var key = String(offset);
            keyMap[key] = { seconds: offset / 254016000000, offset: offset, db: db };
          }
          putKey(0, ${baseDb});
          for (i = 0; i < windows.length; i++) {
            var window = windows[i];
            putKey(window.startSeconds - ${fadeSeconds}, ${baseDb});
            putKey(window.startSeconds, window.duckedDb);
            putKey(window.endSeconds, window.duckedDb);
            putKey(window.endSeconds + ${fadeSeconds}, ${baseDb});
          }
          putKey(duration, ${baseDb});
          var levelAmplitudes = { ${emittedLevelAmplitudes} };
          var keys = [];
          for (var rawKey in keyMap) if (keyMap.hasOwnProperty(rawKey)) keys.push(keyMap[rawKey]);
          keys.sort(function(left, right) { return left.seconds - right.seconds; });
          var verified = [];
          try {
            level.setTimeVarying(true);
            for (i = 0; i < keys.length; i++) {
              var key = keys[i];
              key.time = new Time(); if (!__setTimeTicks(key.time, inTicks + key.offset)) throw new Error("Unreadable audio keyframe clock");
              var amplitude = levelAmplitudes[String(key.db)];
              try { level.addKey(key.time); } catch (addKeyError) {}
              try { level.setValueAtKey(key.time, amplitude, 1); }
              catch (atKeyError) { level.setValueAtTime(key.time, amplitude, 1); }
            }
            for (i = 0; i < keys.length; i++) {
              var key = keys[i];
              var actual = audioVerify(level, key.time, levelAmplitudes[String(key.db)]);
              verified.push({ timeSeconds: key.seconds, levelDb: key.db, amplitude: actual });
            }
          } catch (verificationError) {
            return __jsonStringify({ success: false, error: "Audio keyframes could not be verified; inspect Volume > Level before retrying. " + String(verificationError), data: { outcome: "committed_unverified", verified: false, mutationAttempted: true, timelineChanged: null } });
          }
          return __result({
            updated: true,
            verified: true,
            renderVerified: false,
            verificationScope: "Premiere keyframe storage readback only; verify playback or an exported mix before delivery.",
            clipName: clip.name,
            clipDurationSeconds: duration,
            duckingWindowCount: windows.length,
            fadeSeconds: ${fadeSeconds},
            keyframes: verified
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    validate_project_for_export: {
      description:
        "Run a non-mutating export preflight for an active or named sequence. It reports blocking offline media, empty timelines, inaccessible preset/output paths, duration, and optional timeline gaps without queuing an export. readyForExport means these preflight checks passed; it does not test exporter initialization, encoder availability, or whether the host can render. Require an actual output file from export_sequence and verify_delivery_file before claiming delivery.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          sequence_id: { type: "string", minLength: 1, maxLength: 512, description: "Sequence ID or name. Defaults to the active sequence." },
          output_path: { type: "string", minLength: 1, maxLength: 4096, description: "Optional intended delivery path; its parent folder is checked." },
          preset_path: { type: "string", minLength: 1, maxLength: 4096, description: "Optional .epr preset path to check." },
          require_non_empty_timeline: { type: "boolean", description: "Treat an empty sequence as a blocking error (defaults to true)." },
          check_gaps: { type: "boolean", description: "Report gaps on populated tracks as warnings (defaults to true)." },
          per_track_gaps: { type: "boolean", description: "Include the per-track gap list in a bounded page (default false); composite black/dead-air checks remain available without it." },
          gap_offset: { type: "integer", minimum: 0, description: "Zero-based offset into the optional per-track gap list (default 0)." },
          gap_limit: { type: "integer", minimum: 1, maximum: 2000, description: "Maximum per-track gaps to return when per_track_gaps is true (default 200)." },
        },
      },
      handler: async (args: {
        sequence_id?: string;
        output_path?: string;
        preset_path?: string;
        require_non_empty_timeline?: boolean;
        check_gaps?: boolean;
        per_track_gaps?: boolean;
        gap_offset?: number;
        gap_limit?: number;
      }) => {
        const requireNonEmpty = args.require_non_empty_timeline !== false;
        const perTrackGaps = args.per_track_gaps === true;
        const checkGaps = args.check_gaps !== false || perTrackGaps;
        const gapOffset = args.gap_offset ?? 0;
        const gapLimit = args.gap_limit ?? 200;
        if (!Number.isSafeInteger(gapOffset) || gapOffset < 0) return { success: false, error: "gap_offset must be a non-negative integer" };
        if (!Number.isSafeInteger(gapLimit) || gapLimit < 1 || gapLimit > 2000) return { success: false, error: "gap_limit must be an integer from 1 through 2000" };
        const sequenceLookup = args.sequence_id
          ? `var seq = __findSequence("${escapeForExtendScript(args.sequence_id)}"); if (!seq) return __error("Sequence not found: ${escapeForExtendScript(args.sequence_id)}");`
          : "var seq = app.project.activeSequence; if (!seq) return __error(\"No active sequence\");";
        const outputPath = args.output_path ? `"${escapeForExtendScript(args.output_path)}"` : "";
        const presetPath = args.preset_path ? `"${escapeForExtendScript(args.preset_path)}"` : "";
        const script = buildToolScript(`
          ${sequenceLookup}
          var errors = [];
          var warnings = [];
          var usedSources = {};
          var offlineMedia = [];
          var trackGaps = [];
          var videoTrackGaps = [];
          var audioTrackGaps = [];
          var videoTrackCount = 0;
          var audioTrackCount = 0;
          var totalVideoClips = 0;
          var totalAudioClips = 0;
          function secondsOf(value) {
            if (value === undefined || value === null) return NaN;
            if (typeof value === "number") return value;
            if (typeof value === "string") return __ticksToSeconds(value);
            try {
              if (value.seconds !== undefined) return Number(value.seconds);
              if (value.ticks !== undefined) return __ticksToSeconds(value.ticks);
            } catch (timeError) {}
            return NaN;
          }
          var duration = secondsOf(seq.end);
          var checkStart = 0;
          var checkEnd = duration;
          try { var inPoint = __sequencePointSeconds(seq.getInPoint()); if (isFinite(inPoint) && inPoint > checkStart) checkStart = inPoint; } catch (inError) {}
          try { var outPoint = __sequencePointSeconds(seq.getOutPoint()); if (isFinite(outPoint) && outPoint > checkStart && outPoint < checkEnd) checkEnd = outPoint; } catch (outError) {}
          function inspectTracks(tracks, trackType) {
            for (var t = 0; t < tracks.numTracks; t++) {
              var track = tracks[t];
              var populated = track.clips.numItems > 0;
              if (!populated) continue;
              if (trackType === "video") videoTrackCount++; else audioTrackCount++;
              var cursor = checkStart;
              for (var c = 0; c < track.clips.numItems; c++) {
                var clip = track.clips[c];
                var start = Math.min(checkEnd, Math.max(checkStart, __ticksToSeconds(clip.start.ticks)));
                var end = Math.min(checkEnd, __ticksToSeconds(clip.end.ticks));
                if (${checkGaps ? "true" : "false"} && start - cursor > 0.001 && cursor < checkEnd) {
                  var gap = { trackType: trackType, trackIndex: t, trackLabel: (trackType === "video" ? "V" : "A") + (t + 1), startSeconds: cursor, endSeconds: start, durationSeconds: start - cursor };
                  trackGaps.push(gap);
                  if (trackType === "video") videoTrackGaps.push({ startSeconds: cursor, endSeconds: start }); else audioTrackGaps.push({ startSeconds: cursor, endSeconds: start });
                }
                if (end > cursor) cursor = end;
                if (trackType === "video") totalVideoClips++; else totalAudioClips++;
                try {
                  var source = clip.projectItem;
                  if (source && !usedSources[source.nodeId]) {
                    usedSources[source.nodeId] = true;
                    var offline = false;
                    var mediaPath = "";
                    try { offline = Boolean(source.isOffline()); } catch (offlineError) {}
                    try { mediaPath = String(source.getMediaPath() || ""); } catch (pathError) {}
                    if (offline) offlineMedia.push({ nodeId: source.nodeId, name: source.name, mediaPath: mediaPath, offline: true });
                  }
                } catch (sourceError) {}
              }
              if (${checkGaps ? "true" : "false"} && checkEnd - cursor > 0.001) {
                var tailGap = { trackType: trackType, trackIndex: t, trackLabel: (trackType === "video" ? "V" : "A") + (t + 1), startSeconds: cursor, endSeconds: checkEnd, durationSeconds: checkEnd - cursor };
                trackGaps.push(tailGap);
                if (trackType === "video") videoTrackGaps.push({ startSeconds: cursor, endSeconds: checkEnd }); else audioTrackGaps.push({ startSeconds: cursor, endSeconds: checkEnd });
              }
            }
          }
          inspectTracks(seq.videoTracks, "video");
          inspectTracks(seq.audioTracks, "audio");
          var totalClips = totalVideoClips + totalAudioClips;
          if (${requireNonEmpty ? "true" : "false"} && totalClips === 0) {
            errors.push({ code: "EMPTY_TIMELINE", message: "The sequence has no video or audio clips." });
          }
          if (totalVideoClips === 0) warnings.push({ code: "NO_VIDEO_CLIPS", message: "The sequence has no video clips." });
          if (totalAudioClips === 0) warnings.push({ code: "NO_AUDIO_CLIPS", message: "The sequence has no audio clips." });
          if (offlineMedia.length) errors.push({ code: "OFFLINE_MEDIA", message: "One or more media items used by this sequence are offline.", items: offlineMedia });
          function commonGaps(trackSets) {
            if (!trackSets.length) return [];
            var common = trackSets[0];
            for (var si = 1; si < trackSets.length; si++) {
              var next = [];
              for (var gi = 0; gi < common.length; gi++) for (var gj = 0; gj < trackSets[si].length; gj++) {
                var left = Math.max(common[gi].startSeconds, trackSets[si][gj].startSeconds);
                var right = Math.min(common[gi].endSeconds, trackSets[si][gj].endSeconds);
                if (right - left > 0.001) next.push({ startSeconds: left, endSeconds: right, durationSeconds: right - left });
              }
              common = next;
            }
            return common;
          }
          var videoSets = [];
          var audioSets = [];
          for (var tg = 0; tg < trackGaps.length; tg++) {
            var targetSets = trackGaps[tg].trackType === "video" ? videoSets : audioSets;
            var targetIndex = trackGaps[tg].trackIndex;
            if (!targetSets[targetIndex]) targetSets[targetIndex] = [];
            targetSets[targetIndex].push({ startSeconds: trackGaps[tg].startSeconds, endSeconds: trackGaps[tg].endSeconds });
          }
          var compactVideoSets = []; for (var vs = 0; vs < seq.videoTracks.numTracks; vs++) if (seq.videoTracks[vs].clips.numItems > 0) compactVideoSets.push(videoSets[vs] || []);
          var compactAudioSets = []; for (var aus = 0; aus < seq.audioTracks.numTracks; aus++) if (seq.audioTracks[aus].clips.numItems > 0) compactAudioSets.push(audioSets[aus] || []);
          var compositeVideoGaps = commonGaps(compactVideoSets);
          var compositeAudioGaps = commonGaps(compactAudioSets);
          if (${checkGaps ? "true" : "false"} && compositeVideoGaps.length) warnings.push({ code: "TIMELINE_GAPS", message: "All populated video tracks are empty during these intervals (black frames); verify that they are intentional.", trackType: "video", gaps: compositeVideoGaps });
          if (${checkGaps ? "true" : "false"} && compositeAudioGaps.length) warnings.push({ code: "TIMELINE_GAPS", message: "All populated audio tracks are empty during these intervals (dead air); verify that they are intentional.", trackType: "audio", gaps: compositeAudioGaps });
          var perTrackGapPage = null;
          if (${perTrackGaps ? "true" : "false"}) {
            var page = trackGaps.slice(${gapOffset}, ${gapOffset + gapLimit});
            perTrackGapPage = { total: trackGaps.length, offset: ${gapOffset}, limit: ${gapLimit}, returned: page.length, truncated: ${gapOffset + gapLimit} < trackGaps.length, nextOffset: ${gapOffset + gapLimit} < trackGaps.length ? ${gapOffset + gapLimit} : null, gaps: page };
          }
          if (!isFinite(duration) || duration <= 0) errors.push({ code: "ZERO_DURATION", message: "The sequence has no readable positive duration." });
          var presetPath = ${presetPath ? presetPath : "null"};
          if (presetPath) {
            var preset = new File(presetPath);
            if (!preset.exists) errors.push({ code: "PRESET_NOT_FOUND", message: "The requested export preset does not exist.", path: presetPath });
            else if (!/\\.epr$/i.test(presetPath)) warnings.push({ code: "PRESET_EXTENSION", message: "The preset exists but does not use the expected .epr extension.", path: presetPath });
          } else {
            warnings.push({ code: "PRESET_NOT_PROVIDED", message: "No preset_path was provided, so preset readiness was not checked." });
          }
          var outputPath = ${outputPath ? outputPath : "null"};
          if (outputPath) {
            var destination = new File(outputPath).parent;
            if (!destination || !destination.exists) errors.push({ code: "OUTPUT_FOLDER_NOT_FOUND", message: "The requested output folder does not exist.", path: outputPath });
          } else {
            warnings.push({ code: "OUTPUT_PATH_NOT_PROVIDED", message: "No output_path was provided, so destination readiness was not checked." });
          }
          return __result({
            readyForExport: errors.length === 0,
            verificationBoundary: "timeline_and_paths_only",
            exporterInitializationChecked: false,
            renderVerified: false,
            errors: errors,
            warnings: warnings,
            summary: {
              sequenceId: seq.sequenceID,
              projectDocumentId: app.project.documentID ? String(app.project.documentID) : null,
              projectPath: app.project.path ? String(app.project.path) : null,
              sequenceName: seq.name,
              durationSeconds: duration,
              checkedRange: { inSeconds: checkStart, outSeconds: checkEnd },
              compositeVideoGapCount: compositeVideoGaps.length,
              compositeAudioGapCount: compositeAudioGaps.length,
            ${perTrackGaps ? "perTrackGapPage: perTrackGapPage," : ""}
              videoTrackCount: seq.videoTracks.numTracks,
              audioTrackCount: seq.audioTracks.numTracks,
              videoClipCount: totalVideoClips,
              audioClipCount: totalAudioClips,
              offlineMediaCount: offlineMedia.length,
              gapCount: trackGaps.length
            },
            checked: {
              requireNonEmptyTimeline: ${requireNonEmpty ? "true" : "false"},
              checkGaps: ${checkGaps ? "true" : "false"},
              presetPath: presetPath,
              outputPath: outputPath
            }
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    read_sequence_captions: {
      description:
        "Diagnose whether the active Premiere scripting host can enumerate caption tracks. It never treats an empty result as proof that the sequence has no captions, because most CEP builds expose caption creation but not caption reads. Cues are returned per track as cues_by_track [{track_index, cues:[{start_seconds,end_seconds,text}]}] for every caption track whose captions all have readable text and times, and as a flat cues list (ready for check_captions) only when the sequence has exactly one caption track and it is readable. Optional export {format, output_path, approved_workspace_path, track_index?} writes those cues to a new .srt/.vtt/.ttml (never overwriting, cue-count readback) and refuses with an explanation when the host exposes no caption text; the diagnostic is returned either way. Without export the call is read-only.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          sequence_id: { type: "string", minLength: 1, maxLength: 512, description: "Sequence ID or name. Defaults to the active sequence." },
          export: {
            type: "object",
            additionalProperties: false,
            description: "Optional. Write the readable captions to a new caption file. Refused (with the diagnostic still returned) when the host exposes no caption text or timing.",
            properties: {
              format: { type: "string", enum: [...CAPTION_EXPORT_FORMATS], description: "srt, vtt or ttml." },
              output_path: { type: "string", maxLength: 4096, description: "Absolute path of the new file, ending in the format's extension, inside approved_workspace_path. An existing file is never overwritten." },
              approved_workspace_path: { type: "string", maxLength: 4096, description: "Absolute path of an existing directory the caller approved for file access." },
              track_index: { type: "integer", minimum: 0, description: "Caption track to export when the sequence has several (0-based). An index that matches no caption track is refused with its own message." },
            },
            required: ["format", "output_path", "approved_workspace_path"],
          },
        },
      },
      handler: async (args: { sequence_id?: string; export?: CaptionExportRequest }) => {
        let exportRequest: CaptionExportRequest | undefined;
        try {
          exportRequest = parseCaptionExportRequest(args.export);
        } catch (error) {
          return { success: false, error: error instanceof Error ? error.message : String(error) };
        }
        const sequenceLookup = args.sequence_id
          ? `var seq = __findSequence("${escapeForExtendScript(args.sequence_id)}"); if (!seq) return __error("Sequence not found: ${escapeForExtendScript(args.sequence_id)}");`
          : "var seq = app.project.activeSequence; if (!seq) return __error(\"No active sequence\");";
        const script = buildToolScript(`
          ${sequenceLookup}
          var tracks = null;
          var probe = "none";
          try {
            if (typeof seq.getCaptionTracks === "function") { tracks = seq.getCaptionTracks(); probe = "getCaptionTracks"; }
            else if (seq.captionTracks) { tracks = seq.captionTracks; probe = "captionTracks"; }
          } catch (probeError) { tracks = null; probe = "error"; }
          var trackCount = 0;
          var captions = [];
          if (tracks) {
            try { trackCount = tracks.numTracks !== undefined ? tracks.numTracks : tracks.length; } catch (countError) { trackCount = 0; }
            for (var t = 0; t < trackCount; t++) {
              var track = tracks[t];
              var clips = track && (track.clips || track.captions);
              var clipCount = clips ? (clips.numItems !== undefined ? clips.numItems : clips.length) : 0;
              for (var c = 0; c < clipCount; c++) {
                var caption = clips[c];
                var start = null;
                var end = null;
                var text = null;
                try { start = caption.start && caption.start.ticks !== undefined ? __ticksToSeconds(caption.start.ticks) : null; } catch (startError) {}
                try { end = caption.end && caption.end.ticks !== undefined ? __ticksToSeconds(caption.end.ticks) : null; } catch (endError) {}
                try { text = typeof caption.text === "string" ? caption.text : (typeof caption.captionText === "string" ? caption.captionText : null); } catch (textError) {}
                captions.push({ trackIndex: t, startSeconds: start, endSeconds: end, text: text });
              }
            }
          }
          var supported = probe !== "none" && probe !== "error";
          return __result({
            sequenceId: seq.sequenceID,
            sequenceName: seq.name,
            captionReadSupported: supported,
            hostProbe: probe,
            trackCount: trackCount,
            captionCount: captions.length,
            captions: captions,
            note: supported
              ? "Caption tracks were exposed by this host. Text and timing are script readback only; verify rendered subtitles before delivery."
              : "Premiere CEP normally exposes createCaptionTrack but not a caption-track read API. trackCount:0 and captions:[] do not prove this sequence has no captions. Read the source SRT/VTT outside Premiere when cue text and timing are required."
          });
        `);
        const response = await sendCommand(script, bridgeOptions);
        if (!response || !response.success || !response.data || typeof response.data !== "object" || Array.isArray(response.data)) return response;
        const data = response.data as Record<string, unknown>;
        const captions = Array.isArray(data.captions) ? (data.captions as HostCaption[]) : [];
        const perTrack = cuesByTrack(captions);
        const extra: Record<string, unknown> = {};
        if (perTrack.length) extra.cues_by_track = perTrack;
        // A flat list only when there is one caption track and it is readable: with several tracks a merged list would mix them.
        if (perTrack.length === 1 && new Set(captions.map(captionTrackOf)).size === 1) extra.cues = perTrack[0].cues;
        if (exportRequest) {
          try {
            const reportedTracks = Number(data.trackCount);
            extra.export = exportReadableCaptions(exportRequest, captions, Number.isFinite(reportedTracks) && reportedTracks > 0 ? reportedTracks : 0);
          } catch (error) {
            extra.export = { written: false, refused: true, reason: error instanceof Error ? error.message : String(error) };
          }
        }
        return Object.keys(extra).length ? { ...response, data: { ...data, ...extra } } : response;
      },
    },

    set_clip_properties_batch: {
      description:
        "Apply Motion/Opacity values to up to 16 clips after preflighting every target property. Position defaults to pixels or accepts explicit normalized 0–1 fractions; omitted-unit 0–1 pairs retain pixels and add per-item warnings. The handler reads each requested value back and never reports a partial batch as verified.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          items: {
            type: "array",
            minItems: 1,
            maxItems: 16,
            description: "Each item changes one or more supported opacity, Motion scale, position, or rotation values.",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                node_id: { type: "string", minLength: 1, maxLength: 512, description: "Timeline clip node ID." },
                opacity: { type: "number", minimum: 0, maximum: 100, description: "Opacity percentage." },
                scale: { type: "number", exclusiveMinimum: 0, description: "Motion scale percentage." },
                units: { type: "string", enum: ["pixels", "normalized"], description: "Position units, pixels by default or normalized 0–1 sequence-frame fractions; requires a position value." },
                position_x: { type: "number", description: "Motion horizontal position in selected units: sequence pixels by default or normalized 0–1 fractions." },
                position_y: { type: "number", description: "Motion vertical position in selected units: sequence pixels by default or normalized 0–1 fractions." },
                rotation: { type: "number", description: "Motion rotation in degrees." },
                speed: { type: "number", description: "Unsupported; supplying it fails before any clip is changed." },
              },
              required: ["node_id"],
            },
          },
        },
        required: ["items"],
      },
      handler: async (args: { items: ClipPropertyBatchItem[] }) => {
        if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 16) {
          return { success: false, error: "items must contain between 1 and 16 clip updates." };
        }
        const seen = new Set<string>();
        for (let index = 0; index < args.items.length; index++) {
          const item = args.items[index];
          if (!item || typeof item.node_id !== "string" || item.node_id.length < 1 || item.node_id.length > 512) {
            return { success: false, error: `items[${index}].node_id must be a non-empty string no longer than 512 characters.` };
          }
          if (seen.has(item.node_id)) return { success: false, error: `items contains duplicate node_id '${item.node_id}'; combine changes for each clip into one item.` };
          seen.add(item.node_id);
          const invalidUnits = pointUnitsError(item.units, item.position_x, item.position_y, true);
          if (invalidUnits) return { success: false, error: `items[${index}]: ${invalidUnits}` };
          if (item.speed !== undefined) {
            return { success: false, error: "Changing timeline speed is not exposed by Premiere's supported scripting APIs. No batch mutation was attempted." };
          }
          if ((item.opacity !== undefined && (!finiteNumber(item.opacity) || item.opacity < 0 || item.opacity > 100)) ||
            (item.scale !== undefined && (!finiteNumber(item.scale) || item.scale <= 0)) ||
            (item.position_x !== undefined && !finiteNumber(item.position_x)) ||
            (item.position_y !== undefined && !finiteNumber(item.position_y)) ||
            (item.rotation !== undefined && !finiteNumber(item.rotation))) {
            return { success: false, error: `items[${index}] has an invalid property value.` };
          }
          if (item.opacity === undefined && item.scale === undefined && item.position_x === undefined && item.position_y === undefined && item.rotation === undefined) {
            return { success: false, error: `items[${index}] must specify at least one supported property.` };
          }
        }
        const emittedItems = args.items.map((item) => `{
          nodeId: "${escapeForExtendScript(item.node_id)}",
          opacity: ${item.opacity === undefined ? "null" : item.opacity},
          scale: ${item.scale === undefined ? "null" : item.scale},
          units: "${escapeForExtendScript(item.units ?? "pixels")}",
          unitsProvided: ${item.units !== undefined},
          positionX: ${item.position_x === undefined ? "null" : item.position_x},
          positionY: ${item.position_y === undefined ? "null" : item.position_y},
          rotation: ${item.rotation === undefined ? "null" : item.rotation}
        }`).join(",");
        const script = buildToolScript(`
          var specs = [${emittedItems}];
          var prepared = [];
          var i;
          function findProperty(clip, componentName, matchName, propertyName) {
            for (var ci = 0; ci < clip.components.numItems; ci++) {
              var component = clip.components[ci];
              if (!component || (component.displayName !== componentName && component.matchName !== matchName)) continue;
              var matches = [];
              for (var pi = 0; pi < component.properties.numItems; pi++) {
                if (__propertyNameMatches(component.properties[pi].displayName, propertyName, component)) matches.push({ property: component.properties[pi], index: pi });
              }
              if (matches.length > 1) throw new Error(componentName + " " + propertyName + " is ambiguous at property indices [" + matches.map(function (match) { return match.index; }).join(", ") + "]");
              if (matches.length === 1) return matches[0].property;
            }
            return null;
          }
          // Resolve all required property handles and old values before writing
          // any clip. A missing component on a later clip therefore cannot cause
          // a partial batch.
          for (i = 0; i < specs.length; i++) {
            var spec = specs[i];
            var found = __findClip(spec.nodeId);
            if (!found) return __error("Clip not found for batch item " + i + ": " + spec.nodeId + ". No batch mutation was attempted.");
            var resolved = { spec: spec, clip: found.clip, opacity: null, scale: null, position: null, rotation: null, old: {} };
            if (spec.opacity !== null) {
              resolved.opacity = findProperty(found.clip, "Opacity", "AE.ADBE Opacity", "Opacity");
              if (!resolved.opacity) return __error("Opacity is unavailable on batch item " + i + ". No batch mutation was attempted.");
              try { resolved.old.opacity = resolved.opacity.getValue(); } catch (opacityReadError) { return __error("Opacity could not be read on batch item " + i + ". No batch mutation was attempted."); }
            }
            if (spec.scale !== null || spec.positionX !== null || spec.positionY !== null || spec.rotation !== null) {
              if (spec.scale !== null) {
                resolved.scale = findProperty(found.clip, "Motion", "AE.ADBE Motion", "Scale");
                if (!resolved.scale) return __error("Motion Scale is unavailable on batch item " + i + ". No batch mutation was attempted.");
                try { resolved.old.scale = resolved.scale.getValue(); } catch (scaleReadError) { return __error("Scale could not be read on batch item " + i + ". No batch mutation was attempted."); }
                // With Uniform Scale off, "Scale" is the height alone, so write the
                // width too or the picture stretches (same rule as __setMotionScale).
                var uniformProperty = findProperty(found.clip, "Motion", "AE.ADBE Motion", "Uniform Scale");
                var uniformOn = true;
                if (uniformProperty) {
                  try { var uniformValue = uniformProperty.getValue(); uniformOn = uniformValue === true || uniformValue === 1; } catch (uniformReadError) { return __error("Uniform Scale could not be read on batch item " + i + ". No batch mutation was attempted."); }
                }
                if (!uniformOn) {
                  resolved.scaleWidth = findProperty(found.clip, "Motion", "AE.ADBE Motion", "Scale Width");
                  if (!resolved.scaleWidth) return __error("Uniform Scale is off but Motion has no Scale Width on batch item " + i + ", so it cannot be scaled evenly. No batch mutation was attempted.");
                  try { resolved.old.scaleWidth = resolved.scaleWidth.getValue(); } catch (scaleWidthReadError) { return __error("Scale Width could not be read on batch item " + i + ". No batch mutation was attempted."); }
                }
              }
              if (spec.positionX !== null || spec.positionY !== null) {
                resolved.position = findProperty(found.clip, "Motion", "AE.ADBE Motion", "Position");
                if (!resolved.position) return __error("Motion Position is unavailable on batch item " + i + ". No batch mutation was attempted.");
                try {
                  resolved.old.position = resolved.position.getValue();
                  if (!resolved.old.position || resolved.old.position.length < 2) return __error("Motion Position was unreadable on batch item " + i + ". No batch mutation was attempted.");
                } catch (positionReadError) { return __error("Position could not be read on batch item " + i + ". No batch mutation was attempted."); }
                // position_x/y are sequence pixels; Premiere 25.2 stores Position normalized.
                resolved.positionScale = __motionPointScale(resolved.position, __sequenceFrameSize(app.project.activeSequence), spec.units);
                if (!resolved.positionScale) return __error("The sequence frame size is unreadable on batch item " + i + ". No batch mutation was attempted.");
              }
              if (spec.rotation !== null) {
                resolved.rotation = findProperty(found.clip, "Motion", "AE.ADBE Motion", "Rotation");
                if (!resolved.rotation) return __error("Motion Rotation is unavailable on batch item " + i + ". No batch mutation was attempted.");
                try { resolved.old.rotation = resolved.rotation.getValue(); } catch (rotationReadError) { return __error("Rotation could not be read on batch item " + i + ". No batch mutation was attempted."); }
              }
            }
            prepared.push(resolved);
          }
          var applied = [];
          function restoreAll() {
            for (var ri = 0; ri < prepared.length; ri++) {
              var prior = prepared[ri];
              try { if (prior.opacity) prior.opacity.setValue(prior.old.opacity, true); } catch (restoreOpacityError) {}
              try { if (prior.scale) prior.scale.setValue(prior.old.scale, true); } catch (restoreScaleError) {}
              try { if (prior.scaleWidth) prior.scaleWidth.setValue(prior.old.scaleWidth, true); } catch (restoreScaleWidthError) {}
              try { if (prior.position) prior.position.setValue(prior.old.position, true); } catch (restorePositionError) {}
              try { if (prior.rotation) prior.rotation.setValue(prior.old.rotation, true); } catch (restoreRotationError) {}
            }
          }
          function numericReadbackMatches(actual, expected) {
            return typeof actual === "number" && isFinite(actual) &&
              typeof expected === "number" && isFinite(expected) && Math.abs(actual - expected) <= 0.0001;
          }
          for (i = 0; i < prepared.length; i++) {
            var update = prepared[i];
            var spec = update.spec;
            try {
              if (update.opacity) update.opacity.setValue(spec.opacity, true);
              if (update.scale) update.scale.setValue(spec.scale, true);
              if (update.scaleWidth) update.scaleWidth.setValue(spec.scale, true);
              if (update.position) update.position.setValue([
                spec.positionX === null ? update.old.position[0] : spec.positionX * update.positionScale.x,
                spec.positionY === null ? update.old.position[1] : spec.positionY * update.positionScale.y
              ], true);
              if (update.rotation) update.rotation.setValue(spec.rotation, true);
            } catch (writeError) {
              restoreAll();
              return __error("Premiere rejected batch item " + i + "; a best-effort restore was attempted: " + writeError.toString());
            }
            var mismatch = false;
            try { if (update.opacity && !numericReadbackMatches(update.opacity.getValue(), spec.opacity)) mismatch = true; } catch (readOpacityError) { mismatch = true; }
            try { if (update.scale && !numericReadbackMatches(update.scale.getValue(), spec.scale)) mismatch = true; } catch (readScaleError) { mismatch = true; }
            try { if (update.scaleWidth && !numericReadbackMatches(update.scaleWidth.getValue(), spec.scale)) mismatch = true; } catch (readScaleWidthError) { mismatch = true; }
            try {
              if (update.position) {
                var actualPosition = update.position.getValue();
                var expectedX = spec.positionX === null ? update.old.position[0] : spec.positionX * update.positionScale.x;
                var expectedY = spec.positionY === null ? update.old.position[1] : spec.positionY * update.positionScale.y;
                if (Object.prototype.toString.call(actualPosition) !== "[object Array]" || actualPosition.length !== 2 || !numericReadbackMatches(actualPosition[0], expectedX) || !numericReadbackMatches(actualPosition[1], expectedY)) mismatch = true;
              }
            } catch (readPositionError) { mismatch = true; }
            try { if (update.rotation && !numericReadbackMatches(update.rotation.getValue(), spec.rotation)) mismatch = true; } catch (readRotationError) { mismatch = true; }
            if (mismatch) {
              restoreAll();
              return __error("Premiere did not verify batch item " + i + "; a best-effort restore was attempted. No partial batch is reported as verified.");
            }
            applied.push({ nodeId: spec.nodeId, clipName: update.clip.name, units: spec.units, warning: __pointUnitsWarning(spec.positionX, spec.positionY, spec.unitsProvided, app.project.activeSequence) });
          }
          return __result({ updated: true, verified: true, renderVerified: false, verificationScope: "Premiere parameter readback only; verify playback or exported frames before delivery.", items: applied });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    detect_scene_edits: {
      description:
        "Safe scene-edit facade. It uses the authenticated Premiere UXP bridge when connected and explicitly confirmed; CEP fallback is intentionally withheld because synchronous scene detection can block the panel.",
      parameters: {
        type: "object" as const,
        additionalProperties: false,
        properties: {
          mode: { type: "string", enum: ["apply_cuts", "create_markers", "create_subclips"], description: "How Premiere should materialize detected edits on the current native selection." },
          confirm_non_undoable: { type: "boolean", description: "Must be true because the host operation mutates the project and is not claimed undoable." },
          operation_id: { type: "string", pattern: "^[A-Za-z0-9._:-]{1,128}$", description: "Optional idempotency key sent to the UXP bridge." },
        },
        required: ["mode", "confirm_non_undoable"],
      },
      handler: async (args: { mode: "apply_cuts" | "create_markers" | "create_subclips"; confirm_non_undoable: boolean; operation_id?: string }) => {
        if (args.confirm_non_undoable !== true) {
          return { success: false, error: "detect_scene_edits requires confirm_non_undoable:true. No scene detection was started." };
        }
        if (!uxpBridge) {
          return {
            success: false,
            error:
              "detect_scene_edits requires an authenticated Premiere UXP bridge. The CEP fallback is intentionally unavailable because Premiere's synchronous scene detection can block the panel. Connect UXP, then retry this confirmed request or call detect_scene_edits_uxp directly.",
          };
        }
        const modes: Record<string, string> = {
          apply_cuts: "applyCuts",
          create_markers: "createMarkers",
          create_subclips: "createSubclips",
        };
        const mode = modes[args.mode];
        if (!mode) return { success: false, error: `Unsupported scene-edit mode: ${String(args.mode)}` };
        return resultFromUxp(uxpBridge, "sceneEdit.detect", {
          mode,
          ...(args.operation_id ? { operationId: args.operation_id } : {}),
        });
      },
    },
  };
}
