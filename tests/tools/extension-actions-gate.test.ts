import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";

vi.mock("../../src/bridge/file-bridge.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/bridge/file-bridge.js")>();
  return { ...actual, sendPanelCommand: vi.fn() };
});

import { sendPanelCommand } from "../../src/bridge/file-bridge.js";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { collectTools, createServer } from "../../src/server.js";
import { resolveCapabilities } from "../../src/security/capabilities.js";
import {
  EXTENSION_ACTION_MAX_RESULT_BYTES,
  EXTENSION_ACTION_MAX_TIMEOUT_MS,
  extensionActionsEnabled,
  getExtensionActionTools,
} from "../../src/tools/workspace.js";

const mocked = vi.mocked(sendPanelCommand);
const NAMES = ["list_extension_actions", "call_extension_action"];
const bridgeOptions = { tempDir: "/tmp/ext-actions-test", timeoutMs: 50 };

async function listedNames(options: Parameters<typeof createServer>[1] = {}) {
  const server = createServer({ timeoutMs: 50 }, options);
  const client = new Client({ name: "extension-actions-gate", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools.map((tool) => tool.name);
  } finally {
    await client.close();
    await server.close();
  }
}

const listing = (actions: Array<Record<string, unknown>>) => ({
  success: true,
  data: { products: [{ product: "voxmark", actions }] },
});

beforeEach(() => {
  mocked.mockReset();
  vi.stubEnv("PREMIERE_MCP_EXTENSION_ACTIONS", "");
  vi.stubEnv("PREMIERE_MCP_TRANSPORT", "stdio");
});
afterEach(() => vi.unstubAllEnvs());

describe("extension actions: default-off gate", () => {
  it("reads the gate from the environment and never enables it on HTTP", () => {
    expect(extensionActionsEnabled({})).toBe(false);
    expect(extensionActionsEnabled({ PREMIERE_MCP_EXTENSION_ACTIONS: "true" })).toBe(false);
    expect(extensionActionsEnabled({ PREMIERE_MCP_EXTENSION_ACTIONS: "1" })).toBe(true);
    expect(extensionActionsEnabled({ PREMIERE_MCP_EXTENSION_ACTIONS: "1", PREMIERE_MCP_TRANSPORT: "http" })).toBe(false);
  });

  it("gate off: the tools are absent from the catalog, the default list, the full pack and an explicit list", async () => {
    const catalog = collectTools({}, resolveCapabilities());
    for (const name of NAMES) expect(catalog[name]).toBeUndefined();
    const defaults = await listedNames();
    expect(defaults).toHaveLength(451);
    for (const name of NAMES) expect(defaults).not.toContain(name);
    const full = await listedNames({ toolPacks: "full" });
    for (const name of NAMES) expect(full).not.toContain(name);
    const explicit = await listedNames({ toolList: "get_project_info,list_extension_actions,call_extension_action" });
    expect(explicit).toContain("get_project_info");
    for (const name of NAMES) expect(explicit).not.toContain(name);
  });

  it("gate off: the handlers refuse without dispatching anything", async () => {
    const tools = getExtensionActionTools(bridgeOptions);
    const list = await tools.list_extension_actions.handler({});
    const call = await tools.call_extension_action.handler({ product: "voxmark", action: "transcribe" });
    for (const result of [list, call]) {
      expect(result.success).toBe(false);
      expect(result.error).toContain("EXTENSION_ACTIONS_DISABLED");
    }
    expect(mocked).not.toHaveBeenCalled();
  });

  it("gate on (stdio): both tools are listed", async () => {
    vi.stubEnv("PREMIERE_MCP_EXTENSION_ACTIONS", "1");
    const names = await listedNames();
    for (const name of NAMES) expect(names).toContain(name);
    expect(names).toHaveLength(453);
  });

  it("gate on but HTTP transport: the tools stay absent", async () => {
    vi.stubEnv("PREMIERE_MCP_EXTENSION_ACTIONS", "1");
    vi.stubEnv("PREMIERE_MCP_TRANSPORT", "http");
    const catalog = collectTools({}, resolveCapabilities());
    for (const name of NAMES) expect(catalog[name]).toBeUndefined();
  });
});

describe("extension actions: server-side handler", () => {
  beforeEach(() => vi.stubEnv("PREMIERE_MCP_EXTENSION_ACTIONS", "1"));

  it("caps the timeout in the schema and refuses a longer one before sending anything", async () => {
    const tools = getExtensionActionTools(bridgeOptions);
    expect(tools.call_extension_action.parameters.properties.timeout_ms.maximum).toBe(300_000);
    expect(EXTENSION_ACTION_MAX_TIMEOUT_MS).toBe(300_000);
    expect(tools.call_extension_action.description).toContain("Other Premiere tools wait while an action runs");
    const refused = await tools.call_extension_action.handler({ product: "voxmark", action: "transcribe", timeout_ms: 300_001 });
    expect(refused.success).toBe(false);
    expect(mocked).not.toHaveBeenCalled();
  });

  it("refuses product and action names outside the conservative pattern", async () => {
    const tools = getExtensionActionTools(bridgeOptions);
    for (const bad of [
      { product: "", action: "x" },
      { product: "Vox", action: "x" },
      { product: "vox\"; alert(1)", action: "x" },
      { product: "vox", action: "../x" },
      { product: "p", action: "x", args: [] },
      { product: "p", action: "x", request_id: "a b" },
    ]) {
      expect((await tools.call_extension_action.handler(bad as never)).success).toBe(false);
    }
    expect(mocked).not.toHaveBeenCalled();
  });

  it("clamps a manifest's long timeout to 5 minutes and marks writes as mutating", async () => {
    mocked.mockResolvedValueOnce(listing([{ name: "transcribe", writes: true, timeout_ms: 1_200_000 }]) as never);
    mocked.mockResolvedValueOnce({ success: true, data: { outcome: "committed_unverified", mutationOutcome: "committed_unverified" } } as never);
    const tools = getExtensionActionTools(bridgeOptions);
    await tools.call_extension_action.handler({ product: " voxmark ", action: "transcribe", args: { dry_run: true } });
    const [payload, options] = mocked.mock.calls.at(-1)!;
    expect(payload).toEqual({ action: "call_extension_action", product: "voxmark", actionName: "transcribe", args: { dry_run: true }, timeoutMs: undefined, requestId: undefined });
    expect(options).toMatchObject({ timeoutMs: 300_000 + 54_000, mutating: true, mutationOnTimeout: true });
  });

  it("sends the preflight action listing as a pure read, never as a host dispatch", async () => {
    mocked.mockResolvedValueOnce(listing([{ name: "transcribe", writes: true }]) as never);
    mocked.mockResolvedValueOnce({ success: true, data: { outcome: "committed_unverified", mutationOutcome: "committed_unverified" } } as never);
    await runWithUndoTracking(true, () => getExtensionActionTools(bridgeOptions).call_extension_action.handler({ product: "voxmark", action: "transcribe" }));
    const [payload, options] = mocked.mock.calls[0]!;
    expect(payload).toEqual({ action: "list_extension_actions" });
    expect(options).toMatchObject({ mutating: false });
    expect((options as { mutationOnTimeout?: boolean }).mutationOnTimeout).not.toBe(true);
  });

  it("reports a writing action whose reply was lost as unknown", async () => {
    mocked.mockResolvedValueOnce(listing([{ name: "transcribe", writes: true, timeout_ms: 1000 }]) as never);
    mocked.mockResolvedValueOnce({ success: false, error: "Panel command failed: lost" } as never);
    const tools = getExtensionActionTools(bridgeOptions);
    const result = await tools.call_extension_action.handler({ product: "voxmark", action: "transcribe" });
    expect(result).toMatchObject({ success: false, data: { outcome: "unknown", mutationOutcome: "unknown", recoveryRequired: true } });
    // Exactly one listing and one dispatch: nothing is resent.
    expect(mocked.mock.calls.filter(([p]) => p.action === "call_extension_action")).toHaveLength(1);
  });

  it("keeps a reported not_applied refusal as not_applied", async () => {
    mocked.mockResolvedValueOnce(listing([{ name: "transcribe", writes: true }]) as never);
    mocked.mockResolvedValueOnce({ success: false, error: "busy", data: { outcome: "not_applied", mutationOutcome: "not_applied" } } as never);
    const result = await getExtensionActionTools(bridgeOptions).call_extension_action.handler({ product: "voxmark", action: "transcribe" });
    expect(result.data).toMatchObject({ mutationOutcome: "not_applied" });
  });

  it("drops a result over the 256 KB cap with a note", async () => {
    mocked.mockResolvedValueOnce(listing([{ name: "get_transcript", writes: false }]) as never);
    mocked.mockResolvedValueOnce({ success: true, data: { product: "voxmark", outcome: "not_applied", untrusted: { result: "x".repeat(EXTENSION_ACTION_MAX_RESULT_BYTES + 10) } } } as never);
    const result = await getExtensionActionTools(bridgeOptions).call_extension_action.handler({ product: "voxmark", action: "get_transcript" });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ product: "voxmark", result_truncated: true, untrusted: { dropped: true } });
    expect(JSON.stringify(result.data).length).toBeLessThan(2048);
  });

  it("redacts absolute paths and install folders from list_extension_actions and marks untrusted text", async () => {
    mocked.mockResolvedValueOnce({
      success: true,
      data: {
        products: [{
          product: "voxmark",
          folder: "C:\\Users\\editor\\AppData\\Roaming\\Adobe\\CEP\\extensions\\vox",
          actions: [{ name: "transcribe", writes: true }],
          untrusted: {
            skills: [{ name: "voxmark-x", path: "/Users/editor/Library/Application Support/Adobe/CEP/extensions/vox/mcp/skills/x/SKILL.md" }],
            name: "Installed at C:\\Program Files\\Vox\\panel",
          },
        }],
      },
    } as never);
    const result = await getExtensionActionTools(bridgeOptions).list_extension_actions.handler({});
    const text = JSON.stringify(result.data);
    expect(text).not.toContain("editor");
    expect(text).not.toContain("Program Files");
    expect(text).toContain("[redacted path]");
    expect(result.data).toMatchObject({ untrusted_content_note: expect.stringContaining("untrusted") });
    expect((result.data as { products: Array<Record<string, unknown>> }).products[0].folder).toBeUndefined();
  });
});
