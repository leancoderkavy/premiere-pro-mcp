import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/bridge/file-bridge.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/bridge/file-bridge.js")>();
  return { ...original, sendCommand: vi.fn() };
});

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { secondsToTicks } from "../../src/ai/exact-time.js";
import { snapshotRevision, type TimelineSnapshot } from "../../src/ai/timeline-contract.js";
import { getExtendedEditPlanTools } from "../../src/tools/extended-edit-plans.js";
import { getSpotWorkflowTools, spotWorkflowConfirmationToken } from "../../src/tools/spot-workflows.js";

// A stale plan is refused before any write. Under a mutating command a plain
// __error reports an unknown outcome and locks later edits, so these refusals
// must report not_applied.
type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
const runScript = (script: string, app: unknown): Result => {
  const out = runInNewContext(`${getHelpersSource()}\n${script}`, { app, Time: function () {}, File: function (this: { fsName: string }, value: string) { this.fsName = value; }, $: { os: "Mac OS" } });
  if (typeof out !== "string") throw new Error("script returned " + String(out) + " :: " + script.slice(-400));
  return JSON.parse(out);
};

describe("stale plan refusals before any write", () => {
  beforeEach(() => { vi.mocked(sendCommand).mockReset(); });

  it("apply_spot_workflow_plan reports not_applied when the target tracks are no longer empty", async () => {
    const clips = (count: number) => ({ numItems: count });
    const sequence = { sequenceID: "sequence-1", name: "Spot", videoTracks: { numTracks: 1, 0: { clips: clips(1) } }, audioTracks: { numTracks: 1, 0: { clips: clips(0) } } };
    const app = { project: { activeSequence: sequence, sequences: { numSequences: 1, 0: sequence }, rootItem: { children: { numItems: 0 } } } };
    vi.mocked(sendCommand).mockImplementation(async (script) => runScript(String(script), app) as never);
    const tools = getSpotWorkflowTools({}, { capabilities: { capabilities: new Set(["inspect", "edit"]), source: "explicit" }, auditSink: vi.fn() });
    const preview = await tools.preview_motion_graphics_demo.handler({ sequence_id: "sequence-1", asset_item_ids: ["item-a", "item-b"] });
    const plan = (preview as { data: { plan: never } }).data.plan;
    const result = await runWithUndoTracking(true, () => tools.apply_spot_workflow_plan.handler({ plan, confirmation_token: spotWorkflowConfirmationToken(plan) }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("must be empty"), data: { mutationOutcome: "not_applied", timelineChanged: false } });
  });

  it("apply_extended_edit_plan reports not_applied when the active sequence changed after preview", async () => {
    const sec = secondsToTicks;
    const snapshot: TimelineSnapshot = { schema_version: 1, backend: "cep", project_id: "p", sequence_id: "s", session_id: "session", revision: "", frame_rate: { numerator: 24, denominator: 1 }, display_start_ticks: "0", tracks: [{ id: "video:0", type: "video", index: 0, locked: false, sync_locked: true, targeted: true, muted: false }, { id: "audio:0", type: "audio", index: 0, locked: false, sync_locked: true, targeted: false, muted: false }], clips: [{ id: "clip", source_id: "source", track_id: "video:0", start_ticks: "0", end_ticks: sec(2), in_ticks: sec(1), out_ticks: sec(3), source_duration_ticks: sec(60), speed: { numerator: 1, denominator: 1 }, reversed: false, enabled: true, linked_ids: [], identity: "host", effects: [], nested: false }], completeness: { clips: true, links: true, locks: true, effects: true, transitions: true, markers: true }, transitions: [], markers: [], pagination: { offset: 0, total: 1, next_offset: null } } as TimelineSnapshot;
    snapshot.revision = snapshotRevision(snapshot);
    // Preview and apply send the same read-only preflight; the preview's is
    // answered as validated, and the apply's runs against the changed host.
    const send = vi.fn(async (script: string) => send.mock.calls.length === 1 ? { success: true, data: { targetsValidated: true } } : runScript(script, app));
    const handler = vi.fn();
    const tools = getExtendedEditPlanTools({}, { send: send as never, getToolCatalog: () => ({ enable_disable_clip: { handler } }) as never });
    const plan = { project_path: "/project.prproj", snapshot, steps: [{ tool: "enable_disable_clip", clip_id: "clip", args: { node_id: "clip", enabled: false } }] };
    const preview = await tools.preview_extended_edit_plan.handler({ plan });
    expect(preview.success).toBe(true);
    const app = { project: { documentID: "p", path: "/project.prproj", activeSequence: { sequenceID: "other" } } };
    const result = await runWithUndoTracking(true, () => tools.apply_extended_edit_plan.handler({ confirmation_token: (preview.data as { confirmation_token: string }).confirmation_token }));
    expect(result).toMatchObject({ success: false, error: expect.stringContaining("preview again"), data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(handler).not.toHaveBeenCalled();
  });
});
