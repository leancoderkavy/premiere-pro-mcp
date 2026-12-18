import { afterEach, describe, expect, it, vi } from "vitest";

// Full catalog setup can contend with other processes on a loaded machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/server.js";
import { inspectHostRecovery, markHostRecovery } from "../src/bridge/host-lease.js";
import { capabilitiesForToolInvocation, READS_PREMIERE_ONLY_TOOL_NAMES } from "../src/security/capabilities.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "./helpers/temp-dir.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); cleanupTempDirs(); });

/** Simulated panel: real private-file transport, canned reply. Not live Premiere evidence. */
async function connected(reply: () => Record<string, unknown>) {
  const tempDir = makePrivateBridgeTempDir("premiere-analysis-lookup-");
  const scripts: string[] = [], replied = new Set<string>();
  const panel = setInterval(() => {
    for (const name of readdirSync(tempDir)) {
      if (!/^cmd_[a-f0-9-]+\.jsx$/.test(name) || replied.has(name)) continue;
      let script: string;
      try { script = readFileSync(join(tempDir, name), "utf8"); } catch { continue; }
      replied.add(name);
      scripts.push(script);
      writeFileSync(join(tempDir, name.replace(/^cmd_/, "res_").replace(/\.jsx$/, ".json")), JSON.stringify(reply()), { mode: 0o600 });
    }
  }, 25);
  const server = createServer({ tempDir, timeoutMs: 10_000 }, {
    toolPacks: "full", telemetry: { enabled: false, capture() {}, async shutdown() {} },
  });
  const client = new Client({ name: "analysis-lookup-recovery-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  cleanups.push(async () => { await client.close(); await server.close(); clearInterval(panel); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, tempDir, scripts };
}

describe.each(["detect_silence", "analyze_loudness"])("%s resolves a project item without acting as an edit", (name) => {
  const call = (client: Client) => client.callTool({ name, arguments: { project_item_id: "item-1" } });

  it("does not lock editing when the project item is not found", async () => {
    const { client, tempDir, scripts } = await connected(() => ({ success: false, error: "Project item not found: item-1" }));
    await expect(call(client)).resolves.toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("Project item not found"), receipt: { outcome: "not_applied" } } });
    expect(scripts).toHaveLength(1);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
  });

  it("does not lock editing when the analysis itself fails after the lookup", async () => {
    const { client, tempDir } = await connected(() => ({ success: true, data: { mediaPath: "/nonexistent/premiere-mcp/clip.wav", name: "clip.wav" } }));
    await expect(call(client)).resolves.toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("Media file not found on disk"), receipt: { outcome: "not_applied" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
  });

  it("still answers while an earlier edit is waiting for recovery review", async () => {
    const { client, tempDir, scripts } = await connected(() => ({ success: true, data: { mediaPath: "/nonexistent/premiere-mcp/clip.wav", name: "clip.wav" } }));
    markHostRecovery(tempDir, "unknown_command_outcome");
    const before = inspectHostRecovery(tempDir).recoveryRevision;
    await expect(call(client)).resolves.toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("Media file not found on disk") } });
    expect(scripts).toHaveLength(1);
    expect(inspectHostRecovery(tempDir).recoveryRevision).toBe(before);
  });
});

describe("tools that only read Premiere but need export or filesystem authority", () => {
  it("never include a tool with edit or script authority", () => {
    for (const name of READS_PREMIERE_ONLY_TOOL_NAMES) {
      const required = capabilitiesForToolInvocation(name, {});
      expect(required, name).not.toContain("edit");
      expect(required, name).not.toContain("unsafe-script");
      expect(required.some((capability) => capability !== "inspect"), name).toBe(true);
    }
  });

  it.each([
    ["export_sequence_edl", {}],
    ["get_encoder_presets", {}],
    ["get_export_file_extension", { preset_path: join(tmpdir(), "missing.epr") }],
    ["get_project_scratch_disks", {}],
    ["inspect_project_recovery", {}],
    ["validate_project_for_export", {}],
  ])("%s fails a host read without locking later edits", async (name, args) => {
    const { client, tempDir, scripts } = await connected(() => ({ success: false, error: "fixture host read failed" }));
    await expect(client.callTool({ name, arguments: args })).resolves.toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("fixture host read failed"), receipt: { outcome: "not_applied" } } });
    expect(scripts).toHaveLength(1);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
  });

  it("still locks editing when a real edit ends in an unexplained host error", async () => {
    const { client, tempDir } = await connected(() => ({ success: false, error: "fixture host write failed" }));
    await expect(client.callTool({ name: "create_bin", arguments: { name: "Scratch" } })).resolves.toMatchObject({ isError: true, structuredContent: { receipt: { outcome: "unknown" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
  });
});
