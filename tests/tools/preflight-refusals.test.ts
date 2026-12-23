import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  withBridgeWorkflow: (_options: unknown, work: () => Promise<unknown>) => work(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { getAdvancedTools } from "../../src/tools/advanced.js";
import { getCompetitorGapTools } from "../../src/tools/competitor-gaps.js";
import { getMarkerTools } from "../../src/tools/markers.js";
import { getMediaTools } from "../../src/tools/media.js";
import { getProjectTools } from "../../src/tools/project.js";
import { getSequenceTools } from "../../src/tools/sequence.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { getTrackTools } from "../../src/tools/tracks.js";
import { getUtilityTools } from "../../src/tools/utility.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

const mockedSendCommand = vi.mocked(sendCommand);
const options = { tempDir: "/tmp/preflight-refusals", timeoutMs: 1000 };
type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
type Tools = Record<string, { handler: (args: never) => Promise<unknown> }>;
const tools = {
  ...getAdvancedTools(options), ...getCompetitorGapTools(options), ...getMarkerTools(options), ...getMediaTools(options),
  ...getProjectTools(options), ...getSequenceTools(options), ...getTrackTargetingTools(options), ...getTrackTools(options),
  ...getUtilityTools(options),
} as unknown as Tools;

const TPS = 254016000000;
const time = (seconds: number) => ({ ticks: String(seconds * TPS), seconds });
const list = (items: unknown[], count = "numItems") => Object.assign({ [count]: items.length }, items);

/** One clip per track and an unchanged undo index: every write method throws. */
function host() {
  const write = () => { throw new Error("a refusal must not write"); };
  const clip = (nodeId: string) => ({
    nodeId, name: nodeId, start: time(0), end: time(4), inPoint: time(0), outPoint: time(4),
    isSelected: () => false, components: list([]), remove: write, move: write, projectItem: null,
  });
  const track = (nodeId: string) => ({
    name: nodeId, clips: list([clip(nodeId)]), transitions: list([]),
    isLocked: () => { throw new Error("unreadable"); }, isMuted: () => { throw new Error("unreadable"); }, setLocked: write, setMute: write,
  });
  const markers = { numMarkers: 0, getFirstMarker: () => null, getNextMarker: () => null, createMarker: write, deleteMarker: write };
  const sequence = {
    sequenceID: "seq-1", name: "Main", timebase: String(TPS / 25), end: String(4 * TPS), markers,
    videoTracks: list([track("v1")], "numTracks"), audioTracks: list([track("a1")], "numTracks"),
    getSelection: () => [], getPlayerPosition: () => time(0), getInPoint: () => "0", getOutPoint: () => "4",
    setPlayerPosition: write, linkSelection: write, unlinkSelection: write, insertClip: write, close: write,
    getSettings: () => ({ videoFrameRate: { ticks: String(TPS / 25) } }), setSettings: write, setZeroPoint: write, autoReframeSequence: write,
  };
  const root = { name: "Root", nodeId: "root", type: 3, children: list([]), createBin: write };
  const project = {
    name: "P", path: "/p/P.prproj", documentID: "doc", activeSequence: sequence, rootItem: root,
    sequences: list([sequence], "numSequences"), closeDocument: write,
  };
  return {
    app: { project, projects: list([project], "numProjects"), enableQE() {}, openDocument: write },
    qe: { project: { undoStackIndex: () => 7, getActiveSequence: () => ({ getVideoTrackAt: () => null, getAudioTrackAt: () => null }) } },
    File: function (this: { exists: boolean; fsName: string }, path: string) { this.exists = false; this.fsName = path; },
    Folder: function (this: { exists: boolean; fsName: string }, path: string) { this.exists = false; this.fsName = path; },
  };
}

const cases: Array<[string, Record<string, unknown>, RegExp]> = [
  ["link_selection", {}, /No clips are selected/],
  ["unlink_selection", {}, /No clips are selected/],
  ["move_clip_to_track", { node_id: "gone", target_track_index: 0 }, /Clip not found/],
  ["move_clip_to_track", { node_id: "v1", target_track_index: 9 }, /out of range/],
  ["close_sequence", { sequence_id: "gone" }, /Sequence not found/],
  ["set_zero_point", { sequence_id: "gone", start_seconds: 0 }, /Sequence not found/],
  ["create_sequence_from_clips", { name: "N", item_ids: ["gone"] }, /Item not found/],
  ["add_to_timeline_batch", { clips: [{ item_id: "gone", start_seconds: 0 }] }, /No placement was attempted/],
  ["set_clip_properties_batch", { items: [{ node_id: "gone", opacity: 50 }] }, /No batch mutation was attempted/],
  ["delete_marker", { time_seconds: 1 }, /No marker found/],
  ["create_bin", { name: "B", parent_bin: "gone" }, /Parent bin not found/],
  ["create_bin", { name: "B", parent_bin_id: "gone" }, /Parent bin not found/],
  ["open_project", { path: "/p/gone.prproj" }, /Project file not found/],
  ["close_project", { project_path: "/p/gone.prproj" }, /No open project/],
  ["set_sequence_settings", { sequence_id: "gone", width: 640, height: 360 }, /Sequence not found/],
  ["auto_reframe_sequence", { sequence_id: "gone", target_width: 1080, target_height: 1920 }, /Sequence not found/],
  ["set_clip_scale", { node_id: "v1", scale: 50 }, /no Motion component/],
  ["set_clip_position", { node_id: "a1", x: 10, y: 10 }, /no Motion Position property/],
  ["set_clip_anchor_point", { node_id: "a1", x: 10, y: 10 }, /no Motion Anchor Point property/],
  ["set_clip_rotation", { node_id: "v1", degrees: 5, rotation: 5 }, /Rotation|Motion/],
  ["set_clip_opacity", { node_id: "v1", opacity: 50 }, /Opacity/],
  ["remove_selected_clips", {}, /nothing was removed/],
  ["batch_rename_clips", { pattern: "x", track_type: "video", track_index: 0 }, /QE track not found/],
  ["lock_track", { track_index: 0, locked: true }, /nothing was changed/],
  ["toggle_track_visibility", { track_index: 0, visible: false }, /nothing was changed/],
  ["lift_selection", {}, /no clips were changed/i],
  ["move_playhead_to_edit", { direction: "previous" }, /No previous edit point/],
];

beforeEach(() => vi.clearAllMocks());

describe("refusals before any write do not set the recovery lock", () => {
  it.each(cases)("%s %j", async (name, args, message) => {
    mockedSendCommand.mockImplementation(async (script: string) => JSON.parse(String(
      runInNewContext(`Array.prototype.indexOf = undefined;\n${getHelpersSource()}\n${script}`, host()),
    )));
    const result = await runWithUndoTracking(true, () => tools[name].handler(args as never)) as Result;
    expect(mockedSendCommand).toHaveBeenCalledTimes(1);
    expect(result.error).toMatch(message);
    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", timelineChanged: false, refusedBeforeChange: true } });
    expect(mutationReceipt(false, result.data, { dispatched: true }, name).outcome).toBe("not_applied");
  });
});
