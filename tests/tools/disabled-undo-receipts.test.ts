import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  sendRawCommand: vi.fn().mockResolvedValue({ success: true, data: {} }),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getTrackTargetingTools } from "../../src/tools/track-targeting.js";

const mockedSendCommand = vi.mocked(sendCommand);
const bridgeOptions: BridgeOptions = { tempDir: "/tmp/disabled-receipts", timeoutMs: 5000 };
const targeting = getTrackTargetingTools(bridgeOptions);

beforeEach(() => vi.clearAllMocks());

type FakeClip = { nodeId: string; disabled: boolean; isSelected: () => boolean };

/**
 * Live 26.5.2 (finding 84): setting clip.disabled records no undo step, so the
 * undo index stays put and each changed clip gets a thenCall reversal.
 */
function sequenceWith(video: FakeClip, audio: FakeClip) {
  const track = (clip: FakeClip) => ({ clips: Object.assign([clip], { numItems: 1 }) });
  const seq = {
    sequenceID: "seq-1",
    videoTracks: Object.assign([track(video)], { numTracks: 1 }),
    audioTracks: Object.assign([track(audio)], { numTracks: 1 }),
  };
  mockedSendCommand.mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, {
      $: { global: {} },
      app: { enableQE: () => {}, project: { activeSequence: seq, sequences: Object.assign([seq], { numSequences: 1 }) } },
      qe: { project: { undoStackIndex: () => 40 } },
    }))));
}

const clip = (nodeId: string, disabled: boolean): FakeClip => ({ nodeId, disabled, isSelected: () => true });

describe("batch_enable_disable reversals (finding 90)", () => {
  it("reports that a muted audio clip was originally playing", async () => {
    sequenceWith(clip("v1", false), clip("a1", false));
    const result = await targeting.batch_enable_disable.handler({ enabled: false, target: "all" });
    expect(result).toMatchObject({ success: true, data: { affected: 2, verified: true } });
    const leaves = (result as { data: { undoLeaves: Array<Record<string, unknown>> } }).data.undoLeaves;
    expect(leaves).toEqual([
      { thenCall: { tool: "enable_disable_clip", arguments: { node_id: "v1", enabled: true } } },
      { thenCall: { tool: "enable_disable_clip", arguments: { node_id: "a1", enabled: true } }, originalAudioMuted: false },
    ]);
  });

  it("reports that a re-enabled audio clip was originally muted", async () => {
    sequenceWith(clip("v1", true), clip("a1", true));
    const result = await targeting.batch_enable_disable.handler({ enabled: true, target: "all" });
    const leaves = (result as { data: { undoLeaves: Array<Record<string, unknown>> } }).data.undoLeaves;
    expect(leaves[1]).toEqual({ thenCall: { tool: "enable_disable_clip", arguments: { node_id: "a1", enabled: false } }, originalAudioMuted: true });
  });
});
