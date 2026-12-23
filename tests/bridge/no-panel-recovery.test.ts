import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendCommand } from "../../src/bridge/file-bridge.js";
import { inspectHostRecovery } from "../../src/bridge/host-lease.js";
import { createServer } from "../../src/server.js";
import { currentInvocation, markHostDispatch, withInvocationContext } from "../../src/workflows/invocation-context.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "../helpers/temp-dir.js";

// Real files and timers with no panel polling the directory, as when the CEP
// extension is not installed (#1068).
const commands = (tempDir: string) => readdirSync(tempDir).filter((name) => name.startsWith("cmd_"));
const owner = (tempDir: string) => JSON.parse(readFileSync(join(tempDir, ".host-owner-lease", "owner.json"), "utf8")) as { token: string };
const edit = (tempDir: string) => sendCommand("edit", { tempDir, timeoutMs: 300, mutating: true });

afterEach(() => { cleanupTempDirs(); });

describe("commands sent while no CEP panel is running", () => {
  it("withdraws an edit nothing picked up and leaves later edits unlocked", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    await withInvocationContext({}, async () => {
      const result = await edit(tempDir);
      expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", timelineChanged: false } });
      expect(result.error).toContain("withdrawn and not run");
      expect(currentInvocation()?.dispatched).toBe(false);
    });
    expect(commands(tempDir)).toEqual([]);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
  });

  it("clears only its own call's dispatch state when another call's context drives the timeout", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    let sender: ReturnType<typeof currentInvocation>;
    const pending = withInvocationContext({}, () => { sender = currentInvocation(); return edit(tempDir); });
    await withInvocationContext({}, async () => {
      markHostDispatch();
      const other = currentInvocation();
      await expect(pending).resolves.toMatchObject({ data: { mutationOutcome: "not_applied" } });
      expect(other?.dispatched).toBe(true);
    });
    expect(sender?.dispatched).toBe(false);
  });

  it("keeps the outcome unknown when an earlier command of the same call reached Premiere", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    await withInvocationContext({}, async () => {
      const first = edit(tempDir);
      await vi.waitFor(() => expect(commands(tempDir).some((name) => name.endsWith(".jsx"))).toBe(true), { interval: 5 });
      const command = commands(tempDir)[0];
      writeFileSync(join(tempDir, command.replace("cmd_", "res_").replace(".jsx", ".json")), JSON.stringify({ success: true, data: {} }), { mode: 0o600 });
      await expect(first).resolves.toMatchObject({ success: true });
      await expect(edit(tempDir)).resolves.toMatchObject({ data: { mutationOutcome: "unknown" } });
    });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
  });

  it("keeps the outcome unknown when a panel claimed the edit and never answered", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    const pending = edit(tempDir);
    await vi.waitFor(() => expect(commands(tempDir).some((name) => name.endsWith(".jsx"))).toBe(true), { interval: 5 });
    const command = join(tempDir, commands(tempDir)[0]);
    renameSync(command, `${command}.abc123.claimed`);
    await expect(pending).resolves.toMatchObject({ data: { mutationOutcome: "unknown" } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
  });

  it("keeps the call's dispatch state when a live panel misses an edit after an earlier command", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    writeFileSync(join(tempDir, "bridge-heartbeat.json"), JSON.stringify({ protocolVersion: 1, state: "running" }), { mode: 0o600 });
    await withInvocationContext({}, async () => {
      markHostDispatch();
      const result = await edit(tempDir);
      expect(result.error).toContain("did not pick up this command");
      expect(currentInvocation()?.dispatched).toBe(true);
    });
    expect(commands(tempDir)).toEqual([]);
  });

  it("holds a read-only lease for reads and a full one for edits", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    const lease = join(tempDir, ".host-owner-lease", "owner.json");
    for (const [mutating, pattern] of [[false, /^read:/], [true, /^[a-f0-9-]{36}$/]] as const) {
      const pending = sendCommand("command", { tempDir, timeoutMs: 300, mutating });
      await vi.waitFor(() => expect(existsSync(lease)).toBe(true), { interval: 5 });
      expect(owner(tempDir).token).toMatch(pattern);
      await pending;
    }
  });

  it("reports an edit tool as not applied and lets the next edit through", async () => {
    const tempDir = makePrivateBridgeTempDir("premiere-no-panel-");
    const server = createServer({ tempDir, timeoutMs: 300 }, { toolPacks: "full", telemetry: { enabled: false, capture() {}, async shutdown() {} } });
    const client = new Client({ name: "no-panel-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await client.callTool({ name: "create_bin", arguments: { name: "Selects" } });
        expect(result).toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("withdrawn and not run"), receipt: { outcome: "not_applied" } } });
      }
      expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
    } finally { await client.close(); await server.close(); }
  });
});
