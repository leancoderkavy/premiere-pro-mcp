import {
  buildToolScript,
  escapeForExtendScript,
} from "../bridge/script-builder.js";
import { sendCommand, BridgeOptions } from "../bridge/file-bridge.js";
import { applyScratchDisks } from "./scratch-disks.js";
import { readScratchDisks } from "./project-file.js";
import { createSourceFreezeFrameTool, type SourceFreezeFrameDependencies } from "./source-freeze-frame.js";
import { reportProgress } from "../workflows/invocation-context.js";

// Shared set-up for lift/extract: resolve the sequence in/out range, refuse a
// range that spans the whole sequence (Premiere reports cleared marks as
// 0..end), and record what each targeted, unlocked track holds in the range.
// Lift and Extract act only on targeted tracks, so only those are verified.
const IN_OUT_EDIT_PREAMBLE = `
          app.enableQE();
          var seq = app.project.activeSequence;
          if (!seq) return __error("No active sequence");
          var qeSeq = qe.project.getActiveSequence();
          if (!qeSeq) return __error("QE could not resolve the active sequence");
          var inSeconds = __sequencePointSeconds(seq.getInPoint());
          var outSeconds = __sequencePointSeconds(seq.getOutPoint());
          var seqEndTicks = parseFloat(seq.end);
          var frameTicks = __sequenceFrameTicks(seq);
          if (!isFinite(frameTicks)) return __error("The active sequence frame grid could not be read. No clips were changed.");
          var halfFrame = frameTicks / 2;
          if (inSeconds === null) inSeconds = 0;
          if (outSeconds === null) outSeconds = seqEndTicks / TICKS_PER_SECOND;
          var inTicks = inSeconds * TICKS_PER_SECOND;
          var outTicks = outSeconds * TICKS_PER_SECOND;
          if (Math.abs(inTicks / frameTicks - Math.round(inTicks / frameTicks)) > 0.001 ||
              Math.abs(outTicks / frameTicks - Math.round(outTicks / frameTicks)) > 0.001) {
            return __error("The stored sequence in/out marks are off the active frame grid. Re-set them with set_sequence_in_out_points before lift or extract; no clips were changed.");
          }
          if (outTicks - inTicks < halfFrame) return __error("Set sequence in/out points around the range first (set_sequence_in_out_points). No clips were changed.");
          if (inTicks <= halfFrame && outTicks >= seqEndTicks - halfFrame) {
            return __error("The sequence in/out range spans the whole sequence (no marks set). Set in/out points around the range first; no clips were changed.");
          }
          // Live 26.5.2: the DOM stores sequence marks floored to the audio sample
          // grid. At 29.97 most frame starts fall between samples, so an In on a
          // frame was stored just before it; Lift/Extract then cut video from the
          // previous frame, and Extract rippled one frame short. A QE mark written
          // as timecode lands exactly on the frame, so re-write any inexact mark
          // before editing. If that does not hold, the original marks are put back
          // and the coverage checks below still catch a lost frame.
          var inFrame = Math.round(inTicks / frameTicks);
          var outFrame = Math.round(outTicks / frameTicks);
          // A floored mark is 1e6+ ticks early; seconds read back with 15 digits stay within 1000 ticks.
          var inExact = Math.abs(inTicks - inFrame * frameTicks) < 1000;
          var outExact = Math.abs(outTicks - outFrame * frameTicks) < 1000;
          var marksRewritten = false;
          if ((!inExact || !outExact) && typeof qeSeq.setInPoint === "function" && typeof qeSeq.setOutPoint === "function") {
            var storedIn = seq.getInPoint(), storedOut = seq.getOutPoint();
            try {
              if (!inExact) qeSeq.setInPoint(__qeTimecodeForTicks(seq, String(inFrame * frameTicks)).timecode);
              if (!outExact) qeSeq.setOutPoint(__qeTimecodeForTicks(seq, String(outFrame * frameTicks)).timecode);
            } catch (eMarks) {}
            var exactIn = __sequencePointSeconds(seq.getInPoint());
            var exactOut = __sequencePointSeconds(seq.getOutPoint());
            if (exactIn !== null && exactOut !== null &&
                Math.abs(exactIn * TICKS_PER_SECOND - inFrame * frameTicks) < 1000 &&
                Math.abs(exactOut * TICKS_PER_SECOND - outFrame * frameTicks) < 1000) {
              inSeconds = exactIn;
              outSeconds = exactOut;
              inTicks = inFrame * frameTicks;
              outTicks = outFrame * frameTicks;
              marksRewritten = true;
            } else {
              try { seq.setInPoint(Number(storedIn)); seq.setOutPoint(Number(storedOut)); } catch (eRestore) {}
            }
          }
          // Every clip's ID and span, to tell whether a failed edit changed anything.
          var timelineSignature = function () {
            var parts = [];
            var groups = [["V", seq.videoTracks], ["A", seq.audioTracks]];
            for (var g = 0; g < groups.length; g++) {
              for (var t = 0; t < groups[g][1].numTracks; t++) {
                var clips = groups[g][1][t].clips;
                for (var c = 0; c < clips.numItems; c++) parts.push(groups[g][0] + t + ":" + clips[c].nodeId + "@" + clips[c].start.ticks + "-" + clips[c].end.ticks);
              }
            }
            return parts.join(";");
          };
          var measure = function (track) {
            var covered = 0, overlap = 0;
            for (var c = 0; c < track.clips.numItems; c++) {
              var cs = parseFloat(track.clips[c].start.ticks), ce = parseFloat(track.clips[c].end.ticks);
              covered += ce - cs;
              overlap += Math.max(0, Math.min(ce, outTicks) - Math.max(cs, inTicks));
            }
            return { covered: covered, overlap: overlap };
          };
          var targeted = [];
          var anyLocked = false;
          var unreadable = [];
          var survey = function (tracks, kind) {
            for (var t = 0; t < tracks.numTracks; t++) {
              var locked = false;
              try { locked = !!tracks[t].isLocked(); } catch (eLock) {}
              if (locked) { anyLocked = true; continue; }
              var isTarget = null;
              try { isTarget = tracks[t].isTargeted() === true; } catch (eTarget) { isTarget = null; }
              if (isTarget === null) { unreadable.push(kind + (t + 1)); continue; }
              if (!isTarget) continue;
              var m = measure(tracks[t]);
              var after = [], retained = [];
              for (var c = 0; c < tracks[t].clips.numItems; c++) {
                var clip = tracks[t].clips[c];
                var start = parseFloat(clip.start.ticks), end = parseFloat(clip.end.ticks);
                var source = clip.projectItem ? String(clip.projectItem.nodeId) : null;
                // An edge less than half a frame past the range leaves no real piece.
                if (inTicks - start > halfFrame) retained.push({ start: start, end: Math.min(end, inTicks), later: false, source: source });
                if (end - outTicks > halfFrame) retained.push({ start: Math.max(start, outTicks), end: end, later: true, source: source });
                if (parseFloat(clip.start.ticks) >= outTicks - halfFrame) after.push({ nodeId: String(clip.nodeId), start: parseFloat(clip.start.ticks) });
              }
              targeted.push({ label: kind + (t + 1), track: tracks[t], covered: m.covered, overlap: m.overlap, retained: retained, after: after });
            }
          };
          survey(seq.videoTracks, "V");
          survey(seq.audioTracks, "A");
          if (unreadable.length) return __error("Could not read whether " + unreadable.join(", ") + " are targeted, so the tracks Premiere will edit are unknown. No clips were changed.");
          var rangeHadClips = false;
          for (var tt = 0; tt < targeted.length; tt++) if (targeted[tt].overlap > halfFrame) rangeHadClips = true;
          if (!rangeHadClips) return __error("Nothing to remove: no clips on targeted, unlocked tracks overlap the in/out range (Lift and Extract only edit targeted tracks; see set_target_track). No clips were changed.");
          var signatureBefore = timelineSignature();
          // Per-track signatures, to report tracks Premiere changed besides the
          // targeted ones (live 25.2.3: Extract also closed the range on an
          // untargeted audio track holding the targeted video's linked audio).
          var trackSignatures = function () {
            var out = {};
            var groups = [["V", seq.videoTracks], ["A", seq.audioTracks]];
            for (var g = 0; g < groups.length; g++) {
              for (var t = 0; t < groups[g][1].numTracks; t++) {
                var clips = groups[g][1][t].clips;
                var parts = [];
                for (var c = 0; c < clips.numItems; c++) parts.push(clips[c].nodeId + "@" + clips[c].start.ticks + "-" + clips[c].end.ticks);
                out[groups[g][0] + (t + 1)] = parts.join(";");
              }
            }
            return out;
          };
          var tracksBefore = trackSignatures();
          var otherTracksChanged = function () {
            var now = trackSignatures();
            var changed = [];
            var edited = {};
            for (var e = 0; e < targeted.length; e++) edited[targeted[e].label] = true;
            for (var key in now) if (now.hasOwnProperty(key) && !edited[key] && now[key] !== tracksBefore[key]) changed.push(key);
            return changed;
          };
          // After the edit, each targeted track must hold exactly the range's content less.
          var coverageProblems = function (shift) {
            var problems = [];
            for (var p = 0; p < targeted.length; p++) {
              var now = measure(targeted[p].track).covered;
              var expectedCovered = targeted[p].covered - targeted[p].overlap;
              // Clip edges are whole ticks, so one lost frame is never rounding.
              // Live 26.5.2: QE lift/extract can drop the frame before the in point
              // when a video transition sits on that cut.
              if (!isFinite(now) || !isFinite(expectedCovered) || Math.abs(now - expectedCovered) > halfFrame) problems.push(targeted[p].label + " holds " + __ticksToSeconds(String(now)) + "s of clips, expected " + __ticksToSeconds(String(expectedCovered)) + "s");
              var clips = [], expected = targeted[p].retained;
              for (var q = 0; q < targeted[p].track.clips.numItems; q++) {
                var left = targeted[p].track.clips[q];
                if (!(Math.abs(parseFloat(left.end.ticks) - parseFloat(left.start.ticks)) <= halfFrame)) clips.push(left);
              }
              if (clips.length !== expected.length) {
                problems.push(targeted[p].label + ": unexpected number of remaining pieces");
                continue;
              }
              for (var i = 0; i < expected.length; i++) {
                var piece = expected[i], delta = piece.later ? shift : 0;
                var actual = clips[i], start = parseFloat(actual.start.ticks), end = parseFloat(actual.end.ticks);
                if (!isFinite(start) || !isFinite(end) || end <= start ||
                    Math.abs(start - (piece.start - delta)) > halfFrame || Math.abs(end - (piece.end - delta)) > halfFrame ||
                    (piece.source !== null && (!actual.projectItem || String(actual.projectItem.nodeId) !== piece.source))) {
                  problems.push(targeted[p].label + ": unexpected source or span at piece " + (i + 1));
                  break;
                }
              }
            }
            return problems;
          };
          var failAfterEdit = function (message, data) {
            var changed = timelineSignature() !== signatureBefore;
            data.timelineChanged = changed;
            return __jsonStringify({ success: false, error: (changed ? "The timeline changed, but " : "Nothing was changed: ") + message, data: data });
          };
`;

const MEDIA_REPORT_DEFAULT_LIMIT = 100;
const MEDIA_REPORT_MAX_LIMIT = 500;
const MEDIA_REPORT_MAX_CONTAINS = 256;

type MediaReportPagingArgs = { offset?: number; limit?: number; contains?: string };
type MediaReportPaging = { offset: number; limit: number; contains: string };

function mediaReportPagingProperties(subject: string) {
  return {
    offset: {
      type: "integer",
      minimum: 0,
      description: `Zero-based index of the first ${subject} entry to return (default 0). Pass the previous response's nextOffset to read the next page.`,
    },
    limit: {
      type: "integer",
      minimum: 1,
      maximum: MEDIA_REPORT_MAX_LIMIT,
      description: `Maximum ${subject} entries to return (1-${MEDIA_REPORT_MAX_LIMIT}, default ${MEDIA_REPORT_DEFAULT_LIMIT}).`,
    },
    contains: {
      type: "string",
      maxLength: MEDIA_REPORT_MAX_CONTAINS,
      description: `Optional case-insensitive substring matched against project item names before paging. Omit or pass an empty string to include every entry.`,
    },
  };
}

function parseMediaReportPaging(args: MediaReportPagingArgs | undefined): MediaReportPaging | { error: string } {
  const input = args ?? {};
  const offset = input.offset ?? 0;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) {
    return { error: "offset must be an integer greater than or equal to 0" };
  }
  const limit = input.limit ?? MEDIA_REPORT_DEFAULT_LIMIT;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MEDIA_REPORT_MAX_LIMIT) {
    return { error: `limit must be an integer between 1 and ${MEDIA_REPORT_MAX_LIMIT}` };
  }
  const contains = input.contains ?? "";
  if (typeof contains !== "string" || contains.length > MEDIA_REPORT_MAX_CONTAINS) {
    return { error: `contains must be a string of at most ${MEDIA_REPORT_MAX_CONTAINS} characters` };
  }
  return { offset, limit, contains };
}

const TICKS_PER_SECOND_EXACT = 254016000000;

/**
 * Ticks per frame for a requested rate. NTSC rates are exactly
 * nominal × 1000/1001 (29.97 = 30000/1001), which is what Premiere's own
 * presets use (8475667200 ticks for 29.97, 10594584000 for 23.976). Dividing
 * by the rounded decimal gave 8475675676 and 10594594595: near-NTSC
 * timebases that drift against camera media.
 */
export function sequenceFrameTicks(frameRate: number): { ticks: number; ntsc: boolean; exactFrameRate: number } {
  for (const nominal of [24, 30, 48, 60, 120]) {
    const ntscRate = (nominal * 1000) / 1001;
    if (Math.abs(frameRate - ntscRate) < 0.005) {
      const ticks = (TICKS_PER_SECOND_EXACT / (nominal * 1000)) * 1001;
      return { ticks, ntsc: true, exactFrameRate: TICKS_PER_SECOND_EXACT / ticks };
    }
  }
  const ticks = Math.round(TICKS_PER_SECOND_EXACT / frameRate);
  return { ticks, ntsc: false, exactFrameRate: TICKS_PER_SECOND_EXACT / ticks };
}

export interface UtilityToolDependencies extends SourceFreezeFrameDependencies {
  /** Clock for the delete batch progress interval; tests inject a fake one. */
  now?: () => number;
}

/** delete_multiple_project_items: items per host command, so one slow chunk never holds one command open for minutes. */
export const DELETE_BATCH_CHUNK_SIZE = 25;
/** delete_multiple_project_items: hard cap per call. */
export const DELETE_BATCH_MAX_ITEMS = 500;
/** delete_multiple_project_items: a progress notification at least this often while chunks run. */
export const DELETE_BATCH_PROGRESS_INTERVAL_MS = 10_000;

interface PlannedDeletion { nodeId: string; name: string; kind: "bin" | "sequence" | "item"; timelineClips: number }
interface DeletedItem { nodeId: string; name: string; alreadyGone?: boolean }

export function getUtilityTools(bridgeOptions: BridgeOptions, dependencies: UtilityToolDependencies = {}) {
  const now = dependencies.now ?? Date.now;
  return {
    delete_project_item: {
      description:
        "Delete a project item (bin, sequence, clip or file) from the project panel and read back that it is gone. " +
        "organize_project_items_uxp with action 'remove' (authenticated UXP bridge) is the preferred, documented route. This CEP fallback deletes a clip or file by moving it into a temporary bin and deleting that bin, which cannot be undone here. " +
        "Deleting media also removes its clips from every sequence, so an item (or a bin whose contents are) used on a timeline is refused unless confirm_remove_from_sequences is true. A sequence nested on another timeline is refused the same way.",
      parameters: {
        type: "object" as const,
        properties: {
          item_id: {
            type: "string",
            description: "Node ID or name of the project item to delete, or the sequence ID of a sequence",
          },
          confirm_remove_from_sequences: {
            type: "boolean",
            description: "Delete even when the item (or something inside the bin) is used in a sequence, which also removes those timeline clips (default: false).",
          },
          allow_offline: {
            type: "boolean",
            description: "Also delete offline (missing-media) items. Premiere can open a modal while deleting missing media, and the modal blocks every later bridge command until it is closed in Premiere, so these are refused by default (default: false).",
          },
        },
        required: ["item_id"],
      },
      handler: async (args: { item_id: string; confirm_remove_from_sequences?: boolean; allow_offline?: boolean }) => {
        const script = buildToolScript(`
          var item = __findProjectItem("${escapeForExtendScript(args.item_id)}");
          if (!item) return __refuse("Item not found: ${escapeForExtendScript(args.item_id)}");
          if (item === app.project.rootItem) return __refuse("The project root cannot be deleted");

          var nodeId = String(item.nodeId);
          var name = item.name;
          var sequence = null;
          for (var i = 0; i < app.project.sequences.numSequences; i++) {
            var candidate = app.project.sequences[i];
            try {
              if (candidate.projectItem && String(candidate.projectItem.nodeId) === nodeId) {
                sequence = candidate;
                break;
              }
            } catch (e) {}
          }

          var usage = { clips: 0, sequences: [] };
          if (item.type === 1 || item.type === 2 || item.type === 4) {
            usage = __projectItemUsage(item);
            if (usage.clips > 0 && ${args.confirm_remove_from_sequences === true ? "false" : "true"}) {
              return __jsonStringify({ success: false, error: name + (item.type === 2 ? " holds media used by " : " is used by ") + usage.clips + " timeline clip(s) in " + usage.sequences.join(", ") + ". Deleting it would remove those clips too, and this cannot be undone here, so nothing was deleted. Remove the clips first, or pass confirm_remove_from_sequences: true.", data: { code: "ITEM_IN_USE", usages: usage.details, mutationOutcome: "not_applied", timelineChanged: false } });
            }
            if (!sequence) {
              var offline = __offlineItemsIn(item);
              if (offline.length > 0 && ${args.allow_offline === true ? "false" : "true"}) {
                return __jsonStringify({ success: false, error: (item.type === 2 ? name + " holds offline media: " : "Offline media: ") + offline.join(", ") + ". Premiere can open a modal while deleting missing media, which blocks the bridge, so nothing was deleted. Use organize_project_items_uxp with action 'remove', delete it in the Project panel, or pass allow_offline: true.", data: { code: "ITEM_OFFLINE", offlineItems: offline, mutationOutcome: "not_applied", timelineChanged: false } });
              }
            }
          }
          if (item.type === 2) {
            item.deleteBin();
          } else if (sequence) {
            mutationAttempted = true;
                var accepted = app.project.deleteSequence(sequence);
            if (accepted === false) return __error("Premiere rejected deletion of sequence: " + name);
          } else if (item.type === 1 || item.type === 4) {
            var removal = __deleteProjectItemViaBin(item);
            if (!removal.ok) return __error(removal.error + (removal.changed ? "" : " Nothing is reported as deleted."));
          } else {
            return __error(
              "Legacy CEP cannot safely delete this project item type through a documented API. " +
              "No deletion was attempted; use organize_project_items_uxp with action 'remove' when the authenticated UXP bridge is connected, or remove it in Premiere's Project panel.",
              { mutationOutcome: "not_applied", timelineChanged: false }
            );
          }

          if (__findProjectItemByNodeId(nodeId)) {
            return __error("Premiere did not remove project item: " + name + ". The deletion is not reported as successful.");
          }
          return __result({ deleted: true, verified: true, name: name, nodeId: nodeId, timelineClipsRemoved: usage.clips, sequencesChanged: usage.sequences });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    find_item_usages: {
      description:
        "Read-only: list where project items are used on timelines, as sequence name/ID, track type/index and clip count. A bin counts everything inside it, including sequences stored there (every clip on those timelines), because deleting a bin deletes those sequences even when their media lives in another bin. Run this before deleting or reorganizing bins, especially after import_fcp_xml, which can reuse existing project items for its sequences. Also reports offline (missing-media) items inside each target.",
      parameters: {
        type: "object" as const,
        properties: {
          item_ids: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 100,
            description: "Node IDs or names of project items or bins to check (1-100)",
          },
        },
        required: ["item_ids"],
      },
      handler: async (args: { item_ids: string[] }) => {
        if (!Array.isArray(args.item_ids) || args.item_ids.length < 1 || args.item_ids.length > 100 || !args.item_ids.every((id) => typeof id === "string" && id.trim())) {
          return { success: false, error: "item_ids must be an array of 1-100 non-empty node IDs or names" };
        }
        const idsJson = "[" + args.item_ids.map(id => `"${escapeForExtendScript(id)}"`).join(",") + "]";
        const script = buildToolScript(`
          var ids = ${idsJson};
          var results = [];
          var usedCount = 0;
          for (var i = 0; i < ids.length; i++) {
            var item = __findProjectItem(ids[i]);
            if (!item) return __error("Item not found: " + ids[i]);
            var usage = __projectItemUsage(item);
            if (usage.clips > 0) usedCount++;
            results.push({
              query: ids[i],
              nodeId: String(item.nodeId),
              name: String(item.name),
              isBin: __isBinItem(item),
              used: usage.clips > 0,
              timelineClips: usage.clips,
              sequences: usage.details,
              offlineItems: __offlineItemsIn(item)
            });
          }
          return __result({ items: results, usedItems: usedCount, safeToDelete: usedCount === 0, sequencesScanned: app.project.sequences.numSequences });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    delete_multiple_project_items: {
      description:
        "Delete several project items (bins, sequences, clips or files) and read back that each is gone. Every item is checked before any is deleted, against one timeline-usage index built in a single pass over every sequence (the same scan get_unused_media uses), so 100 items cost one scan instead of 100. " +
        "Deletions then run in chunks of " + DELETE_BATCH_CHUNK_SIZE + " items per host command with per-chunk readback and a progress notification at least every " + DELETE_BATCH_PROGRESS_INTERVAL_MS / 1000 + " s; up to " + DELETE_BATCH_MAX_ITEMS + " items per call. A chunk that fails stops the batch and the reply counts what was deleted before it. " +
        "organize_project_items_uxp with action 'remove' (authenticated UXP bridge) is the preferred, documented route; this CEP fallback deletes clips and files through a temporary bin, which cannot be undone here. " +
        "Items (or bins whose contents are) used on a timeline are refused unless confirm_remove_from_sequences is true. Nested sequences count as in use on the parent timeline.",
      parameters: {
        type: "object" as const,
        properties: {
          item_ids: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: DELETE_BATCH_MAX_ITEMS,
            description: "Node IDs or names of items to delete (1-" + DELETE_BATCH_MAX_ITEMS + "); duplicates are deleted once",
          },
          confirm_remove_from_sequences: {
            type: "boolean",
            description: "Delete even when an item (or something inside a bin) is used in a sequence, which also removes those timeline clips (default: false).",
          },
          allow_offline: {
            type: "boolean",
            description: "Also delete offline (missing-media) items. Premiere can open a modal while deleting missing media, and the modal blocks every later bridge command until it is closed in Premiere, so these are refused by default (default: false).",
          },
        },
        required: ["item_ids"],
      },
      handler: async (args: { item_ids: string[]; confirm_remove_from_sequences?: boolean; allow_offline?: boolean }) => {
        if (!Array.isArray(args.item_ids) || args.item_ids.length < 1 || args.item_ids.length > DELETE_BATCH_MAX_ITEMS || !args.item_ids.every((id) => typeof id === "string" && id.trim())) {
          return { success: false, error: `item_ids must be an array of 1-${DELETE_BATCH_MAX_ITEMS} non-empty node IDs or names. No project items were deleted.`, data: { mutationOutcome: "not_applied" } };
        }
        const idsJson = "[" + args.item_ids.map(id => `"${escapeForExtendScript(id)}"`).join(",") + "]";
        // Phase 1, read-only: resolve every item and check usage and offline
        // media against one index, so a refusal happens before any deletion.
        const planScript = buildToolScript(`
          var documentId = app.project.documentID;
          if (typeof documentId !== "string" || !documentId.length) return __refuse("Cannot read project document identity.");
          var ids = ${idsJson};
          var index;
          try { index = __buildTimelineUsageIndex(); } catch (usageError) { return __refuse("Cannot safely determine timeline usage: " + String(usageError)); }
          var planned = [];
          var seen = {};
          for (var i = 0; i < ids.length; i++) {
            var item = __findProjectItem(ids[i]);
            if (!item) return __error("Item not found: " + ids[i] + ". No project items were deleted.", { mutationOutcome: "not_applied", timelineChanged: false });
            if (item === app.project.rootItem) return __error("The project root cannot be deleted. No project items were deleted.", { mutationOutcome: "not_applied", timelineChanged: false });
            var nodeId = item.nodeId;
            if (typeof nodeId !== "string" || nodeId.length === 0) return __error("A project item has no readable node ID. No project items were deleted.", { mutationOutcome: "not_applied", verified: false, projectChanged: false });
            if (seen[nodeId]) continue;
            seen[nodeId] = true;
            var isSequence = index.sequenceItemIds[nodeId] !== undefined;
            if (item.type !== 2 && !isSequence && item.type !== 1 && item.type !== 4) {
              return __error(
                "Legacy CEP cannot safely delete project item: " + item.name + ". " +
                "No project items were deleted; use organize_project_items_uxp with action 'remove' for generic project-item deletion.",
                { mutationOutcome: "not_applied", timelineChanged: false }
              );
            }
            var timelineClips = 0;
            if (item.type === 2 || item.type === 1 || item.type === 4) {
              var itemUsage = __projectItemUsageFromIndex(item, index);
              timelineClips = itemUsage.clips;
              if (itemUsage.clips > 0 && ${args.confirm_remove_from_sequences === true ? "false" : "true"}) {
                return __jsonStringify({ success: false, error: item.name + (item.type === 2 ? " holds media used by " : " is used by ") + itemUsage.clips + " timeline clip(s) in " + itemUsage.sequences.join(", ") + ". Deleting it would remove those clips too, and this cannot be undone here. No project items were deleted; pass confirm_remove_from_sequences: true to delete anyway.", data: { code: "ITEM_IN_USE", item: String(item.name), usages: itemUsage.details, mutationOutcome: "not_applied", timelineChanged: false } });
              }
              if (!isSequence) {
                var offlineItems = __offlineItemsIn(item);
                if (offlineItems.length > 0 && ${args.allow_offline === true ? "false" : "true"}) {
                  return __jsonStringify({ success: false, error: "Offline media in " + item.name + ": " + offlineItems.join(", ") + ". Premiere can open a modal while deleting missing media, which blocks the bridge. No project items were deleted; use organize_project_items_uxp with action 'remove', the Project panel, or pass allow_offline: true.", data: { code: "ITEM_OFFLINE", item: String(item.name), offlineItems: offlineItems, mutationOutcome: "not_applied", timelineChanged: false } });
                }
              }
            }
            var kind = "item";
            if (item.type === 2) kind = "bin";
            else if (isSequence) kind = "sequence";
            planned.push({ nodeId: nodeId, name: String(item.name), kind: kind, timelineClips: timelineClips });
          }
          return __result({ projectDocumentId: documentId, planned: planned, total: ids.length, sequencesScanned: index.sequences.length });
        `);
        const startedAt = now();
        const plan = await sendCommand(planScript, bridgeOptions);
        if (!plan.success) return plan;
        const planData = plan.data as { projectDocumentId?: string; planned?: PlannedDeletion[]; sequencesScanned?: number } | undefined;
        const planned = planData?.planned;
        if (!Array.isArray(planned) || typeof planData?.projectDocumentId !== "string" || !planData.projectDocumentId.length) {
          return { success: false, error: "The host did not return a deletion plan. No project items were deleted.", data: { mutationOutcome: "not_applied" } };
        }
        // Phase 2: delete in chunks, one host command each, verifying every
        // chunk before the next so a failure names what is already gone.
        const deleted: DeletedItem[] = [];
        let chunksCompleted = 0;
        let lastProgressAt = startedAt;
        for (let offset = 0; offset < planned.length; offset += DELETE_BATCH_CHUNK_SIZE) {
          const chunk = planned.slice(offset, offset + DELETE_BATCH_CHUNK_SIZE).map(({ nodeId, name, kind }) => ({ nodeId, name, kind }));
          const chunkScript = buildToolScript(`
            var targets = [${chunk.map(target => `{nodeId:"${escapeForExtendScript(target.nodeId)}",name:"${escapeForExtendScript(target.name)}",kind:"${escapeForExtendScript(target.kind)}"}`).join(",")}];
            if (app.project.documentID !== "${escapeForExtendScript(planData.projectDocumentId)}") return __error("Project document changed since deletion planning.", { mutationOutcome: "not_applied", projectChanged: false });
            var deleted = [];
            function findReadableItem(id) {
              var found = null;
              var seenIds = {};
              var pending = [app.project.rootItem];
              var visited = 0;
              while (pending.length) {
                var bin = pending.pop();
                var children = bin.children;
                var count = children.numItems;
                if (typeof count !== "number" || !isFinite(count) || count < 0 || Math.floor(count) !== count) throw new Error("Unreadable project tree");
                visited += count;
                if (visited > 100000) throw new Error("Project tree readback limit exceeded");
                for (var i = 0; i < count; i++) {
                  var child = children[i];
                  if (!child || typeof child.nodeId !== "string" || !child.nodeId) throw new Error("Unreadable project item");
                  if (seenIds["$" + child.nodeId]) throw new Error("Duplicate project item node ID");
                  seenIds["$" + child.nodeId] = true;
                  if (child.nodeId === id) found = child;
                  if (child.type === 2) pending.push(child);
                  else if (child.type !== 1 && child.type !== 4) throw new Error("Unreadable project item type");
                }
                if (children.numItems !== count) throw new Error("Project tree changed during readback");
              }
              return found;
            }
            function stopped(message, p, uncertain) {
              return __jsonStringify({ success: false, error: message + " " + p + " item(s) in this chunk were deleted before it; the batch stopped.", data: { code: "DELETE_CHUNK_STOPPED", mutationOutcome: uncertain ? "unknown" : (deleted.length > 0 ? "committed_unverified" : "not_applied"), verified: false, projectChanged: uncertain ? null : deleted.length > 0, deletedInChunk: deleted.length, items: deleted } });
            }
            try {
              var currentIndex = __buildTimelineUsageIndex();
              for (var check = 0; check < targets.length; check++) {
                var currentItem = findReadableItem(targets[check].nodeId);
                if (!currentItem) continue;
                var currentUsage = __projectItemUsageFromIndex(currentItem, currentIndex);
                if (currentUsage.clips > 0 && ${args.confirm_remove_from_sequences === true ? "false" : "true"}) return stopped("Item is now in use: " + targets[check].name, 0);
                if (currentIndex.sequenceItemIds[currentItem.nodeId] === undefined && __offlineItemsIn(currentItem).length > 0 && ${args.allow_offline === true ? "false" : "true"}) return stopped("Item is now offline: " + targets[check].name, 0);
              }
            } catch (safetyError) { return stopped("Cannot revalidate deletion safety: " + String(safetyError), 0); }
            for (var p = 0; p < targets.length; p++) {
              var target = targets[p];
              var mutationAttempted = false;
              try {
              var item;
              try { item = findReadableItem(target.nodeId); }
              catch (lookupError) { return stopped("Project tree could not be read before deletion: " + String(lookupError), deleted.length); }
              // A selected child can already be gone after its selected parent bin is
              // deleted; that still satisfies the requested postcondition.
              if (!item) { deleted.push({ nodeId: target.nodeId, name: target.name, alreadyGone: true }); continue; }
              if (target.kind === "bin") {
                mutationAttempted = true;
                item.deleteBin();
              } else if (target.kind === "sequence") {
                var sequence = null;
                for (var s = 0; s < app.project.sequences.numSequences; s++) {
                  var candidate = app.project.sequences[s];
                  try {
                    if (candidate.projectItem && String(candidate.projectItem.nodeId) === target.nodeId) { sequence = candidate; break; }
                  } catch (e) {}
                }
                if (!sequence) return stopped("Sequence " + target.name + " no longer matches a live sequence.", p);
                mutationAttempted = true;
                var accepted = app.project.deleteSequence(sequence);
                if (accepted === false) {
                  var remaining = findReadableItem(target.nodeId);
                  if (!remaining) deleted.push({ nodeId: target.nodeId, name: target.name });
                  return stopped("Premiere rejected deletion of sequence: " + target.name + ".", deleted.length);
                }
              } else {
                mutationAttempted = true;
                var viaBin = __deleteProjectItemViaBin(item);
                if (!viaBin.ok) return stopped(viaBin.error, p, true);
              }
              var remainingItem;
              try { remainingItem = findReadableItem(target.nodeId); }
              catch (readbackError) {
                return __jsonStringify({ success: false, error: "Deletion returned, but the project tree could not be read reliably. Inspect the Project panel before retrying. " + String(readbackError), data: { code: "DELETE_CHUNK_UNVERIFIED", verified: false, outcome: "committed_unverified", mutationOutcome: "committed_unverified", projectChanged: null, deletedInChunk: deleted.length, items: deleted } });
              }
              if (remainingItem) return stopped("Premiere did not remove project item: " + target.name + ".", deleted.length);
              deleted.push({ nodeId: target.nodeId, name: target.name });
              } catch (itemError) { return stopped(String(itemError), deleted.length, mutationAttempted); }
            }
            var remainingIds = {};
            try {
              var pendingBins = [app.project.rootItem];
              var walkedItems = 0;
              while (pendingBins.length) {
                var parent = pendingBins.pop();
                if (!parent || !parent.children) throw new Error("A project bin has no readable children collection.");
                var children = parent.children;
                var childCount = children.numItems;
                if (typeof childCount !== "number" || !isFinite(childCount) || childCount < 0 || Math.floor(childCount) !== childCount) throw new Error("A project bin has an unreadable item count.");
                walkedItems += childCount;
                if (walkedItems > 100000) throw new Error("The project tree exceeds the 100000-item readback limit.");
                for (var childIndex = 0; childIndex < childCount; childIndex++) {
                  var child = children[childIndex];
                  if (!child) throw new Error("A project item could not be read.");
                  var childId = child.nodeId;
                  if (typeof childId !== "string" || childId.length === 0) throw new Error("A project item has no readable node ID.");
                  if (remainingIds["$" + childId]) throw new Error("A project item node ID occurred more than once during readback.");
                  remainingIds["$" + childId] = true;
                  var childType = child.type;
                  if (childType !== 1 && childType !== 2 && childType !== 4) throw new Error("A project item has an unreadable type.");
                  if (childType === 2) pendingBins.push(child);
                }
                if (children.numItems !== childCount) throw new Error("A project bin changed during readback.");
              }
            } catch (treeReadError) {
              return __jsonStringify({ success: false, error: "Deletion was attempted, but the final project tree could not be read reliably. Inspect the Project panel before retrying. " + String(treeReadError), data: { code: "DELETE_CHUNK_UNVERIFIED", verified: false, outcome: "committed_unverified", projectChanged: null, deletedInChunk: deleted.length, items: deleted } });
            }
            for (var q = 0; q < targets.length; q++) {
              if (remainingIds["$" + targets[q].nodeId]) {
                return __jsonStringify({ success: false, error: "Premiere did not remove project item: " + targets[q].name + ". The batch is not reported as successful.", data: { code: "DELETE_CHUNK_UNVERIFIED", deletedInChunk: deleted.length, items: deleted } });
              }
            }
            return __result({ deleted: deleted.length, items: deleted });
          `);
          let result: Awaited<ReturnType<typeof sendCommand>>;
          try { result = await sendCommand(chunkScript, bridgeOptions); }
          catch {
            return {
              success: false,
              error: "Deletion batch interrupted; the current chunk outcome is unknown. Inspect the project before retrying.",
              data: { code: "DELETE_CHUNK_INTERRUPTED", mutationOutcome: "unknown", verified: false,
                projectChanged: deleted.length > 0 ? true : null, deleted: deleted.length,
                total: args.item_ids.length, planned: planned.length, items: deleted,
                chunksCompleted, chunkSize: DELETE_BATCH_CHUNK_SIZE },
            };
          }
          const chunkData = result.data as { items?: DeletedItem[]; mutationOutcome?: string; outcome?: string } | undefined;
          if (Array.isArray(chunkData?.items)) deleted.push(...chunkData.items);
          if (!result.success) {
            return {
              success: false,
              error: `${result.error || "The deletion chunk failed."} ${deleted.length} of ${planned.length} planned item(s) were deleted before the batch stopped; remaining deletions are not confirmed.`,
              data: { ...(result.data ?? {}), mutationOutcome: chunkData?.mutationOutcome === "not_applied" && deleted.length > 0 ? "committed_unverified" : (chunkData?.mutationOutcome ?? chunkData?.outcome ?? "unknown"), projectChanged: deleted.length > 0 ? true : (result.data as Record<string, unknown> | undefined)?.projectChanged, deleted: deleted.length, total: args.item_ids.length, planned: planned.length, items: deleted, chunksCompleted, chunkSize: DELETE_BATCH_CHUNK_SIZE },
            };
          }
          chunksCompleted++;
          const finished = offset + DELETE_BATCH_CHUNK_SIZE >= planned.length;
          const tick = now();
          if (finished || tick - lastProgressAt >= DELETE_BATCH_PROGRESS_INTERVAL_MS) {
            lastProgressAt = tick;
            await reportProgress(deleted.length, planned.length, `Deleted ${deleted.length} of ${planned.length} project item(s), each chunk read back.`);
          }
        }
        return {
          success: true,
          data: {
            deleted: deleted.length,
            total: args.item_ids.length,
            planned: planned.length,
            items: deleted,
            verified: true,
            chunksCompleted,
            chunkSize: DELETE_BATCH_CHUNK_SIZE,
            sequencesScanned: planData?.sequencesScanned,
            elapsedMs: Math.max(0, now() - startedAt),
          },
        };
      },
    },

    rename_project_item: {
      description: "Rename a project item in the project panel.",
      parameters: {
        type: "object" as const,
        properties: {
          item_id: {
            type: "string",
            description: "Node ID or name of the project item, or the sequence ID of a sequence",
          },
          new_name: {
            type: "string",
            description: "New name for the item",
          },
        },
        required: ["item_id", "new_name"],
      },
      handler: async (args: { item_id: string; new_name: string }) => {
        const script = buildToolScript(`
          var item = __findProjectItem("${escapeForExtendScript(args.item_id)}");
          if (!item) return __refuse("Item not found");

          var oldName = item.name;
          var sequence = null;
          try {
            if (item.isSequence && item.isSequence()) {
              for (var i = 0; i < app.project.sequences.numSequences; i++) {
                var candidate = app.project.sequences[i];
                if (candidate.projectItem && candidate.projectItem.nodeId === item.nodeId) {
                  sequence = candidate;
                  break;
                }
              }
              if (!sequence) return __error("The sequence project item could not be matched to a live sequence; no rename was attempted");
            }
          } catch (e) {
            return __error("Could not inspect the project item before rename: " + e.toString());
          }
          item.name = "${escapeForExtendScript(args.new_name)}";
          if (sequence) sequence.name = "${escapeForExtendScript(args.new_name)}";
          if (item.name !== "${escapeForExtendScript(args.new_name)}" ||
              (sequence && sequence.name !== "${escapeForExtendScript(args.new_name)}")) {
            return __error("Premiere did not apply the requested name to every sequence representation");
          }
          return __result({ oldName: oldName, newName: item.name, sequenceVerified: sequence ? true : undefined });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    add_adjustment_layer: {
      description:
        "EXPERIMENTAL (QE DOM): add an adjustment layer at the playhead on the specified track. Refuses when the host lacks the QE APIs; verifies a new public TrackItem using isAdjustmentLayer and placement readback.",
      parameters: {
        type: "object" as const,
        properties: {
          track_index: {
            type: "number",
            description: "Video track index (default: 0)",
          },
        },
      },
      handler: async (args: { track_index?: number }) => {
        const track = args.track_index ?? 0;
        if (!Number.isSafeInteger(track) || track < 0) return { success: false, error: "track_index must be a non-negative integer." };
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");
          if (${track} >= seq.videoTracks.numTracks) return __refuse("Video track index ${track} is out of range: the sequence has " + seq.videoTracks.numTracks + " video track(s).");

          app.enableQE();
          var qeSeq = qe.project.getActiveSequence();
          if (!qeSeq) return __refuse("No active QE sequence");

          var playerTicks = parseFloat(seq.getPlayerPosition().ticks);
          if (!isFinite(playerTicks) || playerTicks < 0) return __refuse("Cannot read a valid playhead position; nothing was added.");
          var domTrack = seq.videoTracks[${track}];
          var beforeClipIds = {};
          for (var bc = 0; bc < domTrack.clips.numItems; bc++) {
            var beforeClip = domTrack.clips[bc];
            if (!beforeClip.nodeId) return __error("Cannot read clip identities before adding an adjustment layer; nothing was added.");
            beforeClipIds[String(beforeClip.nodeId)] = true;
          }
          function __layerAtPlayhead(matchId) {
            for (var c = 0; c < domTrack.clips.numItems; c++) {
              var clip = domTrack.clips[c];
              if (!clip.nodeId || beforeClipIds[String(clip.nodeId)]) continue;
              var clipStart = NaN;
              try { clipStart = parseFloat(clip.start.ticks); } catch (eStart) {}
              if (!isFinite(clipStart) || Math.abs(clipStart - playerTicks) > TICKS_PER_SECOND / 100) continue;
              var itemId = "";
              try { itemId = String(clip.projectItem.nodeId); } catch (eItem) {}
              if (matchId && itemId !== matchId) continue;
              try { if (clip.isAdjustmentLayer() === true) return clip; } catch (eLayer) {}
            }
            return null;
          }

          // Path 1 (legacy, removed in PPro 2026): qeSeq.addAdjustmentLayer(track)
          if (typeof qeSeq.addAdjustmentLayer === "function") {
            try { qeSeq.addAdjustmentLayer(${track}); } catch (eLegacy) { return __error("Adjustment layer creation was attempted and threw: " + eLegacy.toString() + ". Inspect before retrying.", { outcome: "failed", mutationAttempted: true, mutationOutcome: "unknown", verified: false, timelineChanged: null }); }
            if (!__layerAtPlayhead(null)) {
              return __jsonStringify({ success: false, error: "qeSeq.addAdjustmentLayer returned, but no new adjustment layer was found at the playhead on video track ${track}.", data: { outcome: "committed_unverified", method: "qeSeq.addAdjustmentLayer" } });
            }
            return __result({ added: true, verified: true, trackIndex: ${track}, method: "qeSeq.addAdjustmentLayer" });
          }

          // Path 2 (PPro 2026): create a project-level adjustment layer, then
          // insert it at the playhead. The new item is found by node ID, not by
          // name, so an older adjustment layer in the project is never used.
          if (!qe.project.newAdjustmentLayer) return __error("No supported adjustment-layer API found in this Premiere version (Premiere 25.2.3 has neither qeSeq.addAdjustmentLayer nor qe.project.newAdjustmentLayer).");
          var qeTrack = qeSeq.getVideoTrackAt(${track});
          if (!qeTrack) return __error("QE video track ${track} not found; nothing was added.");
          var insertMethod = typeof qeTrack.insert === "function" ? "insert" : (typeof qeTrack.insertClip === "function" ? "insertClip" : null);
          if (!insertMethod) return __error("No QE insertion API is available; nothing was added.");
          var root = app.project.rootItem;
          var before = {};
          for (var b = 0; b < __childCount(root); b++) { var existing = __childAt(root, b); if (existing) before[String(existing.nodeId)] = true; }
          try { qe.project.newAdjustmentLayer(); } catch (eNew) { return __error("Adjustment layer creation was attempted and threw: " + eNew.toString() + ". Inspect the project before retrying.", { outcome: "failed", mutationAttempted: true, mutationOutcome: "unknown", verified: false }); }
          var adjItem = null, addedItems = 0;
          for (var c2 = __childCount(root) - 1; c2 >= 0; c2--) {
            var candidate = __childAt(root, c2);
            if (candidate && !before[String(candidate.nodeId)]) { adjItem = candidate; addedItems++; }
          }
          if (!adjItem || addedItems !== 1) return __error("Adjustment layer creation produced no uniquely identifiable project item. Inspect the project before retrying.", { outcome: "committed_unverified", verified: false });

          try {
            qeTrack[insertMethod](adjItem, String(playerTicks));
          } catch (eInsert) {
            return __error("Adjustment layer insertion was attempted and threw: " + eInsert.toString() + ". The project or timeline may have changed; inspect before retrying.", { outcome: "failed", mutationAttempted: true, mutationOutcome: "unknown", verified: false, timelineChanged: null, projectItem: adjItem.name });
          }
          if (!__layerAtPlayhead(String(adjItem.nodeId))) {
            return __jsonStringify({ success: false, error: "Premiere accepted the insert, but the new adjustment layer was not found at the playhead on video track ${track}.", data: { outcome: "committed_unverified", projectItem: adjItem.name, method: "qe.project.newAdjustmentLayer + insert" } });
          }
          return __result({ added: true, verified: true, trackIndex: ${track}, projectItem: adjItem.name, nodeId: String(adjItem.nodeId), method: "qe.project.newAdjustmentLayer + insert" });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    freeze_frame: {
      description:
        "Create a freeze frame from a clip at a specific SEQUENCE time (for a source-media time, use create_source_freeze_frame). Existing outputs require overwrite true. Exports the frame, imports it back as a still image, and sets the still's Out mark to duration_seconds so add_to_timeline places it at that length (snapped to the still's frame grid, then to the sequence frame). It does not place the still on the timeline.",
      parameters: {
        type: "object" as const,
        properties: {
          overwrite: { type: "boolean", description: "Explicitly allow replacing an existing output file (default: false)." },
          time_seconds: {
            type: "number",
            minimum: 0,
            description:
              "Time in the sequence to freeze (in seconds, finite, at least 0). Uses playhead if omitted.",
          },
          output_path: {
            type: "string",
            description:
              "Full path for the exported frame (e.g., /path/to/freeze.png)",
          },
          duration_seconds: {
            type: "number",
            description:
              "Length of the imported still in seconds, written as its Out mark and read back (default: 2, at most 3600).",
          },
        },
        required: ["output_path"],
      },
      handler: async (args: {
        time_seconds?: number;
        output_path: string;
        overwrite?: boolean;
        duration_seconds?: number;
      }) => {
        // A given time that is invalid must never fall back to the playhead frame.
        if (args.time_seconds !== undefined && (typeof args.time_seconds !== "number" || !Number.isFinite(args.time_seconds) || args.time_seconds < 0)) {
          return { success: false, error: "time_seconds must be a finite non-negative number; omit it to use the playhead. Nothing was exported or imported.", data: { mutationOutcome: "not_applied", timelineChanged: false } };
        }
        const durationSeconds = args.duration_seconds ?? 2;
        if (!Number.isFinite(durationSeconds) || durationSeconds <= 0 || durationSeconds > 3600) {
          return { success: false, error: "duration_seconds must be a finite number above 0 and at most 3600." };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          ${
            args.time_seconds !== undefined
              ? `var timeTicks = __requestedTickDigits(${args.time_seconds});`
              : `var timeTicks = seq.getPlayerPosition().ticks;`
          }

          var outputPath = "${escapeForExtendScript(args.output_path)}";
          var outputSlash = Math.max(outputPath.lastIndexOf("/"), outputPath.lastIndexOf(String.fromCharCode(92)));
          if (outputPath.lastIndexOf(".") <= outputSlash) outputPath += ".png";
          if (new File(outputPath).exists && ${args.overwrite !== true}) return __refuse("Output already exists; choose a new output_path or explicitly set overwrite true. No frame was exported or imported.");
          var res = __exportStillFrame(outputPath, timeTicks);
          if (!res.ok && res.notApplied) return __error(res.error, { mutationOutcome: "not_applied", timelineChanged: false });
          if (!res.ok) return __error(res.error + " [" + res.notes.join("; ") + "]");

          // Import back and find the new project item by node ID.
          var root = app.project.rootItem;
          var before = {};
          for (var b = 0; b < __childCount(root); b++) { var existing = __childAt(root, b); if (existing) before[String(existing.nodeId)] = true; }
          app.project.importFiles([res.path], true, root, false);
          var imported = null;
          for (var a = 0; a < __childCount(root); a++) {
            var child = __childAt(root, a);
            if (!child || before[String(child.nodeId)]) continue;
            var childPath = "";
            try { childPath = String(child.getMediaPath()); } catch (ePath) {}
            if (new File(childPath).fsName === new File(res.path).fsName) { imported = child; break; }
          }
          if (!imported) {
            return __jsonStringify({ success: false, error: "The frame was exported to " + res.path + " but Premiere did not import it as a project item.", data: { exported: true, path: res.path, imported: false } });
          }

          // The still's Out mark sets how long add_to_timeline places it. Live
          // 26.5.2: stills report 25 fps and floor marks to that grid (1.5 s reads
          // back 1.48 s), so write the nearest still frame a quarter frame late.
          var requestedDuration = ${durationSeconds};
          var stillFps = 0;
          try { stillFps = parseFloat(imported.getFootageInterpretation().frameRate); } catch (eStillRate) {}
          if (!(stillFps >= 1 && stillFps <= 240)) stillFps = 25;
          var stillFrames = Math.max(1, Math.round(requestedDuration * stillFps));
          var appliedDuration = null;
          try {
            imported.setOutPoint((stillFrames + 0.25) / stillFps, 4);
            appliedDuration = Number(imported.getOutPoint(4).seconds) - Number(imported.getInPoint(4).seconds);
          } catch (eStillOut) { appliedDuration = null; }
          var durationVerified = appliedDuration !== null && isFinite(appliedDuration) && Math.abs(appliedDuration - stillFrames / stillFps) < 0.5 / stillFps;

          return __result({
            exported: true,
            imported: true,
            verified: durationVerified,
            outcome: durationVerified ? "verified" : "committed_unverified",
            path: res.path,
            nodeId: String(imported.nodeId),
            itemName: imported.name,
            method: res.method,
            atSeconds: __ticksToSeconds(timeTicks),
            requestedDurationSeconds: requestedDuration,
            appliedDurationSeconds: appliedDuration,
            note: durationVerified
              ? "Frame exported and imported with its Out mark set. Add it with add_to_timeline; it runs for appliedDurationSeconds, snapped to the sequence frame."
              : "Frame exported and imported, but the still's length could not be set or read back; it may keep Premiere's default still duration."
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    create_source_freeze_frame: createSourceFreezeFrameTool(bridgeOptions, dependencies),

    set_sequence_frame_rate: {
      description: "Change the frame rate of the active sequence and verify it. Premiere re-snaps every clip to the new frame grid, so clips off that grid move by up to a frame; the result lists them (clipsMoved, movedClips) and changing back does not restore them.",
      parameters: {
        type: "object" as const,
        properties: {
          frame_rate: {
            type: "number",
            minimum: 1,
            maximum: 240,
            description:
              "New frame rate (e.g., 23.976, 24, 25, 29.97, 30, 50, 59.94, 60)",
          },
        },
        required: ["frame_rate"],
      },
      handler: async (args: { frame_rate: number }) => {
        if (!Number.isFinite(args.frame_rate) || args.frame_rate < 1 || args.frame_rate > 240) {
          return {
            success: false,
            error: "frame_rate must be a finite value between 1 and 240 fps",
          };
        }
        const frame = sequenceFrameTicks(args.frame_rate);
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          var requestedFps = ${args.frame_rate};
          var requestedTicks = ${frame.ticks};
          // Live 26.5.2: Premiere re-snaps every clip to the new frame grid, so
          // edits not on that grid move by up to a frame (a 29.97 -> 25 -> 29.97
          // round trip moved 21 of 44 clips by one frame). Record each clip's
          // span to report what moved.
          function clipSpans() {
            var spans = {};
            var groups = [["V", seq.videoTracks], ["A", seq.audioTracks]];
            for (var g = 0; g < groups.length; g++) {
              for (var t = 0; t < groups[g][1].numTracks; t++) {
                var clips = groups[g][1][t].clips;
                for (var c = 0; c < clips.numItems; c++) {
                  spans[groups[g][0] + t + ":" + clips[c].nodeId] = [parseFloat(clips[c].start.ticks), parseFloat(clips[c].end.ticks), parseFloat(clips[c].inPoint.ticks)];
                }
              }
            }
            return spans;
          }
          var spansBefore = clipSpans();
          var frameDuration = new Time();
          frameDuration.ticks = requestedTicks.toString();
          settings.videoFrameRate = frameDuration;
          seq.setSettings(settings);

          var applied = seq.getSettings();
          if (!applied || !applied.videoFrameRate) {
            return __error("Premiere did not return the updated sequence frame rate");
          }
          var appliedTicks = parseFloat(applied.videoFrameRate.ticks);
          if (!isFinite(appliedTicks) || Math.abs(appliedTicks - requestedTicks) > 1) {
            return __error(
              "Premiere did not apply the requested frame rate: expected " +
              requestedTicks + " ticks/frame, got " + appliedTicks
            );
          }

          var spansAfter = clipSpans();
          var moved = [];
          var movedCount = 0;
          var missing = 0;
          var maxShift = 0;
          for (var key in spansBefore) {
            if (!spansBefore.hasOwnProperty(key)) continue;
            var was = spansBefore[key], now = spansAfter[key];
            if (!now) { missing++; continue; }
            var shift = Math.max(Math.abs(now[0] - was[0]), Math.abs(now[1] - was[1]), Math.abs(now[2] - was[2]));
            if (shift <= 1) continue;
            movedCount++;
            if (shift > maxShift) maxShift = shift;
            if (moved.length < 50) moved.push({ clip: key, startShiftSeconds: __ticksToSeconds(String(now[0] - was[0])), endShiftSeconds: __ticksToSeconds(String(now[1] - was[1])), inShiftSeconds: __ticksToSeconds(String(now[2] - was[2])) });
          }
          var rateResult = {
            frameRate: requestedFps,
            exactFrameRate: ${frame.exactFrameRate},
            ntsc: ${frame.ntsc},
            ticksPerFrame: requestedTicks.toString(),
            sequence: seq.name,
            verified: true,
            clipsMoved: movedCount,
            clipsMissing: missing,
            maxShiftSeconds: __ticksToSeconds(String(maxShift)),
            movedClips: moved
          };
          if (movedCount || missing) rateResult.warning = "Premiere re-snapped clips to the new frame grid: " + movedCount + " clip(s) moved by up to " + rateResult.maxShiftSeconds + " s" + (missing ? " and " + missing + " clip(s) could not be found afterwards" : "") + ". Changing back does not restore their original positions; use Undo if that matters.";
          return __result(rateResult);
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_sequence_resolution: {
      description: "Change the resolution (frame size) of the active sequence.",
      parameters: {
        type: "object" as const,
        properties: {
          width: {
            type: "number",
            description: "Width in pixels",
          },
          height: {
            type: "number",
            description: "Height in pixels",
          },
        },
        required: ["width", "height"],
      },
      handler: async (args: { width: number; height: number }) => {
        if (![args.width, args.height].every((v) => Number.isInteger(v) && v >= 16 && v <= 16384)) {
          return { success: false, error: "width and height must be integers from 16 to 16384 pixels" };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          settings.videoFrameWidth = ${args.width};
          settings.videoFrameHeight = ${args.height};
          seq.setSettings(settings);

          var applied = seq.getSettings();
          if (!applied || Number(applied.videoFrameWidth) !== ${args.width} || Number(applied.videoFrameHeight) !== ${args.height}) {
            return __error("Premiere did not apply the requested frame size: got " +
              (applied ? applied.videoFrameWidth + "x" + applied.videoFrameHeight : "no settings"));
          }
          return __result({ width: ${args.width}, height: ${args.height}, sequence: seq.name, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_sequence_audio_settings: {
      description:
        "Change audio settings of the active sequence (sample rate, channel type).",
      parameters: {
        type: "object" as const,
        properties: {
          sample_rate: {
            type: "number",
            description: "Audio sample rate (e.g., 44100, 48000, 96000)",
          },
          channel_type: {
            type: "number",
            description:
              "Channel type: 0=Mono, 1=Stereo, 2=5.1, 3=Multichannel",
          },
        },
      },
      handler: async (args: {
        sample_rate?: number;
        channel_type?: number;
      }) => {
        if (args.sample_rate !== undefined &&
          (!Number.isFinite(args.sample_rate) || args.sample_rate < 1 || args.sample_rate > 768000)) {
          return {
            success: false,
            error: "sample_rate must be a finite value between 1 and 768000 Hz",
          };
        }
        if (args.channel_type !== undefined &&
          (!Number.isInteger(args.channel_type) || args.channel_type < 0 || args.channel_type > 5)) {
          return {
            success: false,
            error: "channel_type must be an integer from 0 to 5",
          };
        }
        if (args.sample_rate === undefined && args.channel_type === undefined) {
          return {
            success: false,
            error: "Provide sample_rate and/or channel_type.",
          };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          ${args.sample_rate !== undefined ? `
          var requestedSampleRate = ${args.sample_rate};
          var requestedTicksPerSample = Math.round(TICKS_PER_SECOND / requestedSampleRate);
          var sampleDuration = new Time();
          sampleDuration.ticks = requestedTicksPerSample.toString();
          settings.audioSampleRate = sampleDuration;` : ""}
          ${args.channel_type !== undefined ? `settings.audioChannelType = ${args.channel_type};` : ""}
          seq.setSettings(settings);

          var applied = seq.getSettings();
          if (!applied) return __error("Premiere did not return updated sequence settings");
          ${args.sample_rate !== undefined ? `
          if (!applied.audioSampleRate) return __error("Premiere did not return the updated audio sample rate");
          var appliedTicksPerSample = parseFloat(applied.audioSampleRate.ticks);
          if (!isFinite(appliedTicksPerSample) || Math.abs(appliedTicksPerSample - requestedTicksPerSample) > 1) {
            return __error(
              "Premiere did not apply the requested audio sample rate: expected " +
              requestedTicksPerSample + " ticks/sample, got " + appliedTicksPerSample
            );
          }` : ""}
          ${args.channel_type !== undefined ? `
          if (applied.audioChannelType !== ${args.channel_type}) {
            return __error("Premiere did not apply the requested audio channel type");
          }` : ""}
          return __result({
            sequence: seq.name,
            ${args.sample_rate !== undefined ? `sampleRate: requestedSampleRate, ticksPerSample: requestedTicksPerSample.toString(),` : ""}
            ${args.channel_type !== undefined ? `channelType: applied.audioChannelType,` : ""}
            verified: true
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_sequence_pixel_aspect_ratio: {
      description:
        "Change the pixel aspect ratio of the active sequence, or return a capability error when the legacy host does not expose a writable setting.",
      parameters: {
        type: "object" as const,
        properties: {
          ratio: {
            type: "string",
            description:
              "Pixel aspect ratio string (for example '1.0' for square pixels or '1.4222' for 16:9 DV).",
          },
        },
        required: ["ratio"],
      },
      handler: async (args: { ratio: string }) => {
        if (typeof args.ratio !== "string") {
          return { success: false, error: "ratio must be a positive decimal string such as '1.0' or '1.4222'." };
        }
        const ratio = args.ratio.trim();
        if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(ratio) || Number(ratio) <= 0) {
          return { success: false, error: "ratio must be a positive decimal string such as '1.0' or '1.4222'." };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          var requestedRatio = "${ratio}";
          var currentRatio;
          try {
            currentRatio = settings.videoPixelAspectRatio;
          } catch (eRead) {
            return __error("This Premiere host does not expose a readable sequence pixel-aspect-ratio setting: " + eRead.toString());
          }
          if (typeof currentRatio === "undefined") {
            return __error("This Premiere host does not expose a writable sequence pixel-aspect-ratio setting. No sequence settings were changed.");
          }

          // Hosts format the ratio differently ("1", "1.0", "1:1", "1.42222"), so
          // compare the numeric value instead of the string (#642).
          var parseRatio = function (value) {
            var text = String(value);
            var pair = /^\\s*([0-9]+(?:\\.[0-9]+)?)\\s*[:\\/]\\s*([0-9]+(?:\\.[0-9]+)?)\\s*$/.exec(text);
            if (pair) return Number(pair[2]) > 0 ? Number(pair[1]) / Number(pair[2]) : NaN;
            return parseFloat(text);
          };
          // A request that already matches succeeds even where the setting is read-only.
          var currentText = String(currentRatio);
          var currentValue = parseRatio(currentText);
          if (isFinite(currentValue) && Math.abs(currentValue - parseRatio(requestedRatio)) <= 0.001) {
            return __result({ ratio: requestedRatio, hostRatio: currentText, sequence: seq.name, alreadySet: true, verified: true });
          }

          try {
            settings.videoPixelAspectRatio = requestedRatio;
          } catch (eAssign) {
            return __error("This Premiere host rejected the sequence pixel-aspect-ratio update. No sequence settings were changed: " + eAssign.toString());
          }
          var settingsApplied;
          try {
            settingsApplied = seq.setSettings(settings);
          } catch (eSet) {
            return __error("Premiere could not apply the sequence pixel-aspect-ratio update: " + eSet.toString());
          }
          if (settingsApplied === false) {
            return __error("Premiere rejected the sequence pixel-aspect-ratio update. No sequence settings were changed.");
          }

          var observed;
          try {
            observed = seq.getSettings();
          } catch (eVerify) {
            return __error("Premiere could not read back the sequence pixel-aspect-ratio update: " + eVerify.toString());
          }
          if (!observed) return __error("Premiere did not return sequence settings after the pixel-aspect-ratio update");

          var observedRatio;
          try {
            observedRatio = String(observed.videoPixelAspectRatio);
          } catch (eObserved) {
            return __error("Premiere did not expose the applied sequence pixel-aspect ratio for verification: " + eObserved.toString());
          }
          var requestedValue = parseRatio(requestedRatio);
          var observedValue = parseRatio(observedRatio);
          if (!isFinite(observedValue) || Math.abs(observedValue - requestedValue) > 0.001) {
            return __error("Premiere did not apply the requested sequence pixel aspect ratio " + requestedRatio + "; it reads back as " + observedRatio + ".");
          }

          return __result({ ratio: requestedRatio, observedRatio: observedRatio, sequence: seq.name, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_sequence_field_type: {
      description: "Set the field order of the active sequence.",
      parameters: {
        type: "object" as const,
        properties: {
          field_type: {
            type: "number",
            description:
              "0=No Fields (Progressive), 1=Upper Field First, 2=Lower Field First",
          },
        },
        required: ["field_type"],
      },
      handler: async (args: { field_type: number }) => {
        if (![0, 1, 2].includes(args.field_type)) {
          return { success: false, error: "field_type must be 0 (progressive), 1 (upper field first) or 2 (lower field first)" };
        }
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          settings.videoFieldType = ${args.field_type};
          seq.setSettings(settings);

          var applied = seq.getSettings();
          if (!applied || Number(applied.videoFieldType) !== ${args.field_type}) {
            return __error("Premiere did not apply the requested field type: got " + (applied ? applied.videoFieldType : "no settings"));
          }
          return __result({ fieldType: ${args.field_type}, sequence: seq.name, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_all_project_paths: {
      description:
        "Get all unique media file paths used in the project. Useful for asset management and archiving.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var paths = {};
          function scan(bin) {
            for (var i = 0; i < bin.children.numItems; i++) {
              var item = bin.children[i];
              try {
                var mp = item.getMediaPath();
                if (mp && !paths[mp]) {
                  paths[mp] = {
                    path: mp,
                    name: item.name,
                    nodeId: item.nodeId,
                    offline: false
                  };
                  try { paths[mp].offline = item.isOffline(); } catch(e) {}
                }
              } catch(e) {}
              if (item.type === 2) scan(item);
            }
          }
          scan(app.project.rootItem);

          var result = [];
          for (var key in paths) {
            if (paths.hasOwnProperty(key)) result.push(paths[key]);
          }
          return __result({ pathCount: result.length, paths: result });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_unused_media: {
      description:
        "Find project items that are NOT used in any sequence. Useful for cleaning up projects. Results are paged (default 100 items) and can be filtered by a case-insensitive name substring; follow nextOffset while truncated is true.",
      parameters: {
        type: "object" as const,
        properties: mediaReportPagingProperties("unused project items"),
      },
      handler: async (args: MediaReportPagingArgs = {}) => {
        const paging = parseMediaReportPaging(args);
        if ("error" in paging) return { success: false, error: paging.error };
        const script = buildToolScript(`
          // One pass over every sequence (shared with delete_multiple_project_items).
          var usedIds = __buildTimelineUsageIndex().usedIds;

          var needle = "${escapeForExtendScript(paging.contains)}".toLowerCase();
          var offset = ${paging.offset};
          var limit = ${paging.limit};
          function nameMatches(name) {
            if (!needle) return true;
            var text = name === undefined || name === null ? "" : String(name);
            return text.toLowerCase().indexOf(needle) >= 0;
          }

          // Then find items not in usedIds. Only items inside the requested page
          // are materialized so large projects stay bounded.
          var total = 0;
          var unused = [];
          function findUnused(bin) {
            var count = __childCount(bin);
            for (var i = 0; i < count; i++) {
              var item = __childAt(bin, i);
              if (!item) continue;
              var itemType = null;
              try { itemType = item.type; } catch(e) {}
              if ((itemType === 1 || itemType === 4) && !usedIds[__nodeIdOf(item)]) { // clips and files
                var itemName = "";
                try { itemName = item.name; } catch(e) {}
                if (nameMatches(itemName)) {
                  if (total >= offset && unused.length < limit) {
                    var entry = {
                      nodeId: item.nodeId,
                      name: itemName,
                      treePath: item.treePath
                    };
                    try { entry.mediaPath = item.getMediaPath(); } catch(e) {}
                    unused.push(entry);
                  }
                  total++;
                }
              }
              if (__isBinItem(item)) findUnused(item);
            }
          }
          findUnused(app.project.rootItem);

          var nextOffset = offset + unused.length < total ? offset + unused.length : null;
          return __result({
            unusedCount: total,
            total: total,
            offset: offset,
            limit: limit,
            returned: unused.length,
            truncated: nextOffset !== null,
            nextOffset: nextOffset,
            contains: needle || null,
            items: unused
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_duplicate_media: {
      description:
        "Find project items that reference the same source media file. Useful for consolidation. After Effects compositions imported from the same .aep/.aepx are only grouped when their comp names also match. Groups are paged (default 100) and can be filtered by a case-insensitive item-name substring; follow nextOffset while truncated is true.",
      parameters: {
        type: "object" as const,
        properties: mediaReportPagingProperties("duplicate media groups (a group matches contains when any item name matches)"),
      },
      handler: async (args: MediaReportPagingArgs = {}) => {
        const paging = parseMediaReportPaging(args);
        if ("error" in paging) return { success: false, error: paging.error };
        const script = buildToolScript(`
          var pathMap = {};
          var groupKeys = [];
          function scan(bin) {
            var count = __childCount(bin);
            for (var i = 0; i < count; i++) {
              var item = __childAt(bin, i);
              if (!item) continue;
              try {
                var mp = item.getMediaPath();
                var nodeId = String(item.nodeId || "");
                var itemName = "";
                try { itemName = String(item.name); } catch(nameError) {}
                // After Effects comps imported from one project share the .aep
                // media path. They are distinct media unless the comp names match.
                var aeCompName = mp && /\\.aepx?$/i.test(String(mp)) ? itemName : null;
                var key = aeCompName === null ? "path:" + mp : "aecomp:" + mp + "|" + aeCompName;
                // A project item can be exposed more than once while Premiere walks
                // bins. Only distinct, stable node IDs can establish a duplicate.
                if (mp && nodeId) {
                  if (!pathMap.hasOwnProperty(key)) {
                    pathMap[key] = { mediaPath: String(mp), aeCompName: aeCompName, items: [], nodeIds: {} };
                    groupKeys.push(key);
                  }
                  if (!pathMap[key].nodeIds[nodeId]) {
                    pathMap[key].nodeIds[nodeId] = true;
                    pathMap[key].items.push({ nodeId: nodeId, name: itemName, treePath: item.treePath });
                  }
                }
              } catch(e) {}
              if (__isBinItem(item)) scan(item);
            }
          }
          scan(app.project.rootItem);

          var needle = "${escapeForExtendScript(paging.contains)}".toLowerCase();
          var offset = ${paging.offset};
          var limit = ${paging.limit};
          function groupMatches(group) {
            if (!needle) return true;
            for (var m = 0; m < group.items.length; m++) {
              if (String(group.items[m].name).toLowerCase().indexOf(needle) >= 0) return true;
            }
            return false;
          }

          var total = 0;
          var duplicates = [];
          for (var g = 0; g < groupKeys.length; g++) {
            var group = pathMap[groupKeys[g]];
            if (group.items.length > 1 && groupMatches(group)) {
              if (total >= offset && duplicates.length < limit) {
                var entry = { mediaPath: group.mediaPath, count: group.items.length, items: group.items };
                if (group.aeCompName !== null) entry.aeCompName = group.aeCompName;
                duplicates.push(entry);
              }
              total++;
            }
          }

          var nextOffset = offset + duplicates.length < total ? offset + duplicates.length : null;
          return __result({
            duplicateGroupCount: total,
            total: total,
            offset: offset,
            limit: limit,
            returned: duplicates.length,
            truncated: nextOffset !== null,
            nextOffset: nextOffset,
            contains: needle || null,
            duplicates: duplicates
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    lift_selection: {
      description:
        "EXPERIMENTAL (undocumented QE DOM: the sequence lift command, exposed as left() on 25.2). Lift (remove without closing the gap) the content between the sequence in/out points on every targeted, unlocked track, then verify the range is empty on those tracks and nothing else on them moved. Marks that Premiere stored just off a frame are first re-written on that exact frame through QE (marksRewritten). Requires sequence in/out marks that do not span the whole sequence. Untargeted tracks are not verified; any that changed are listed in otherTracksChanged.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          ${IN_OUT_EDIT_PREAMBLE}
          var liftName = qeSeq.lift ? "lift" : (qeSeq.left ? "left" : null);
          if (!liftName) return __error("This Premiere host exposes no QE lift command. No clips were changed.");
          try {
            qeSeq[liftName]();
          } catch (eLift) {
            return failAfterEdit("Premiere's lift failed: " + eLift.toString(), {});
          }
          var leftovers = [];
          for (var p = 0; p < targeted.length; p++) {
            var track = targeted[p].track;
            for (var c = 0; c < track.clips.numItems; c++) {
              var clip = track.clips[c];
              var cs = parseFloat(clip.start.ticks), ce = parseFloat(clip.end.ticks);
              if (cs < outTicks - halfFrame && ce > inTicks + halfFrame) {
                leftovers.push({ track: targeted[p].label, name: clip.name, startSeconds: __ticksToSeconds(String(cs)), endSeconds: __ticksToSeconds(String(ce)) });
              }
            }
          }
          if (leftovers.length) return failAfterEdit("Premiere's lift left clips inside the in/out range on targeted tracks.", { leftovers: leftovers });
          var problems = coverageProblems(0);
          if (problems.length) return failAfterEdit("Premiere's lift removed more or less than the in/out range: " + problems.join("; ") + ".", { problems: problems });
          var edited = [];
          for (var e = 0; e < targeted.length; e++) edited.push(targeted[e].label);
          return __result({
            lifted: true,
            inSeconds: inSeconds,
            outSeconds: outSeconds,
            gapSeconds: Math.round((outSeconds - inSeconds) * 1000) / 1000,
            marksRewritten: marksRewritten,
            tracksEdited: edited,
            otherTracksChanged: otherTracksChanged(),
            sequenceEndSeconds: __ticksToSeconds(seq.end),
            verified: true
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    extract_selection: {
      description:
        "EXPERIMENTAL (undocumented QE DOM: extract()). Extract (remove and close the gap) the content between the sequence in/out points on every targeted, unlocked track, then verify each targeted track lost exactly the range and its later clips moved up by the range. Marks that Premiere stored just off a frame are first re-written on that exact frame through QE (marksRewritten). Requires sequence in/out marks that do not span the whole sequence. Premiere can also change untargeted tracks (for example the linked audio of targeted video, or sync-locked tracks); those are not verified but are listed in otherTracksChanged.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          ${IN_OUT_EDIT_PREAMBLE}
          var endBefore = parseFloat(seq.end);
          try {
            qeSeq.extract();
          } catch (eExtract) {
            return failAfterEdit("Premiere's extract failed: " + eExtract.toString(), {});
          }
          var shift = outTicks - inTicks;
          var problems = coverageProblems(shift);
          for (var p = 0; p < targeted.length; p++) {
            var track = targeted[p].track;
            for (var m = 0; m < targeted[p].after.length; m++) {
              var want = targeted[p].after[m];
              var found = null;
              for (var c = 0; c < track.clips.numItems; c++) if (String(track.clips[c].nodeId) === want.nodeId) { found = track.clips[c]; break; }
              if (!found) { problems.push(targeted[p].label + ": a clip after the range is missing"); continue; }
              var moved = want.start - parseFloat(found.start.ticks);
              if (Math.abs(moved - shift) > halfFrame) problems.push(targeted[p].label + ": '" + found.name + "' moved " + __ticksToSeconds(String(moved)) + "s, expected " + __ticksToSeconds(String(shift)) + "s");
            }
          }
          if (problems.length) return failAfterEdit("Premiere's extract did not close the in/out range as expected: " + problems.join("; ") + ".", { problems: problems });
          var endAfter = parseFloat(seq.end);
          var edited = [];
          for (var e = 0; e < targeted.length; e++) edited.push(targeted[e].label);
          return __result({
            extracted: true,
            inSeconds: inSeconds,
            outSeconds: outSeconds,
            removedSeconds: Math.round((outSeconds - inSeconds) * 1000) / 1000,
            marksRewritten: marksRewritten,
            tracksEdited: edited,
            otherTracksChanged: otherTracksChanged(),
            sequenceEndBeforeSeconds: __ticksToSeconds(String(endBefore)),
            sequenceEndSeconds: __ticksToSeconds(String(endAfter)),
            lockedTracksKept: anyLocked,
            verified: true
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_clip_links: {
      description:
        "Get information about linked clips (audio/video linked together) for a given clip.",
      parameters: {
        type: "object" as const,
        properties: {
          node_id: {
            type: "string",
            description: "Node ID of the clip",
          },
        },
        required: ["node_id"],
      },
      handler: async (args: { node_id: string }) => {
        const script = buildToolScript(`
          var result = __findClip("${escapeForExtendScript(args.node_id)}");
          if (!result) return __refuse("Clip not found");

          var clip = result.clip;
          var info = {
            nodeId: clip.nodeId,
            name: clip.name,
            trackType: result.trackType,
            trackIndex: result.trackIndex
          };

          // Find linked clips by matching projectItem and overlapping time
          var linked = [];
          var seq = app.project.activeSequence;
          var clipStart = clip.start.ticks;
          var clipEnd = clip.end.ticks;
          var srcId = null;
          try { srcId = clip.projectItem ? clip.projectItem.nodeId : null; } catch(e) {}

          function findLinked(tracks, type) {
            for (var t = 0; t < tracks.numTracks; t++) {
              for (var c = 0; c < tracks[t].clips.numItems; c++) {
                var other = tracks[t].clips[c];
                if (other.nodeId === clip.nodeId) continue;
                // Check same source and overlapping time
                try {
                  var otherSrcId = other.projectItem ? other.projectItem.nodeId : null;
                  if (srcId && otherSrcId === srcId && other.start.ticks === clipStart) {
                    linked.push({
                      nodeId: other.nodeId,
                      name: other.name,
                      trackType: type,
                      trackIndex: t,
                      startSeconds: __ticksToSeconds(other.start.ticks),
                      endSeconds: __ticksToSeconds(other.end.ticks)
                    });
                  }
                } catch(e) {}
              }
            }
          }

          findLinked(seq.videoTracks, "video");
          findLinked(seq.audioTracks, "audio");

          info.linkedClips = linked;
          info.linkedCount = linked.length;

          return __result(info);
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_sequence_markers_by_type: {
      description:
        "Get all markers of a specific type (comment, chapter, web link, etc.) from a sequence.",
      parameters: {
        type: "object" as const,
        properties: {
          marker_type: {
            type: "string",
            enum: [
              "Comment",
              "Chapter",
              "Segmentation",
              "WebLink",
              "FlashCuePoint",
            ],
            description: "Type of marker to filter",
          },
          sequence_id: {
            type: "string",
            description:
              "Sequence name or ID. Uses active sequence if omitted.",
          },
        },
        required: ["marker_type"],
      },
      handler: async (args: { marker_type: string; sequence_id?: string }) => {
        const seqLookup = args.sequence_id
          ? `var seq = __findSequence("${escapeForExtendScript(args.sequence_id)}"); if (!seq) return __error("Sequence not found");`
          : `var seq = app.project.activeSequence; if (!seq) return __error("No active sequence");`;

        const script = buildToolScript(`
          ${seqLookup}

          var selectedSequence = { id: String(seq.sequenceID), name: String(seq.name || "") };
          var markerCollection = seq.markers;
          if (!markerCollection || typeof markerCollection.getFirstMarker !== "function" || typeof markerCollection.getNextMarker !== "function") {
            return __error("The requested sequence does not expose a readable marker collection");
          }
          var markers = [];
          var m = markerCollection.getFirstMarker();
          while (m) {
            if (m.type === "${escapeForExtendScript(args.marker_type)}") {
              markers.push({
                name: m.name,
                comments: m.comments,
                startSeconds: __ticksToSeconds(m.start.ticks),
                endSeconds: __ticksToSeconds(m.end.ticks),
                type: m.type
              });
            }
            m = markerCollection.getNextMarker(m);
          }

          return __result({ sequence: selectedSequence, type: "${escapeForExtendScript(args.marker_type)}", count: markers.length, markers: markers });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_clip_markers: {
      description:
        "Get all markers on a specific project item (source clip markers, not sequence markers).",
      parameters: {
        type: "object" as const,
        properties: {
          item_id: {
            type: "string",
            description: "Node ID or name of the project item, or the sequence ID of a sequence",
          },
        },
        required: ["item_id"],
      },
      handler: async (args: { item_id: string }) => {
        const script = buildToolScript(`
          var item = __findProjectItem("${escapeForExtendScript(args.item_id)}");
          if (!item) return __refuse("Item not found");

          var markers = [];
          try {
            var m = item.getMarkers().getFirstMarker();
            while (m) {
              var mi = {
                name: m.name,
                comments: m.comments,
                startSeconds: __ticksToSeconds(m.start.ticks),
                type: m.type
              };
              try { mi.endSeconds = __ticksToSeconds(m.end.ticks); } catch(e) {}
              try { mi.colorIndex = m.getColorByIndex(); } catch(e) {}
              markers.push(mi);
              m = item.getMarkers().getNextMarker(m);
            }
          } catch(e) {}

          return __result({ item: item.name, markerCount: markers.length, markers: markers });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    add_marker_to_project_item: {
      description: "Add a marker to a project item (source clip marker). EXPERIMENTAL QE: records an observed marker boundary for guarded Undo/Redo; crossing it is refused by default, and unreadable history records unknown protection. This boundary does not verify native marker reversal. Marker start and end storage are compared at exact integer ticks; unsupported time writes remain unverified with the created marker identity when available.",
      parameters: {
        type: "object" as const,
        properties: {
          item_id: {
            type: "string",
            description: "Node ID or name of the project item, or the sequence ID of a sequence",
          },
          time_seconds: {
            type: "number",
            description: "Time in seconds for the marker",
          },
          name: {
            type: "string",
            description: "Marker name",
          },
          comments: {
            type: "string",
            description: "Marker comments",
          },
          duration_seconds: {
            type: "number",
            description:
              "Duration of the marker in seconds (0 for point marker)",
          },
          type: {
            type: "string",
            enum: ["Comment", "Chapter", "Segmentation", "WebLink"],
            description: "Marker type (default: Comment)",
          },
          color_index: {
            type: "number",
            description: "Color label index (0-7)",
          },
        },
        required: ["item_id", "time_seconds"],
      },
      handler: async (args: {
        item_id: string;
        time_seconds: number;
        name?: string;
        comments?: string;
        duration_seconds?: number;
        type?: string;
        color_index?: number;
      }) => {
        if (typeof args.time_seconds !== "number" || !Number.isFinite(args.time_seconds) || args.time_seconds < 0) {
          return { success: false, error: "time_seconds must be a finite, non-negative number of seconds." };
        }
        if (args.duration_seconds !== undefined && (typeof args.duration_seconds !== "number" || !Number.isFinite(args.duration_seconds) || args.duration_seconds < 0)) {
          return { success: false, error: "duration_seconds must be a finite, non-negative number of seconds." };
        }
        if (args.color_index !== undefined && (!Number.isInteger(args.color_index) || args.color_index < 0 || args.color_index > 7)) {
          return { success: false, error: "color_index must be an integer from 0 to 7." };
        }
        if (args.type !== undefined && !["Comment", "Chapter", "Segmentation", "WebLink"].includes(args.type)) {
          return { success: false, error: "type must be Comment, Chapter, Segmentation or WebLink." };
        }
        const endSeconds = args.duration_seconds ? args.time_seconds + args.duration_seconds : undefined;
        const script = buildToolScript(`
          var item = __findProjectItem("${escapeForExtendScript(args.item_id)}");
          if (!item) return __refuse("Item not found");

          var markers = item.getMarkers();
          if (!markers) return __refuse("This project item has no marker collection.");
          var markerBarrier = __rememberMarkerUndoBarrier(__readUndoIndex());
          if (!markerBarrier.ok) return __error(markerBarrier.error);
          var requestedMarkerTicks = __secondsToTicks(${args.time_seconds});
          var requestedMarkerEndTicks = __secondsToTicks(${endSeconds ?? args.time_seconds});
          if (!isFinite(requestedMarkerTicks) || !isFinite(requestedMarkerEndTicks)) return __error("Marker time exceeds the finite tick range; no marker was created.");
          var marker = markers.createMarker(${args.time_seconds});
          if (!marker) return __error("Premiere did not return a source marker after creation; inspect before retrying.", { outcome: "committed_unverified", timelineChanged: null, verified: false });
          ${args.name ? `marker.name = "${escapeForExtendScript(args.name)}";` : ""}
          ${args.comments ? `marker.comments = "${escapeForExtendScript(args.comments)}";` : ""}
          ${args.type ? `marker.type = "${escapeForExtendScript(args.type)}";` : ""}
          ${args.color_index !== undefined ? `marker.setColorByIndex(${args.color_index});` : ""}
          var markerClock = __setMarkerRangeTicks(marker, requestedMarkerTicks, requestedMarkerEndTicks);
          if (!markerClock.ok) return __error("The source marker was created but its exact tick range could not be verified; inspect before retrying.", { markerCreated: true, timelineChanged: true, verified: false, outcome: "committed_unverified", guid: marker.guid ? String(marker.guid) : null, requestedTicks: __tickDigits(requestedMarkerTicks), storedTicks: markerClock.startTicks, storedEndTicks: markerClock.endTicks });

          var problems = [], unverifiedFields = [];
          ${args.name ? `if (String(marker.name) !== "${escapeForExtendScript(args.name)}") problems.push("name reads back as " + marker.name);` : ""}
          ${args.comments ? `if (String(marker.comments) !== "${escapeForExtendScript(args.comments)}") problems.push("comments read back as " + marker.comments);` : ""}
          ${args.type ? `if (String(marker.type) !== "${args.type}") problems.push("type reads back as " + marker.type);` : ""}
          ${endSeconds !== undefined ? `if (!(Math.abs(parseFloat(marker.end.seconds) - ${endSeconds}) < 0.01)) problems.push("end reads back as " + marker.end.seconds + "s");` : ""}
          ${args.color_index !== undefined ? `var color = null; try { color = marker.getColorByIndex(); } catch (eColor) {} if (typeof color !== "number" || !isFinite(color)) unverifiedFields.push("color"); else if (color !== ${args.color_index}) problems.push("color index reads back as " + color);` : ""}
          if (problems.length) {
            return __error("The marker was created at ${args.time_seconds}s on " + item.name + ", but " + problems.join("; ") + ".", { markerCreated: true, timelineChanged: true, verified: false, outcome: "committed_unverified", unverifiedFields: unverifiedFields });
          }

          return __result({ added: true, verified: unverifiedFields.length === 0, outcome: unverifiedFields.length ? "committed_unverified" : "verified", unverifiedFields: unverifiedFields, item: item.name, requestedTicks: __tickDigits(requestedMarkerTicks), storedTicks: markerClock.startTicks, storedEndTicks: markerClock.endTicks, timeSeconds: __ticksToSeconds(marker.start.ticks), endSeconds: parseFloat(marker.end.seconds), name: marker.name, type: marker.type });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_sequence_display_format: {
      description: "Set the timecode display format for the active sequence and read it back. Uses Premiere's display codes (video 100-113, audio 200-201); the older 0-11 and 0-1 values are mapped onto them.",
      parameters: {
        type: "object" as const,
        properties: {
          video_display_format: {
            type: "number",
            description:
              "Video: 100=24 Timecode, 101=25 Timecode, 102=29.97 Drop-frame, 103=29.97 Non-drop-frame, 104=30 Timecode, 105=50 Timecode, 106=59.94 Drop-frame, 107=59.94 Non-drop-frame, 108=60 Timecode, 109=Frames, 110=23.976 Timecode, 111=Feet+Frames 16mm, 112=Feet+Frames 35mm, 113=48 Timecode. 0-13 are accepted as 100-113.",
          },
          audio_display_format: {
            type: "number",
            description: "Audio: 200=Audio Samples, 201=Milliseconds. 0 and 1 are accepted as 200 and 201.",
          },
        },
      },
      handler: async (args: {
        video_display_format?: number;
        audio_display_format?: number;
      }) => {
        if (args.video_display_format === undefined && args.audio_display_format === undefined) {
          return { success: false, error: "Provide video_display_format and/or audio_display_format." };
        }
        // Live 26.5.2: Premiere stores any number here and reads it back, but only
        // its 100-113 / 200-201 codes mean anything (Time.getFormatted with 2
        // prints non-drop 00:02:13:10; with 102 it prints drop-frame 00;02;13;14).
        const video = args.video_display_format === undefined ? undefined
          : Number.isInteger(args.video_display_format) && args.video_display_format >= 0 && args.video_display_format <= 13 ? args.video_display_format + 100
          : args.video_display_format;
        const audio = args.audio_display_format === undefined ? undefined
          : args.audio_display_format === 0 || args.audio_display_format === 1 ? args.audio_display_format + 200
          : args.audio_display_format;
        if (video !== undefined && !(Number.isInteger(video) && video >= 100 && video <= 113)) {
          return { success: false, error: "video_display_format must be a Premiere display code from 100 to 113 (or 0 to 13)." };
        }
        if (audio !== undefined && audio !== 200 && audio !== 201) {
          return { success: false, error: "audio_display_format must be 200 (audio samples) or 201 (milliseconds), or 0 / 1." };
        }
        args = { video_display_format: video, audio_display_format: audio };
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var settings = seq.getSettings();
          if (!settings) return __refuse("Could not get sequence settings");

          ${args.video_display_format !== undefined ? `settings.videoDisplayFormat = ${args.video_display_format};` : ""}
          ${args.audio_display_format !== undefined ? `settings.audioDisplayFormat = ${args.audio_display_format};` : ""}
          seq.setSettings(settings);

          var applied = seq.getSettings();
          if (!applied) return __error("Premiere did not return sequence settings after the display-format update");
          ${args.video_display_format !== undefined ? `if (Number(applied.videoDisplayFormat) !== ${args.video_display_format}) return __error("Premiere did not apply the requested video display format: got " + applied.videoDisplayFormat);` : ""}
          ${args.audio_display_format !== undefined ? `if (Number(applied.audioDisplayFormat) !== ${args.audio_display_format}) return __error("Premiere did not apply the requested audio display format: got " + applied.audioDisplayFormat);` : ""}
          return __result({ sequence: seq.name, videoDisplayFormat: applied.videoDisplayFormat, audioDisplayFormat: applied.audioDisplayFormat, verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_clip_at_playhead: {
      description:
        "Get all clips at the current playhead position across all tracks.",
      parameters: {
        type: "object" as const,
        properties: {
          track_type: {
            type: "string",
            enum: ["video", "audio", "both"],
            description: "Track type to check (default: both)",
          },
        },
      },
      handler: async (args: { track_type?: string }) => {
        const trackType = args.track_type || "both";
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var posTicks = parseFloat(seq.getPlayerPosition().ticks);
          var clips = [];

          function findAtPlayhead(tracks, type) {
            for (var t = 0; t < tracks.numTracks; t++) {
              for (var c = 0; c < tracks[t].clips.numItems; c++) {
                var clip = tracks[t].clips[c];
                var cs = parseFloat(clip.start.ticks);
                var ce = parseFloat(clip.end.ticks);
                if (cs <= posTicks && ce > posTicks) {
                  var ci = {
                    nodeId: clip.nodeId,
                    name: clip.name,
                    trackType: type,
                    trackIndex: t,
                    trackName: tracks[t].name,
                    clipIndex: c,
                    startSeconds: __ticksToSeconds(clip.start.ticks),
                    endSeconds: __ticksToSeconds(clip.end.ticks)
                  };
                  try { ci.enabled = !__isClipDisabled(clip); } catch(e) { ci.enabled = true; }
                  clips.push(ci);
                }
              }
            }
          }

          if ("${trackType}" !== "audio") findAtPlayhead(seq.videoTracks, "video");
          if ("${trackType}" !== "video") findAtPlayhead(seq.audioTracks, "audio");

          return __result({
            playheadSeconds: __ticksToSeconds(seq.getPlayerPosition().ticks),
            clipCount: clips.length,
            clips: clips
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_next_edit_point: {
      description:
        "Find the next or previous edit point (clip boundary) from the playhead position.",
      parameters: {
        type: "object" as const,
        properties: {
          direction: {
            type: "string",
            enum: ["next", "previous"],
            description: "Direction to search (default: next)",
          },
          track_type: {
            type: "string",
            enum: ["video", "audio", "both"],
            description: "Track type to check (default: both)",
          },
        },
      },
      handler: async (args: { direction?: string; track_type?: string }) => {
        const direction = args.direction || "next";
        const trackType = args.track_type || "both";
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var posTicks = parseFloat(seq.getPlayerPosition().ticks);
          var editPoints = [];

          function collectPoints(tracks, type) {
            for (var t = 0; t < tracks.numTracks; t++) {
              for (var c = 0; c < tracks[t].clips.numItems; c++) {
                var clip = tracks[t].clips[c];
                editPoints.push(parseFloat(clip.start.ticks));
                editPoints.push(parseFloat(clip.end.ticks));
              }
            }
          }

          if ("${trackType}" !== "audio") collectPoints(seq.videoTracks, "video");
          if ("${trackType}" !== "video") collectPoints(seq.audioTracks, "audio");

          // Sort and deduplicate
          editPoints.sort(function(a, b) { return a - b; });
          var unique = [];
          for (var i = 0; i < editPoints.length; i++) {
            if (unique.length === 0 || editPoints[i] !== unique[unique.length - 1]) {
              unique.push(editPoints[i]);
            }
          }

          var found = null;
          if ("${direction}" === "next") {
            for (var i = 0; i < unique.length; i++) {
              if (unique[i] > posTicks + 1) { found = unique[i]; break; }
            }
          } else {
            for (var i = unique.length - 1; i >= 0; i--) {
              if (unique[i] < posTicks - 1) { found = unique[i]; break; }
            }
          }

          if (found === null) return __result({ found: false, direction: "${direction}" });

          return __result({
            found: true,
            direction: "${direction}",
            editPointSeconds: __ticksToSeconds("" + found),
            playheadSeconds: __ticksToSeconds("" + posTicks)
          });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    move_playhead_to_edit: {
      description: "Move the playhead to the next or previous edit point.",
      parameters: {
        type: "object" as const,
        properties: {
          direction: {
            type: "string",
            enum: ["next", "previous"],
            description: "Direction (default: next)",
          },
        },
      },
      handler: async (args: { direction?: string }) => {
        const direction = args.direction || "next";
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var posTicks = parseFloat(seq.getPlayerPosition().ticks);
          var editPoints = [];

          function collectPoints(tracks) {
            for (var t = 0; t < tracks.numTracks; t++) {
              for (var c = 0; c < tracks[t].clips.numItems; c++) {
                editPoints.push(parseFloat(tracks[t].clips[c].start.ticks));
                editPoints.push(parseFloat(tracks[t].clips[c].end.ticks));
              }
            }
          }

          collectPoints(seq.videoTracks);
          collectPoints(seq.audioTracks);

          editPoints.sort(function(a, b) { return a - b; });
          var unique = [];
          for (var i = 0; i < editPoints.length; i++) {
            if (unique.length === 0 || editPoints[i] !== unique[unique.length - 1]) unique.push(editPoints[i]);
          }

          var found = null;
          if ("${direction}" === "next") {
            for (var i = 0; i < unique.length; i++) {
              if (unique[i] > posTicks + 1) { found = unique[i]; break; }
            }
          } else {
            for (var i = unique.length - 1; i >= 0; i--) {
              if (unique[i] < posTicks - 1) { found = unique[i]; break; }
            }
          }

          if (found === null) return __error("No " + "${direction}" + " edit point found");

          seq.setPlayerPosition("" + found);
          var observed = parseFloat(seq.getPlayerPosition().ticks);
          if (!(Math.abs(observed - found) <= TICKS_PER_SECOND * 0.001)) {
            return __error("Premiere left the playhead at " + __ticksToSeconds("" + observed) + "s instead of the edit at " + __ticksToSeconds("" + found) + "s.");
          }

          return __result({ movedTo: __ticksToSeconds("" + observed), direction: "${direction}", verified: true });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_project_scratch_disk: {
      description:
        "Set the project's scratch disks for captured video, captured audio, video previews and audio previews in one call. Each path must be an existing folder or \"SameAsProject\"; any rejected path fails the call.",
      parameters: {
        type: "object" as const,
        properties: {
          captured_video: {
            type: "string",
            description: "Path for captured video",
          },
          captured_audio: {
            type: "string",
            description: "Path for captured audio",
          },
          video_previews: {
            type: "string",
            description: "Path for video previews",
          },
          audio_previews: {
            type: "string",
            description: "Path for audio previews",
          },
          save_and_verify: {
            type: "boolean",
            description:
              "Save the project afterwards and confirm the saved scratch-disk settings (default: false). Premiere has no scratch-disk getter, so without this the result is unverified.",
          },
        },
      },
      handler: async (args: {
        captured_video?: string;
        captured_audio?: string;
        video_previews?: string;
        audio_previews?: string;
        save_and_verify?: boolean;
      }) => {
        const writes = ([
          ["capturedVideo", args.captured_video],
          ["capturedAudio", args.captured_audio],
          ["videoPreviews", args.video_previews],
          ["audioPreviews", args.audio_previews],
        ] as Array<[string, string | undefined]>)
          .filter(([, path]) => path !== undefined)
          .map(([key, path]) => ({ key, path: path as string }));
        return applyScratchDisks(bridgeOptions, writes, args.save_and_verify === true);
      },
    },

    get_project_scratch_disks: {
      description:
        "Get the project's scratch disk locations (captured media, previews, auto-save, Motion Graphics template media, and more). Premiere's scripting API has no scratch-disk getter, so the settings are read from the saved .prproj file; unsaved changes are not reflected. 'SameAsProject' resolves to the project's folder.",
      parameters: {},
      handler: async () => {
        // project.getScratchDiskPath does not exist (verified on Premiere 25.2;
        // only app.setScratchDiskPath is scriptable), so ask Premiere only for
        // the project path and read the saved settings from the file.
        const script = buildToolScript(`
          var project = app.project;
          if (!project || !project.path) return __refuse("No saved project is open");
          return __result({ projectPath: String(project.path) });
        `);
        const result = await sendCommand(script, bridgeOptions);
        if (!result.success) return result;
        const projectPath = String((result.data as { projectPath?: unknown } | undefined)?.projectPath ?? "");
        try {
          return {
            success: true,
            data: { source: "saved_project_file", projectPath, disks: await readScratchDisks(projectPath) },
          };
        } catch (error) {
          return {
            success: false,
            error: `Could not read scratch disk settings from the saved project: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      },
    },

    nest_clips: {
      description:
        "Unavailable on the legacy CEP backend: Premiere's documented createSubsequence API only creates a separate sequence and cannot safely replace the selected timeline clips with a nested-sequence reference.",
      parameters: {
        type: "object" as const,
        properties: {
          name: {
            type: "string",
            description: "Name for the nested sequence",
          },
        },
        required: ["name"],
      },
      handler: async (_args: { name: string }) => ({
        success: false,
        error:
          "nest_clips is unavailable on the legacy CEP backend because Premiere's documented createSubsequence API only creates a separate sequence and does not replace the original clips. No sequence was created and no timeline clips were changed; use Premiere's Nest command instead.",
      }),
    },

    get_sequence_count: {
      description: "Get the total number of sequences in the project.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var project = app.project;
          if (!project) return __refuse("No project open");
          return __result({ count: project.sequences.numSequences });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    get_total_clip_count: {
      description:
        "Get the total number of clips across all tracks in the active sequence.",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var video = 0, audio = 0;
          for (var t = 0; t < seq.videoTracks.numTracks; t++) video += seq.videoTracks[t].clips.numItems;
          for (var t = 0; t < seq.audioTracks.numTracks; t++) audio += seq.audioTracks[t].clips.numItems;

          return __result({ videoClips: video, audioClips: audio, total: video + audio });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    match_frame: {
      description:
        "Get source media info for the frame at the current playhead on a specific track. Useful for match frame operations.",
      parameters: {
        type: "object" as const,
        properties: {
          track_type: {
            type: "string",
            enum: ["video", "audio"],
            description: "Track type (default: video)",
          },
          track_index: {
            type: "number",
            description: "Track index (default: 0)",
          },
        },
      },
      handler: async (args: { track_type?: string; track_index?: number }) => {
        const trackType = args.track_type || "video";
        const trackIndex = args.track_index ?? 0;
        const script = buildToolScript(`
          var seq = app.project.activeSequence;
          if (!seq) return __refuse("No active sequence");

          var tracks = ${trackType === "video" ? "seq.videoTracks" : "seq.audioTracks"};
          if (${trackIndex} >= tracks.numTracks) return __refuse("Track index out of range");

          var posTicks = parseFloat(seq.getPlayerPosition().ticks);
          var track = tracks[${trackIndex}];
          var found = null;

          for (var c = 0; c < track.clips.numItems; c++) {
            var clip = track.clips[c];
            if (parseFloat(clip.start.ticks) <= posTicks && parseFloat(clip.end.ticks) > posTicks) {
              found = clip;
              break;
            }
          }

          if (!found) return __error("No clip at playhead on ${trackType} track ${trackIndex}");

          var offsetTicks = posTicks - parseFloat(found.start.ticks) + parseFloat(found.inPoint.ticks);

          var result = {
            clipName: found.name,
            clipNodeId: found.nodeId,
            timelineSeconds: __ticksToSeconds("" + posTicks),
            sourceSeconds: __ticksToSeconds("" + offsetTicks)
          };

          try {
            var src = found.projectItem;
            if (src) {
              result.sourceNodeId = src.nodeId;
              result.sourceName = src.name;
              try { result.sourceMediaPath = src.getMediaPath(); } catch(e) {}
            }
          } catch(e) {}

          return __result(result);
        `);
        return sendCommand(script, bridgeOptions);
      },
    },
  };
}
