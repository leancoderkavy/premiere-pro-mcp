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
import { getSequenceTools } from "../../src/tools/sequence.js";

type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
const sequence = getSequenceTools({ tempDir: "/tmp/attach-property", timeoutMs: 5000 } as BridgeOptions);
beforeEach(() => { vi.clearAllMocks(); });

const PACKET = "<x:xmpmeta><rdf:RDF><rdf:Description/></rdf:RDF></x:xmpmeta>";

/** Live 26.5.2: attachCustomProperty returns without error and the sequence XMP packet stays byte-identical. */
function host(write: "ignored" | "other" | "persisted") {
  let packet = PACKET;
  const seq = {
    projectItem: { getXMPMetadata: () => packet },
    attachCustomProperty(_id: string, value: string) {
      if (write === "other") packet = PACKET.replace("<rdf:Description/>", "<rdf:Description x=\"1\"/>");
      if (write === "persisted") packet = PACKET.replace("<rdf:Description/>", `<rdf:Description k="${value}"/>`);
    },
  };
  vi.mocked(sendCommand).mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app: { project: { activeSequence: seq } } }))));
}
const run = () => runWithUndoTracking(true, () =>
  sequence.attach_custom_property.handler({ property_id: "spot-code", property_value: "ABC-123" })) as Promise<Result>;

describe("attach_custom_property receipts", () => {
  it("reports nothing applied when the XMP packet is unchanged (live 26.5.2)", async () => {
    host("ignored");
    const result = await run();
    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
    expect(result.error).toContain("unchanged");
  });

  it("keeps the outcome open when the packet changed without the value", async () => {
    host("other");
    const result = await run();
    expect(result.success).toBe(false);
    expect(result.data?.mutationOutcome).not.toBe("not_applied");
  });

  it("verifies a value it can read back", async () => {
    host("persisted");
    await expect(run()).resolves.toMatchObject({ success: true, data: { attached: true, verified: true } });
  });
});
