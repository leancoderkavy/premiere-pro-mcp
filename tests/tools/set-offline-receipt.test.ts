import { runInNewContext } from "node:vm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn(),
  sendRawCommand: vi.fn(),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getMediaTools } from "../../src/tools/media.js";

type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
const media = getMediaTools({ tempDir: "/tmp/set-offline", timeoutMs: 5000 } as BridgeOptions);
beforeEach(() => { vi.clearAllMocks(); });

/** Live 26.5.2: refreshMedia() leaves an item taken offline with setOffline() offline. */
function host(options: { offline: boolean; ignores?: boolean; firstReadThrows?: boolean; unreadable?: boolean }) {
  const state = { offline: options.offline, reads: 0 };
  const item = {
    nodeId: "item-1", name: "a.mp4", type: 1,
    isOffline() { if (state.reads++ === 0 && options.firstReadThrows) throw new Error("unreadable"); return options.unreadable ? undefined : state.offline; },
    setOffline() { if (!options.ignores) state.offline = true; },
    refreshMedia() { if (!options.ignores) state.offline = false; },
  };
  const app = { project: { rootItem: { nodeId: "root", children: { numItems: 1, 0: item } } } };
  vi.mocked(sendCommand).mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app }))));
}
const run = (offline: boolean) => runWithUndoTracking(true, () => media.set_offline.handler({ item_id: "item-1", offline })) as Promise<Result>;

describe("set_offline receipts", () => {
  it("does not verify online status from missing readback", async () => {
    host({ offline: true, ignores: true, unreadable: true });
    const result = await run(false);
    expect(result.success).toBe(false);
    expect(result.data?.mutationOutcome).not.toBe("not_applied");
  });

  it.each([true, false])("verifies a change it can read back (offline: %s)", async (offline) => {
    host({ offline: !offline });
    await expect(run(offline)).resolves.toMatchObject({ success: true, data: { offline, verified: true } });
  });

  it.each([
    [false, /still offline.*relink_offline_media_uxp/],
    [true, /did not take the project item offline/],
  ])("reports an unchanged state as not applied (offline: %s)", async (offline, message) => {
    host({ offline: !offline, ignores: true });
    const result = await run(offline);
    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(result.error).toMatch(message);
  });

  it("keeps the outcome unknown when the earlier state was unreadable", async () => {
    host({ offline: true, ignores: true, firstReadThrows: true });
    const result = await run(false);
    expect(result.success).toBe(false);
    // No outcome: a plain mutating error counts as unknown.
    expect(result.data?.mutationOutcome).toBeUndefined();
  });
});
