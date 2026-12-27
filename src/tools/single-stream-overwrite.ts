import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";

export interface SingleStreamOverwriteArgs {
  itemId: string;
  startSeconds: number;
  /** The stream to keep on the timeline. */
  stream: "video" | "audio";
  /** Track for that stream, or "auto_empty" for the lowest free one. */
  trackIndex: number | "auto_empty";
}

/**
 * Overwrite only the picture or only the sound of an item.
 *
 * Premiere has no call for this: both Sequence.overwriteClip and
 * Track.overwriteClip also place the item's other stream, over whatever is
 * there. This script sends the other stream to a track that is unlocked and
 * empty for the whole range, so nothing is overwritten, removes it again, and
 * compares every clip on the other tracks with its state before the call.
 */
export function singleStreamOverwriteScript(args: SingleStreamOverwriteArgs): string {
  const keepVideo = args.stream === "video";
  const itemId = escapeForExtendScript(args.itemId);
  const keep = keepVideo ? "video" : "audio";
  const drop = keepVideo ? "audio" : "video";
  return buildToolScript(`
    var seq = app.project.activeSequence;
    if (!seq) return __refuse("No active sequence");
    var item = __findProjectItem("${itemId}");
    if (!item) return __refuse("Project item not found: ${itemId}");
    var wantedItemId = String(item.nodeId);
    var frameTicks = __sequenceFrameTicks(seq);
    if (!isFinite(frameTicks)) return __refuse("The active sequence frame grid could not be read; nothing was changed.");
    var keepTracks = ${keepVideo ? "seq.videoTracks" : "seq.audioTracks"};
    var dropTracks = ${keepVideo ? "seq.audioTracks" : "seq.videoTracks"};

    function markTicks(mediaType, isOut) {
      try { return parseFloat((isOut ? item.getOutPoint(mediaType) : item.getInPoint(mediaType)).ticks); } catch (markError) { return NaN; }
    }
    var keepIn = markTicks(${keepVideo ? 1 : 2}, false), keepOut = markTicks(${keepVideo ? 1 : 2}, true);
    var dropIn = markTicks(${keepVideo ? 2 : 1}, false), dropOut = markTicks(${keepVideo ? 2 : 1}, true);
    if (!isFinite(keepIn) || !isFinite(keepOut) || !isFinite(dropIn) || !isFinite(dropOut)) {
      return __refuse("Premiere did not report the picture and sound ranges of " + item.name + ", so its ${keep} cannot be placed alone safely. Nothing was changed.");
    }
    if (!(keepOut > keepIn)) return __refuse("Project item " + item.name + " has no ${keep}. Nothing was changed.");
    var hasDrop = dropOut > dropIn;
    if (hasDrop && Math.abs(keepIn - dropIn) >= frameTicks) {
      return __refuse("The picture and sound of " + item.name + " have different In points, so Premiere would not start its ${keep} at the requested time. Give both the same In point with set_item_in_out and retry. Nothing was changed.");
    }

    // An item can put its sound on several tracks (one per mono channel).
    function audioClipCount() {
      var mapping = null;
      try { mapping = item.getAudioChannelMapping; } catch (mappingError) {}
      if (typeof mapping === "function") { try { mapping = item.getAudioChannelMapping(); } catch (mappingCallError) { mapping = null; } }
      var count = NaN;
      try { count = Number(mapping.audioClipsNumber); } catch (countError) {}
      return isFinite(count) && count >= 1 && count === Math.floor(count) ? count : NaN;
    }
    var audioCount = ${keepVideo ? "hasDrop ? audioClipCount() : 1" : "audioClipCount()"};
    if (!isFinite(audioCount)) return __refuse("Premiere did not report how many audio tracks " + item.name + " uses, so its ${keep} cannot be placed alone safely. Nothing was changed.");
    var keepCount = ${keepVideo ? "1" : "audioCount"};
    var dropCount = ${keepVideo ? "audioCount" : "1"};

    var startDigits = __secondsToTickDigits(${args.startSeconds});
    var startTicks = parseFloat(startDigits);
    if (!isFinite(startTicks)) return __refuse("start_seconds is not a valid tick value. Nothing was changed.");
    // Whole frames around the range: Premiere snaps the start to the frame grid.
    var spanTicks = Math.max(keepOut, hasDrop ? dropOut : keepOut) - Math.min(keepIn, hasDrop ? dropIn : keepIn);
    var rangeStart = Math.floor(startTicks / frameTicks + 0.001) * frameTicks;
    var rangeEnd = Math.ceil((startTicks + spanTicks) / frameTicks - 0.001) * frameTicks;

    function validCount(count) {
      return typeof count === "number" && isFinite(count) && count >= 0 && count === Math.floor(count);
    }
    function isFree(track) {
      if (!track || __isTrackLocked(track)) return false;
      if (!track.clips || !validCount(track.clips.numItems)) return false;
      for (var c = 0; c < track.clips.numItems; c++) {
        var from = NaN, to = NaN;
        try { from = parseFloat(track.clips[c].start.ticks); to = parseFloat(track.clips[c].end.ticks); } catch (spanError) {}
        // A clip whose span cannot be read may be in the range.
        if (!isFinite(from) || !isFinite(to) || to <= from) return false;
        if (from < rangeEnd - 1 && to > rangeStart + 1) return false;
      }
      // A transition can reach past its clip's edge into the range; placing a
      // clip there would cut or remove it.
      try {
        var transitionCount = track.transitions.numItems;
        if (!validCount(transitionCount)) return false;
        for (var x = 0; x < transitionCount; x++) {
          var transitionFrom = parseFloat(track.transitions[x].start.ticks), transitionTo = parseFloat(track.transitions[x].end.ticks);
          if (!isFinite(transitionFrom) || !isFinite(transitionTo) || transitionTo <= transitionFrom) return false;
          if (transitionFrom < rangeEnd - 1 && transitionTo > rangeStart + 1) return false;
        }
      } catch (transitionError) { return false; }
      return true;
    }
    function freeRun(tracks, count) {
      for (var first = 0; first + count <= tracks.numTracks; first++) {
        var free = true;
        for (var offset = 0; offset < count && free; offset++) free = isFree(tracks[first + offset]);
        if (free) return first;
      }
      return -1;
    }

    var keepIndex = ${args.trackIndex === "auto_empty" ? "freeRun(keepTracks, keepCount)" : args.trackIndex};
    if (keepIndex < 0) {
      return __refuse("No ${keep} track is unlocked and empty from ${args.startSeconds}s for the item's duration. Nothing was changed. Add one with add_tracks and retry.", { code: "NO_EMPTY_${keep.toUpperCase()}_TRACK" });
    }
    if (keepIndex + keepCount > keepTracks.numTracks) {
      return __refuse("The item needs " + keepCount + " ${keep} track(s) from index " + keepIndex + ", but the sequence has " + keepTracks.numTracks + ". Nothing was changed.");
    }
    for (var lockIndex = keepIndex; lockIndex < keepIndex + keepCount; lockIndex++) {
      if (__isTrackLocked(keepTracks[lockIndex])) return __refuse("${keepVideo ? "Video" : "Audio"} track " + lockIndex + " is locked. Nothing was changed.");
    }
    var dropIndex = hasDrop ? freeRun(dropTracks, dropCount) : -1;
    if (hasDrop && dropIndex < 0) {
      return __refuse("Premiere places the item's ${drop} too, and it needs " + dropCount + " unlocked ${drop} track(s) that are empty from ${args.startSeconds}s for the item's duration, so that nothing is overwritten before it is removed. There is none. Nothing was changed. Add one with add_tracks and retry.", { code: "NO_EMPTY_${drop.toUpperCase()}_TRACK" });
    }

    // Everything outside the receiving track(s), to prove it did not change.
    function describeTracks(tracks, skipFrom, skipCount) {
      var lines = [];
      for (var t = 0; t < tracks.numTracks; t++) {
        if (t >= skipFrom && t < skipFrom + skipCount) continue;
        var track = tracks[t];
        for (var c = 0; c < track.clips.numItems; c++) {
          var clip = track.clips[c];
          lines.push(t + ":" + clip.nodeId + ":" + clip.start.ticks + ":" + clip.end.ticks + ":" + clip.inPoint.ticks + ":" + clip.outPoint.ticks);
        }
        var transitions = track.transitions;
        for (var x = 0; transitions && x < transitions.numItems; x++) lines.push(t + ":transition:" + transitions[x].start.ticks + ":" + transitions[x].end.ticks);
      }
      return lines.join("|");
    }
    function idsOn(tracks) {
      var ids = {};
      for (var t = 0; t < tracks.numTracks; t++) for (var c = 0; c < tracks[t].clips.numItems; c++) ids[String(tracks[t].clips[c].nodeId)] = true;
      return ids;
    }
    function newItemClips(tracks, before) {
      var found = [];
      for (var t = 0; t < tracks.numTracks; t++) {
        for (var c = 0; c < tracks[t].clips.numItems; c++) {
          var clip = tracks[t].clips[c], source = "";
          if (before[String(clip.nodeId)]) continue;
          try { source = clip.projectItem ? String(clip.projectItem.nodeId) : ""; } catch (sourceError) {}
          if (source === wantedItemId) found.push({ clip: clip, trackIndex: t, nodeId: String(clip.nodeId) });
        }
      }
      return found;
    }
    var otherKeepBefore, otherDropBefore, keepIds, dropIds;
    try {
      otherKeepBefore = describeTracks(keepTracks, keepIndex, keepCount);
      otherDropBefore = describeTracks(dropTracks, 0, 0);
      keepIds = idsOn(keepTracks);
      dropIds = idsOn(dropTracks);
    } catch (snapshotError) {
      return __refuse("The clips on the other tracks could not be read, so an unwanted change could not be ruled out. Nothing was changed.");
    }

    var placed = __overwriteItemOnRequestedTracks(seq, item, startDigits, ${keepVideo ? "keepIndex, dropIndex, true, hasDrop" : "dropIndex, keepIndex, hasDrop, true"});
    if (!placed.ok && !placed.attempted) return __refuse(placed.error);

    function matchesPlacement(clip, inside, outside) {
      var start = parseFloat(clip.start.ticks), end = parseFloat(clip.end.ticks);
      var sourceIn = parseFloat(clip.inPoint.ticks), sourceOut = parseFloat(clip.outPoint.ticks);
      return isFinite(start) && isFinite(end) && end > start && isFinite(sourceIn) && isFinite(sourceOut) && sourceOut > sourceIn &&
        Math.abs(start - startTicks) <= frameTicks / 2 && Math.abs(end - start - (outside - inside)) <= frameTicks &&
        Math.abs(sourceIn - inside) <= frameTicks && Math.abs(sourceOut - outside) <= frameTicks;
    }
    var leftovers = [], removeError = null, readError = null, otherTracksUnchanged = false, kept = [];
    try {
      var unwanted = newItemClips(dropTracks, dropIds);
      var parkingMatches = hasDrop && unwanted.length === dropCount;
      for (var d = 0; parkingMatches && d < unwanted.length; d++) {
        parkingMatches = unwanted[d].trackIndex === dropIndex + d && matchesPlacement(unwanted[d].clip, dropIn, dropOut);
      }
      for (var u = unwanted.length - 1; parkingMatches && u >= 0; u--) {
        try { unwanted[u].clip.remove(false, false); } catch (dropError) { removeError = dropError.toString(); }
      }
      var remaining = newItemClips(dropTracks, dropIds);
      for (var r = 0; r < remaining.length; r++) leftovers.push({ nodeId: remaining[r].nodeId, trackType: "${drop}", trackIndex: remaining[r].trackIndex });
      otherTracksUnchanged = describeTracks(keepTracks, keepIndex, keepCount) === otherKeepBefore && describeTracks(dropTracks, 0, 0) === otherDropBefore;
      var added = newItemClips(keepTracks, keepIds);
      for (var k = 0; k < added.length; k++) {
        var clip = added[k].clip;
        if (added[k].trackIndex < keepIndex || added[k].trackIndex >= keepIndex + keepCount) continue;
        if (added[k].trackIndex !== keepIndex + k || !matchesPlacement(clip, keepIn, keepOut)) continue;
        kept.push({ nodeId: added[k].nodeId, trackType: "${keep}", trackIndex: added[k].trackIndex, startSeconds: __ticksToSeconds(clip.start.ticks), endSeconds: __ticksToSeconds(clip.end.ticks), inSeconds: __ticksToSeconds(clip.inPoint.ticks), outSeconds: __ticksToSeconds(clip.outPoint.ticks) });
      }
    } catch (readbackError) { readError = readbackError.toString(); }

    var problem = null;
    if (!placed.ok) problem = placed.error;
    else if (readError) problem = "The timeline could not be read back: " + readError;
    else if (leftovers.length) problem = "The item's ${drop} could not be removed" + (removeError ? " (" + removeError + ")" : "") + ". Check leftoverClips before removing anything.";
    else if (added.length !== keepCount || kept.length !== keepCount) problem = "Expected " + keepCount + " new ${keep} clip(s) at ${args.startSeconds}s but found " + kept.length + ".";
    else if (!otherTracksUnchanged) problem = "Clips on other tracks changed.";
    if (problem) {
      return __error("overwrite_clip could not verify a ${keep}-only placement. " + problem + " Inspect the timeline before retrying.",
        { outcome: "committed_unverified", verified: false, timelineChanged: null, streams: "${keep}", placedClips: kept, leftoverClips: leftovers, otherTracksUnchanged: otherTracksUnchanged });
    }
    var receipt = {
      overwritten: true, verified: true, item: item.name, streams: "${keep}",
      trackIndex: ${keepVideo ? "keepIndex" : "null"}, audioTrackIndex: ${keepVideo ? "null" : "keepIndex"},
      audioTrackAutoSelected: ${!keepVideo && args.trackIndex === "auto_empty"},
      startSeconds: ${args.startSeconds}, placedOnVideoTrack: ${keepVideo}, placedOnAudioTrack: ${!keepVideo},
      placedClips: kept, otherTracksUnchanged: true
    };
    // Same check as a placement of both streams: Premiere moves a source In that
    // falls between sequence frames to a frame without saying so.
    var storedRange = null;
    try { storedRange = item.getProjectMetadata ? __subclipStoredRange(String(item.getProjectMetadata())) : null; } catch (storedRangeError) {}
    for (var s = 0; storedRange && s < kept.length; s++) {
      var shift = kept[s].inSeconds - storedRange.inSeconds;
      if (!(Math.abs(shift) > 0.001)) continue;
      receipt.sourceInShift = { stream: "${keep}", storedInSeconds: storedRange.inSeconds, placedInSeconds: kept[s].inSeconds, shiftSeconds: shift };
      receipt.note = "Premiere placed the ${keep} with its source In " + Math.round(Math.abs(shift) * 1000) + " ms " + (shift < 0 ? "earlier" : "later") + " than the item's stored In, because timeline clips start on sequence frames. It may be out of sync with the item's ${drop} by that much. slip_edit snaps to whole sequence frames, so it cannot correct a shift smaller than one frame.";
      break;
    }
    return __result(receipt);
  `);
}
