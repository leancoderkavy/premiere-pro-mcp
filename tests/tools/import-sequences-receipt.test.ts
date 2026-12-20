import { beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import type { BridgeOptions } from "../../src/bridge/file-bridge.js";

vi.mock("../../src/bridge/file-bridge.js", () => ({
  sendCommand: vi.fn(),
  sendRawCommand: vi.fn(),
  getTempDir: vi.fn().mockReturnValue("/tmp/test"),
  cleanupTempDir: vi.fn(),
}));

import { sendCommand } from "../../src/bridge/file-bridge.js";
import { getProjectTools } from "../../src/tools/project.js";

type Result = { success: boolean; error?: string; data?: Record<string, unknown> };
const mockedSendCommand = vi.mocked(sendCommand);
const project = getProjectTools({ tempDir: "/tmp/import-sequences", timeoutMs: 5000 } as BridgeOptions);
beforeEach(() => vi.clearAllMocks());

/** importSequences adds the known IDs; an unknown ID adds nothing (live 26.5.2). */
function host(options: { known?: string[]; addsBinOnly?: boolean; nested?: string } = {}) {
  const sequences: Array<{ sequenceID: string; name: string }> = [{ sequenceID: "existing", name: "existing" }];
  const rootChildren: unknown[] = [{ name: "existing" }];
  const app = {
    project: {
      sequences: new Proxy({}, { get: (_t, key) => key === "numSequences" ? sequences.length : sequences[Number(key)] }),
      rootItem: { children: new Proxy({}, { get: (_t, key) => key === "numItems" ? rootChildren.length : rootChildren[Number(key)] }) },
      importSequences(_path: string, ids: string[]) {
        if (options.addsBinOnly) rootChildren.push({ name: "Imported media" });
        for (const id of ids) {
          if ((options.known ?? []).includes(id)) {
            sequences.push({ sequenceID: `copy-${id}`, name: id });
            rootChildren.push({ name: id });
            if (options.nested) sequences.push({ sequenceID: `copy-${options.nested}`, name: options.nested });
          }
        }
      },
    },
  };
  function File(this: { exists: boolean; fsName: string }, path: string) { this.exists = true; this.fsName = path; }
  mockedSendCommand.mockImplementation(async (script: string) =>
    JSON.parse(String(runInNewContext(`${getHelpersSource()}\n${script}`, { app, File }))));
  return { sequences, rootChildren };
}

const run = (ids: string[]) => runWithUndoTracking(true, () => project.import_sequences.handler({ project_path: "/tmp/source.prproj", sequence_ids: ids })) as Promise<Result>;

describe("import_sequences receipts", () => {
  it("reports the imported subset when a requested sequence was missing", async () => {
    host({ known: ["main"] });
    await expect(run(["main", "missing"])).resolves.toMatchObject({
      success: false, data: { verified: false, outcome: "committed_unverified", sequences: [{ id: "copy-main" }] },
    });
  });

  it("does not verify more sequences than requested (nested sequences come along)", async () => {
    host({ known: ["main"], nested: "inner" });
    const result = await run(["main"]);
    expect(result).toMatchObject({ success: true, data: { verified: false, outcome: "committed_unverified" } });
  });

  it("verifies the sequences Premiere added", async () => {
    host({ known: ["main"] });
    await expect(run(["main"])).resolves.toMatchObject({ success: true, data: { imported: true, verified: true, sequences: [{ id: "copy-main", name: "main" }] } });
  });

  it("reports nothing changed when an unknown ID adds nothing", async () => {
    const state = host({ known: ["main"] });
    const result = await run(["nope-123"]);
    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", timelineChanged: false } });
    expect(result.error).toMatch(/did not add any of the requested sequences.*Check the sequence IDs/);
    expect(state.rootChildren).toHaveLength(1);
  });

  it("keeps the outcome unknown when the project root changed without a sequence", async () => {
    host({ addsBinOnly: true });
    const result = await run(["nope-123"]);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/project root changed/);
    expect(result.data?.mutationOutcome).not.toBe("not_applied");
  });
});
