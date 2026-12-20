import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

// Issue #1034: a refused bridge directory must not stop the stdio server, but
// every CEP command must still refuse it and explain how to fix it.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(() => true),
    mkdirSync: vi.fn(() => undefined),
    lstatSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    rmdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    unlinkSync: vi.fn(),
  };
});
vi.mock("node:child_process", () => ({ execFileSync: vi.fn() }));
vi.mock("../../src/bridge/host-lease.js", () => ({
  withHostLease: async (_directory: string, _timeout: number, work: () => Promise<unknown>) => work(),
  ownsHostLease: () => false,
  inspectHostRecovery: () => ({ version: 1, recoveryRequired: false, recoveryRevision: null }),
  markHostRecovery: vi.fn(),
  HostLeaseError: class extends Error {},
}));

const {
  BRIDGE_DIRECTORY_REFUSED_CODE,
  BridgeDirectoryRefusedError,
  cleanupTempDirAtStartup,
  ensurePrivateBridgeDirectory,
  getStartupBridgeDirectoryRefusal,
  redactBridgeDirectoryReason,
  sendCommand,
} = await import("../../src/bridge/file-bridge.js");
const { getHealthTools } = await import("../../src/tools/health.js");

const directoryStatus = {
  uid: 0,
  mode: 0,
  isDirectory: () => true,
  isSymbolicLink: () => false,
} as unknown as ReturnType<typeof lstatSync>;

const unsafeAncestorAcl = JSON.stringify({
  ownerSid: "S-1-5-21-1-2-3-1001",
  currentUserSid: "S-1-5-21-1-2-3-1001",
  unsafeWriteAces: [],
  unsafeAncestorEntries: [{ sid: "S-1-5-21-9-8-7-1002", path: "C:\\shared", reason: "replacement_rights" }],
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.mocked(existsSync).mockReturnValue(true);
  vi.mocked(mkdirSync).mockReturnValue(undefined);
  vi.mocked(lstatSync).mockReturnValue(directoryStatus);
  vi.mocked(readdirSync).mockReturnValue([] as never);
  vi.mocked(execFileSync).mockReturnValue(unsafeAncestorAcl as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("bridge directory refusal", () => {
  it("lets startup continue with a redacted reason instead of throwing", () => {
    const reason = cleanupTempDirAtStartup({ tempDir: "C:\\shared\\premiere-mcp-bridge" });

    expect(reason).toContain("replaceable ancestor C:\\shared (replacement_rights: S-1-5-21-*-1002)");
    expect(getStartupBridgeDirectoryRefusal()).toBe(reason);
    // Cleanup never enumerated or deleted anything in the refused directory.
    expect(readdirSync).not.toHaveBeenCalled();
  });

  it("clears the startup refusal once the directory passes", () => {
    cleanupTempDirAtStartup({ tempDir: "C:\\shared\\premiere-mcp-bridge" });
    vi.mocked(execFileSync).mockReturnValue(JSON.stringify({
      ownerSid: "S-1-5-21-1-2-3-1001",
      currentUserSid: "S-1-5-21-1-2-3-1001",
      unsafeWriteAces: [],
      unsafeAncestorEntries: [],
    }) as never);

    expect(cleanupTempDirAtStartup({ tempDir: "C:\\private\\premiere-mcp-bridge" })).toBeNull();
    expect(getStartupBridgeDirectoryRefusal()).toBeNull();
  });

  it("still refuses every CEP command on that directory, with the reason and the fix", async () => {
    const result = sendCommand("var x = 1;", { tempDir: "C:\\shared\\premiere-mcp-bridge" });

    await expect(result).rejects.toBeInstanceOf(BridgeDirectoryRefusedError);
    await expect(result).rejects.toThrow(new RegExp(`^${BRIDGE_DIRECTORY_REFUSED_CODE}: .*no command was sent`));
    await expect(result).rejects.toThrow(/Reason: Bridge path has a replaceable ancestor C:\\shared/);
    await expect(result).rejects.toThrow(/Fix: Quit Premiere Pro.*PREMIERE_TEMP_DIR/);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("does not tell the user to delete a directory when Windows permission inspection times out", async () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    const options = { tempDir: "C:\\private\\premiere-mcp-bridge" };
    expect(cleanupTempDirAtStartup(options)).toContain("ETIMEDOUT");
    const command = sendCommand("var x = 1;", options);
    await expect(command).rejects.toThrow(/ETIMEDOUT/);
    await expect(command).rejects.not.toThrow(/delete the/i);
    expect(writeFileSync).not.toHaveBeenCalled();
    expect(rmdirSync).not.toHaveBeenCalled();
  });

  it("gives timeout-specific advice in both levels of the connection report", async () => {
    vi.mocked(execFileSync).mockImplementation(() => {
      throw Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    const tools = getHealthTools({ tempDir: "C:\\private\\premiere-mcp-bridge" });
    const result = await tools.verify_premiere_connection.handler({ backend: "cep" });
    const data = result.data as { repair: string; components: Array<{ code: string; repair?: string }> };
    expect(data.repair).toMatch(/PowerShell/);
    expect(data.repair).not.toMatch(/delete/i);
    expect(data.components.find((item) => item.code === "BRIDGE_DIRECTORY_UNSAFE")?.repair).toBe(data.repair);
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("reports the refusal reason from verify_premiere_connection as a tool result", async () => {
    cleanupTempDirAtStartup({ tempDir: "C:\\shared\\premiere-mcp-bridge" });
    const tools = getHealthTools({ tempDir: "C:\\shared\\premiere-mcp-bridge" });

    const result = await tools.verify_premiere_connection.handler({ backend: "cep" });

    expect(result.success).toBe(true);
    const data = result.data as {
      overall: string;
      components: Array<{ id: string; code: string; message: string; repair?: string }>;
      startupBridgeDirectoryCheck?: { state: string; reason: string };
    };
    expect(data.overall).toBe("needs_attention");
    const connector = data.components.find((component) => component.id === "premiere_connector");
    expect(connector).toMatchObject({ code: "BRIDGE_DIRECTORY_UNSAFE" });
    expect(connector?.message).toContain("replaceable ancestor C:\\shared");
    expect(connector?.repair).toMatch(/PREMIERE_TEMP_DIR/);
    expect(data.startupBridgeDirectoryCheck).toEqual({
      state: "refused",
      reason: expect.stringContaining("replaceable ancestor"),
    });
    expect(writeFileSync).not.toHaveBeenCalled();
  });

  it("removes a bridge directory it just created when hardening fails", () => {
    vi.mocked(mkdirSync).mockReturnValue("C:\\shared\\premiere-mcp-bridge" as never);
    const inspect = vi.fn(() => { throw new Error("Bridge directory ancestry is unsafe: C:\\shared"); });

    expect(() => ensurePrivateBridgeDirectory("C:\\shared\\premiere-mcp-bridge", "win32", undefined, inspect))
      .toThrow(/ancestry is unsafe/);
    expect(rmdirSync).toHaveBeenCalledWith("C:\\shared\\premiere-mcp-bridge");
  });

  it("never removes a pre-existing bridge directory it refuses", () => {
    const inspect = vi.fn(() => { throw new Error("denied"); });

    expect(() => ensurePrivateBridgeDirectory("C:\\shared\\premiere-mcp-bridge", "win32", undefined, inspect))
      .toThrow(/denied/);
    expect(rmdirSync).not.toHaveBeenCalled();
  });

  it("redacts the home folder and account SIDs but keeps well-known SIDs", () => {
    expect(redactBridgeDirectoryReason(
      "Bridge path has a replaceable ancestor C:\\Users\\Editor\\AppData\\Local\\Temp (replacement_rights: S-1-5-21-11-22-33-1105); C:\\ (owner: S-1-5-11)\nnext",
      "C:\\Users\\editor",
    )).toBe(
      "Bridge path has a replaceable ancestor ~\\AppData\\Local\\Temp (replacement_rights: S-1-5-21-*-1105); C:\\ (owner: S-1-5-11) next",
    );
    expect(redactBridgeDirectoryReason(
      "Bridge dir c:/users/EDITOR/premiere-temp/premiere-mcp-bridge and C:\\Users/Editor\\x are not private",
      "C:\\Users\\editor",
    )).toBe("Bridge dir ~/premiere-temp/premiere-mcp-bridge and ~\\x are not private");
    expect(redactBridgeDirectoryReason("x".repeat(2000))).toHaveLength(1000);
    expect(redactBridgeDirectoryReason("Command failed: powershell.exe -NoProfile -EncodedCommand JABFAHIAcgBv== tail"))
      .toBe("Command failed: powershell.exe -NoProfile -EncodedCommand <script> tail");
  });

  it("names PowerShell's own error line instead of the encoded command", () => {
    vi.mocked(mkdirSync).mockReturnValue("C:\\shared\\premiere-mcp-bridge" as never);
    const failure = Object.assign(new Error("Command failed: powershell.exe -EncodedCommand JABFAHIAcgBv"), {
      stderr: "\r\nBridge directory ancestry is unsafe: C:\\shared (replacement_rights: S-1-5-11)\r\nAt line:41 char:20\r\n+ throw\r\n",
    });

    expect(() => ensurePrivateBridgeDirectory("C:\\shared\\premiere-mcp-bridge", "win32", undefined, () => { throw failure; }))
      .toThrow("Could not verify the Windows ACL for bridge temp dir C:\\shared\\premiere-mcp-bridge: PowerShell ACL check failed: Bridge directory ancestry is unsafe: C:\\shared (replacement_rights: S-1-5-11)");
    expect(rmdirSync).toHaveBeenCalledWith("C:\\shared\\premiere-mcp-bridge");
  });

  it("decodes PowerShell CLIXML error output", () => {
    const failure = Object.assign(new Error("Command failed: powershell.exe -EncodedCommand JABF"), {
      stderr: "#< CLIXML\r\n<Objs Version=\"1.1.0.1\"><S S=\"Error\">Bridge directory ancestry is unsafe: C:\\shared (owner: S-1-5-32-545) &amp; more_x000D__x000A_</S><S S=\"Error\">At line:41 char:20_x000D__x000A_</S></Objs>",
    });

    expect(() => ensurePrivateBridgeDirectory("C:\\shared\\premiere-mcp-bridge", "win32", undefined, () => { throw failure; }))
      .toThrow(/PowerShell ACL check failed: Bridge directory ancestry is unsafe: C:\\shared \(owner: S-1-5-32-545\) & more$/);
  });
});
