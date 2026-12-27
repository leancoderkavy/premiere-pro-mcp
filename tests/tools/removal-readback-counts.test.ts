import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";
import { runInNewContext } from "node:vm";
import { parse } from "acorn";
import { describe, expect, it, vi } from "vitest";
vi.mock("../../src/bridge/file-bridge.js", () => ({ sendCommand: vi.fn() }));
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getTimelineTools } from "../../src/tools/timeline.js";
import { mutationReceipt } from "../../src/workflows/mutation-receipt.js";

describe("removal absence requires readable collections", () => {
  it.each([undefined, NaN, -1, 0.5, "0"])("does not verify an unreadable remaining clip count %s", async count => {
    const clips: any = { numItems: 1 };
    const clip = { nodeId: 'target"\\id', name: "Target", remove() { delete clips[0]; clips.numItems = count; } };
    clips[0] = clip;
    const seq = { videoTracks: { numTracks: 1, 0: { clips, isLocked: () => false } }, audioTracks: { numTracks: 0 } };
    vi.mocked(sendCommand).mockImplementation(async script => {
      const source = getHelpersSource() + "\n" + script;
      parse(source, { ecmaVersion: 3, allowReserved: "never" });
      return JSON.parse(String(runInNewContext(source, { app: { project: { activeSequence: seq } } })));
    });
    const result = await getTimelineTools({}).remove_from_timeline.handler({ node_id: clip.nodeId, include_linked: false });
    expect(result.success).toBe(false);
    expect(mutationReceipt(result.success, result.data, { dispatched: true }, "remove_from_timeline").outcome).not.toBe("verified");
  });
});

describe.each(["selected", "single"])("%s removal leaves other clips alone", route => {
  it.each(["lost", "shifted", "renumbered", "unchanged"])("checks the remaining layout when %s", async mode => {
    const other = { nodeId: "keep", start: { ticks: "10" }, end: { ticks: "20" }, isSelected: () => false };
    const clips: Record<string, unknown> = { numItems: 2, 1: other };
    const clip = { nodeId: "target", name: "Target", isSelected: () => true, remove() {
      clips.numItems = mode === "lost" ? 0 : 1;
      clips[0] = other;
      if (mode === "shifted") other.start.ticks = "15";
      if (mode === "renumbered") { clips.numItems = 2; clips[0] = { ...clip, nodeId: "fresh" }; }
    } };
    clips[0] = clip;
    const seq = { videoTracks: { numTracks: 1, 0: { clips, isLocked: () => false } }, audioTracks: { numTracks: 0 } };
    vi.mocked(sendCommand).mockImplementationOnce(async script => {
      const source = getHelpersSource() + "\n" + script;
      parse(source, { ecmaVersion: 3, allowReserved: "never" });
      return JSON.parse(String(runInNewContext(source, { app: { project: { activeSequence: seq } } })));
    });
    const result = route === "selected"
      ? await getTrackTargetingTools({}).remove_selected_clips.handler({})
      : await getTimelineTools({}).remove_from_timeline.handler({ node_id: clip.nodeId, include_linked: false });
    expect(result).toMatchObject(mode === "unchanged" ? { success: true, data: { verified: true } }
      : { success: false, data: { verified: false, outcome: "committed_unverified" } });
  });
});
