import { afterEach, describe, expect, it, vi } from "vitest";

// Full catalog setup can contend with other processes on a loaded machine.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
// Each real bridge command re-verifies the private directory ACL by starting
// powershell.exe (about 0.5 s idle, several seconds under load), so a single
// write can take well over 2 s before the fixture observes it.
const BRIDGE_WAIT = { timeout: 20_000 };
import { existsSync, readdirSync, readFileSync, watch, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/server.js";
import { inspectHostRecovery, markHostRecovery } from "../src/bridge/host-lease.js";
import { WORKFLOW_TOOL_PACK_NAMES } from "../src/workflows/tool-packs.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "./helpers/temp-dir.js";

const controls = vi.hoisted(() => ({ afterWrite: undefined as (() => void) | undefined, afterCancellation: undefined as (() => void) | undefined }));
vi.mock("../src/tools/project.js", async () => {
  const { sendCommand } = await import("../src/bridge/file-bridge.js");
  const { assertInvocationNotCancelled, currentInvocation, markHostDispatch } = await import("../src/workflows/invocation-context.js");
  const parameters = { type: "object", additionalProperties: false, properties: {
    mode: { type: "string", enum: ["verified", "throw", "cancel", "unknown", "preflight", "refused", "write_then_refused"], description: "Workflow boundary under test." },
  }, required: ["mode"] };
  return { getProjectTools: (options: { tempDir?: string; timeoutMs?: number }) => ({
    set_host_recovery_fixture: {
      description: "CEP multi-command workflow recovery fixture.", parameters,
      operationalCapability: { backend: "CEP/ExtendScript", backends: ["cep"] },
      handler: async (args: { mode: string }) => {
        if (args.mode === "preflight") throw new Error("fixture preflight refusal");
        if (args.mode === "refused") return sendCommand("/* fixture-host-refusal */ var missing = true;", { ...options, mutating: true });
        const write = await sendCommand("/* fixture-host-mutation */ var accepted = true;", { ...options, mutating: true });
        if (!write.success) return write;
        controls.afterWrite?.();
        if (args.mode === "write_then_refused") return sendCommand("/* fixture-host-refusal */ var missing = true;", { ...options, mutating: true });
        if (args.mode === "throw") throw new Error("fixture readback failed after write");
        if (args.mode === "cancel") {
          const signal = currentInvocation()?.signal;
          if (!signal?.aborted) await new Promise<void>((resolve) => signal!.addEventListener("abort", () => resolve(), { once: true }));
          try { assertInvocationNotCancelled(); } finally { controls.afterCancellation?.(); }
        }
        if (args.mode === "unknown") return { success: false, data: { outcome: "unknown", partialSteps: [{ writeAccepted: true }] }, error: "fixture readback unavailable" };
        return { success: true, data: { outcome: "verified" } };
      },
    },
    set_local_recovery_fixture: {
      description: "Local workflow failure must not create a Premiere recovery record.", parameters,
      operationalCapability: { backend: "local", backends: ["local"] },
      handler: async () => {
        // Even an incorrect dispatch flag cannot turn local metadata into a
        // persisted claim about an accepted Premiere mutation.
        markHostDispatch();
        throw new Error("fixture local planning failure");
      },
    },
  }) };
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { controls.afterWrite = undefined; controls.afterCancellation = undefined; for (const cleanup of cleanups.splice(0)) await cleanup(); cleanupTempDirs(); });
async function connected(toolPacks = "full") {
  const tempDir = makePrivateBridgeTempDir("premiere-server-recovery-");
  const accepted: string[] = [], replied = new Set<string>();
  // Exercise the real private-file transport and ownership lease. This simulated
  // panel acknowledges package IPC only; it is not live Premiere evidence.
  const respondToPublishedCommands = () => {
    // macOS can coalesce directory notifications and omit individual filenames.
    // Scan only atomically published commands, just as the real panel polls IPC.
    for (const commandName of readdirSync(tempDir)) {
      if (!/^cmd_[a-f0-9-]+\.jsx$/.test(commandName) || replied.has(commandName)) continue;
      let script: string;
      try { script = readFileSync(join(tempDir, commandName), "utf8"); } catch { continue; }
      replied.add(commandName);
      if (script.includes("fixture-host-mutation")) accepted.push(commandName);
      // What __refuse returns when a lookup fails before any write.
      // If this refusal comes after a mutation (write_then_refused), __refuse would detect
      // that the undo history moved and NOT set refusedBeforeChange.
      if (script.includes("fixture-host-refusal")) {
        const isAfterMutation = accepted.length > 0;
        writeFileSync(join(tempDir, commandName.replace(/^cmd_/, "res_").replace(/\.jsx$/, ".json")), JSON.stringify({ 
          success: false, 
          error: "Clip not found: stale", 
          data: { 
            mutationOutcome: isAfterMutation ? undefined : "not_applied", 
            timelineChanged: isAfterMutation ? null : false, 
            ...(isAfterMutation ? {} : { refusedBeforeChange: true })
          } 
        }), { mode: 0o600 });
        continue;
      }
      const snapshot = script.includes("snapshot.clips.push")
        ? { projectId: "project-1", sequenceId: "sequence-1", clips: [] }
        : { outcome: "verified" };
      writeFileSync(join(tempDir, commandName.replace(/^cmd_/, "res_").replace(/\.jsx$/, ".json")), JSON.stringify({ success: true, data: snapshot }), { mode: 0o600 });
    }
  };
  const panel = watch(tempDir, respondToPublishedCommands);
  // The production panel polls commands. Keep that fallback here as directory
  // watch notifications are hints rather than a reliable execution queue.
  const panelPoll = setInterval(respondToPublishedCommands, 25);
  // The simulated panel shares this process's event loop with the synchronous
  // ACL checks, so a 500 ms response window can expire before it gets a turn on
  // a loaded machine and turn an accepted fixture write into "not_applied".
  const server = createServer({ tempDir, timeoutMs: 10_000 }, {
    toolPacks, telemetry: { enabled: false, capture() {}, async shutdown() {} },
  });
  const client = new Client({ name: "server-workflow-recovery-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  cleanups.push(async () => { await client.close(); await server.close(); clearInterval(panelPoll); panel.close(); });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, tempDir, accepted };
}
async function reviewedAcknowledge(client: Client) {
  const inspected = await client.callTool({ name: "inspect_operation_recovery", arguments: { backend: "cep" } });
  expect(inspected.structuredContent?.error, "Recovery inspection must succeed before using its revisions").toBeUndefined();
  expect(inspected, "Recovery inspection must succeed before using its revisions").toMatchObject({ structuredContent: { ok: true, data: { recoveryRevision: expect.any(String), hostStateRevision: expect.any(String) } } });
  expect(inspected.isError).toBeFalsy();
  const data = (inspected.structuredContent as { data: { recoveryRevision: string; hostStateRevision: string } }).data;
  const acknowledged = await client.callTool({ name: "acknowledge_operation_recovery", arguments: {
    backend: "cep", expected_recovery_revision: data.recoveryRevision, expected_host_state_revision: data.hostStateRevision, reviewed: true,
  } });
  expect(acknowledged.isError).toBeFalsy();
}

describe("server persists uncertain multi-command host workflows under their lease", () => {
  it.each(WORKFLOW_TOOL_PACK_NAMES)("lets a session limited to the %s pack clear a lock left by an earlier one", async (pack) => {
    const { client, tempDir } = await connected(pack);
    markHostRecovery(tempDir, "unknown_command_outcome");
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
    await reviewedAcknowledge(client);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
  });
  it("withholds the acknowledgement, not the inspection, without edit authority", async () => {
    vi.stubEnv("PREMIERE_MCP_CAPABILITIES", "inspect");
    try {
      const { client } = await connected("inspection");
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("inspect_operation_recovery");
      expect(names).not.toContain("acknowledge_operation_recovery");
    } finally { vi.unstubAllEnvs(); }
  });
  it("does not lock the bridge when the host refuses before changing anything", async () => {
    const { client, tempDir, accepted } = await connected();
    const refused = await client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "refused" } });
    expect(refused).toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("Clip not found"), receipt: { outcome: "not_applied" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
    await expect(client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "verified" } })).resolves.toMatchObject({ structuredContent: { receipt: { outcome: "verified" } } });
    expect(accepted).toHaveLength(1);
  });
  it("keeps a refusal after an accepted write in the same call unknown and locked", async () => {
    const { client, tempDir, accepted } = await connected();
    const refused = await client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "write_then_refused" } });
    expect(refused).toMatchObject({ isError: true, structuredContent: { receipt: { outcome: "unknown" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
    expect(accepted).toHaveLength(1);
  });
  it.each(["throw", "unknown"])("blocks later edits after a write followed by %s until exact reviewed acknowledgement", async (mode) => {
    const { client, tempDir, accepted } = await connected();
    const failed = await client.callTool({ name: "set_host_recovery_fixture", arguments: { mode } });
    expect(failed).toMatchObject({ isError: true, structuredContent: { receipt: { outcome: "unknown" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
    const blocked = await client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "verified" } });
    expect(blocked).toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("HOST_RECOVERY_REQUIRED") } });
    expect(accepted).toHaveLength(1);
    await reviewedAcknowledge(client);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
    await expect(client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "verified" } })).resolves.toMatchObject({ structuredContent: { receipt: { outcome: "verified" } } });
    expect(accepted).toHaveLength(2);
  });
  it("records cancelled readback before releasing the lease to an already queued edit", async () => {
    const { client, tempDir, accepted } = await connected();
    let firstWriteAccepted = false, cancellationHandled = false;
    controls.afterWrite = () => { firstWriteAccepted = true; };
    controls.afterCancellation = () => { cancellationHandled = true; };
    const abort = new AbortController();
    const cancelled = client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "cancel" } }, { signal: abort.signal });
    const observedCancellation = cancelled.then(() => "returned", () => "cancelled");
    await vi.waitFor(() => expect(firstWriteAccepted).toBe(true), BRIDGE_WAIT);
    const queued = client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "verified" } });
    abort.abort();
    expect(await observedCancellation).toBe("cancelled");
    await vi.waitFor(() => expect(cancellationHandled).toBe(true), BRIDGE_WAIT);
    expect(await queued).toMatchObject({ isError: true, structuredContent: { error: expect.stringContaining("HOST_RECOVERY_REQUIRED") } });
    expect(accepted).toHaveLength(1);
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(true);
    await vi.waitFor(() => expect(existsSync(join(tempDir, ".host-owner-lease"))).toBe(false), BRIDGE_WAIT);
    await reviewedAcknowledge(client);
    const resumed = await client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "verified" } });
    expect(resumed.structuredContent?.error).toBeUndefined();
    expect(resumed).toMatchObject({ structuredContent: { ok: true, receipt: { outcome: "verified" } } });
    expect(accepted).toHaveLength(2);
  });
  it("does not create host recovery for local failures or host preflight refusals", async () => {
    const { client, tempDir, accepted } = await connected();
    await expect(client.callTool({ name: "set_local_recovery_fixture", arguments: { mode: "throw" } })).resolves.toMatchObject({ isError: true });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
    await expect(client.callTool({ name: "set_host_recovery_fixture", arguments: { mode: "preflight" } })).resolves.toMatchObject({ isError: true, structuredContent: { receipt: { outcome: "not_applied" } } });
    expect(inspectHostRecovery(tempDir).recoveryRequired).toBe(false);
    expect(accepted).toHaveLength(0);
  });
});
