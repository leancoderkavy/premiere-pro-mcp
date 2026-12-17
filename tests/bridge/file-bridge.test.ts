import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  existsSync,
  mkdirSync,
  writeFileSync,
  openSync,
  closeSync,
  readFileSync,
  unlinkSync,
  readdirSync,
  renameSync,
  statSync,
  lstatSync,
  realpathSync,
  chmodSync,
  watch,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { markHostRecovery } from "../../src/bridge/host-lease.js";
import { runWithUndoTracking, undoTrackingEnabled } from "../../src/bridge/undo-tracking.js";
import { currentInvocation, withInvocationContext } from "../../src/workflows/invocation-context.js";
import {
  getDarwinUserTempDirectory,
  getTempDir,
  getDefaultBridgeTempDir,
  getBridgeLiveness,
  ensurePrivateBridgeDirectory,
  inspectWindowsBridgeDirectoryAcl,
  isWindowsCapabilitySid,
  MAX_BRIDGE_RESPONSE_BYTES,
  sendCommand,
  sendRawCommand,
  withBridgeWorkflow,
  cleanupTempDir,
} from "../../src/bridge/file-bridge.js";

// Mock fs module
// File transport unit tests isolate ownership; real multi-process lease behavior
// is exercised by host-lease.test.ts using the actual filesystem.
vi.mock("../../src/bridge/host-lease.js", () => ({
  withHostLease: async (_directory: string, _timeout: number, work: () => Promise<unknown>) => work(),
  ownsHostLease: () => false,
  inspectHostRecovery: () => ({ version: 1, recoveryRequired: false, recoveryRevision: null }),
  markHostRecovery: vi.fn(),
  HostLeaseError: class extends Error {},
}));

vi.mock("node:fs", () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  openSync: vi.fn(),
  closeSync: vi.fn(),
  readFileSync: vi.fn(),
  unlinkSync: vi.fn(),
  readdirSync: vi.fn(),
  renameSync: vi.fn(),
  statSync: vi.fn(),
  lstatSync: vi.fn(),
  realpathSync: vi.fn(),
  chmodSync: vi.fn(),
  watch: vi.fn(() => {
    throw new Error("watch unavailable in unit-test fallback");
  }),
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
}));

const mockedExistsSync = vi.mocked(existsSync);
const mockedMkdirSync = vi.mocked(mkdirSync);
const mockedWriteFileSync = vi.mocked(writeFileSync);
const mockedOpenSync = vi.mocked(openSync);
const mockedCloseSync = vi.mocked(closeSync);
const descriptorPaths = new Map<number, string>();
let nextDescriptor = 3;
const mockedReadFileSync = vi.mocked(readFileSync);
const mockedUnlinkSync = vi.mocked(unlinkSync);
const mockedReaddirSync = vi.mocked(readdirSync);
const mockedRenameSync = vi.mocked(renameSync);
const mockedStatSync = vi.mocked(statSync);
const mockedLstatSync = vi.mocked(lstatSync);
const mockedRealpathSync = vi.mocked(realpathSync);
const mockedChmodSync = vi.mocked(chmodSync);
const mockedWatch = vi.mocked(watch);
const mockedExecFileSync = vi.mocked(execFileSync);

describe("Windows context confidentiality inspection", () => {
  it("checks read access and uses file ACL APIs for context databases", () => {
    mockedExecFileSync.mockReturnValueOnce(JSON.stringify({
      ownerSid: "owner", currentUserSid: "owner", unsafeWriteAces: [], unsafeAncestorEntries: [],
    }));
    inspectWindowsBridgeDirectoryAcl("C:\\Context\\project-context.sqlite", false, { readAccess: true, file: true });
    const args = mockedExecFileSync.mock.calls.at(-1)![1] as string[];
    const script = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
    expect(script).toContain("$mutating = $mutating -bor [System.Security.AccessControl.FileSystemRights]::ReadData");
    expect(script).toContain("[System.IO.File]::GetAccessControl($path)");
    expect(script).not.toContain("[System.IO.Directory]::GetAccessControl($path)");
    expect(script).toContain("[System.IO.File]::SetAccessControl($path, $acl)");
    expect(script).toContain("$inheritance = [System.Security.AccessControl.InheritanceFlags]::None");
    expect(script).toContain("$acl.SetOwner(");
  });
});

// ensureDir on an existing dir stat-checks ownership; default to a dir owned by us
// with safe perms so the existing tests exercise the happy path.
const myUid = typeof process.getuid === "function" ? process.getuid() : 0;
mockedStatSync.mockReturnValue({ uid: myUid, mode: 0o700 } as unknown as ReturnType<typeof statSync>);
mockedLstatSync.mockReturnValue({
  uid: myUid,
  mode: 0o700,
  isDirectory: () => true,
  isSymbolicLink: () => false,
} as unknown as ReturnType<typeof lstatSync>);

describe("getTempDir", () => {
  const originalEnv = process.env.PREMIERE_TEMP_DIR;

  afterEach(() => {
    if (originalEnv !== undefined) {
      process.env.PREMIERE_TEMP_DIR = originalEnv;
    } else {
      delete process.env.PREMIERE_TEMP_DIR;
    }
  });

  it("returns custom dir from options", () => {
    expect(getTempDir({ tempDir: "/custom/dir" })).toBe("/custom/dir");
  });

  it("returns env var when no options", () => {
    process.env.PREMIERE_TEMP_DIR = "/env/dir";
    expect(getTempDir()).toBe("/env/dir");
  });

  it("returns env var when options have no tempDir", () => {
    process.env.PREMIERE_TEMP_DIR = "/env/dir";
    expect(getTempDir({})).toBe("/env/dir");
  });

  it("returns default when no options or env", () => {
    delete process.env.PREMIERE_TEMP_DIR;
    const result = getTempDir();
    expect(result).toBe(join(tmpdir(), "premiere-mcp-bridge"));
  });

  it("uses the Darwin per-user temporary root when a GUI client omits TMPDIR", () => {
    expect(getDefaultBridgeTempDir(
      "darwin",
      "/tmp",
      () => "/var/folders/example/T",
      {},
    ).replaceAll("\\", "/")).toBe("/var/folders/example/T/premiere-mcp-bridge");
  });

  it("falls back safely when the Darwin temporary-root lookup is unavailable", () => {
    expect(getDefaultBridgeTempDir("darwin", "/tmp", () => null, {}).replaceAll("\\", "/"))
      .toBe("/tmp/premiere-mcp-bridge");
  });

  it("preserves a configured Darwin temporary root", () => {
    expect(getDefaultBridgeTempDir(
      "darwin",
      "/configured/T",
      () => "/var/folders/example/T",
      { TMPDIR: "/configured/T" },
    ).replaceAll("\\", "/")).toBe("/configured/T/premiere-mcp-bridge");
  });

  it("prefers options.tempDir over env var", () => {
    process.env.PREMIERE_TEMP_DIR = "/env/dir";
    expect(getTempDir({ tempDir: "/custom/dir" })).toBe("/custom/dir");
  });
});

describe("getDarwinUserTempDirectory", () => {
  it("uses the per-user macOS temporary root reported by getconf", () => {
    mockedExecFileSync.mockReturnValue("/var/folders/example/T/\n" as never);

    expect(getDarwinUserTempDirectory()).toBe("/var/folders/example/T/");
    expect(mockedExecFileSync).toHaveBeenCalledWith("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  });

  it("rejects a non-absolute getconf result", () => {
    mockedExecFileSync.mockReturnValue("relative-temp\n" as never);

    expect(getDarwinUserTempDirectory()).toBeNull();
  });

  it("falls back when the getconf lookup fails", () => {
    mockedExecFileSync.mockImplementation(() => { throw new Error("unavailable"); });

    expect(getDarwinUserTempDirectory()).toBeNull();
  });
});

describe("sendCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockedWriteFileSync.mockReset();
    descriptorPaths.clear();
    nextDescriptor = 3;
    mockedOpenSync.mockReset().mockImplementation((path) => {
      const descriptor = nextDescriptor++;
      descriptorPaths.set(descriptor, String(path));
      return descriptor;
    });
    mockedCloseSync.mockReset();
    vi.useFakeTimers();
    mockedMkdirSync.mockReturnValue(undefined);
    mockedReaddirSync.mockReturnValue([]);
    mockedRealpathSync.mockImplementation((value) => String(value));
    mockedStatSync.mockReturnValue({ uid: myUid, mode: 0o700 } as unknown as ReturnType<typeof statSync>);
    mockedLstatSync.mockReturnValue({
      uid: myUid,
      mode: 0o700,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);
    mockedExecFileSync.mockReturnValue(JSON.stringify({
      ownerSid: "S-1-5-21-1000",
      currentUserSid: "S-1-5-21-1000",
      unsafeWriteAces: [],
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records implicit legacy edit dispatch and measured stages while explicit read-only preflights stay undispatched", async () => {
    mockedExistsSync.mockImplementation((path) => !String(path).endsWith("bridge-heartbeat.json"));
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"verified":true}}');
    for (const send of [sendCommand, sendRawCommand]) {
      await withInvocationContext({}, () => runWithUndoTracking(true, async () => {
        await send("var verified = true;", { tempDir: "/tmp/test-bridge" });
        const context = currentInvocation()!;
        expect(context.dispatched).toBe(true);
        expect(context.stages).toMatchObject({ queue_wait: expect.any(Number), dispatch: expect.any(Number), host_wait: expect.any(Number), readback: expect.any(Number) });
      }));
      await withInvocationContext({}, () => runWithUndoTracking(true, async () => {
        await send("var inspected = true;", { tempDir: "/tmp/test-bridge", mutating: false, mutationOnTimeout: false });
        expect(currentInvocation()?.dispatched).toBe(false);
      }));
    }
  });

  it("preserves each queued workflow's invocation and mutation context after another request finishes", async () => {
    mockedExistsSync.mockReturnValue(true);
    let release = () => {};
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let firstContext: unknown, secondContext: unknown;
    const first = withInvocationContext({}, () => runWithUndoTracking(true, () => {
      firstContext = currentInvocation();
      return withBridgeWorkflow({ tempDir: "/tmp/test-bridge" }, async () => { await blocked; });
    }));
    const second = withInvocationContext({}, () => runWithUndoTracking(false, () => {
      secondContext = currentInvocation();
      return withBridgeWorkflow({ tempDir: "/tmp/test-bridge" }, async () => {
        expect(currentInvocation()).toBe(secondContext);
        expect(currentInvocation()).not.toBe(firstContext);
        expect(undoTrackingEnabled()).toBe(false);
      });
    }));
    release();
    await Promise.all([first, second]);
  });

  it("creates temp directory if it does not exist", async () => {
    let dirCreated = false;
    mockedExistsSync.mockImplementation((path) => {
      const p = String(path);
      // The temp dir itself does not exist (until mkdirSync is called)
      if (p === "/tmp/test-bridge" && !dirCreated) return false;
      if (p.includes("res_")) return true; // response exists immediately
      return true;
    });
    mockedMkdirSync.mockImplementation(() => {
      dirCreated = true;
      return undefined;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"ok":true}}');

    const promise = sendCommand("test script", { tempDir: "/tmp/test-bridge" });
    await vi.advanceTimersByTimeAsync(200);
    await promise;

    expect(mockedMkdirSync).toHaveBeenCalledWith("/tmp/test-bridge", {
      recursive: true,
      mode: 0o700,
    });
  });

  // Security: the bridge temp dir sits at a predictable, world-accessible path, and the
  // CEP panel executes any cmd_*.jsx it finds there. On shared machines that dir must be
  // ours and private. See the ensureDir hardening.
  it("refuses to use an existing temp dir owned by another user", async () => {
    if (typeof process.getuid !== "function") return; // POSIX-only guard
    mockedExistsSync.mockReturnValue(true); // dir already exists
    mockedLstatSync.mockReturnValueOnce({
      uid: process.getuid!() + 1, // someone else owns it
      mode: 0o700,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof statSync>);

    await expect(sendCommand("var x = 1;", { tempDir: "/tmp/evil-bridge" })).rejects.toThrow(
      /owned by uid .* not this user/
    );
  });

  it("clamps a group/world-accessible existing temp dir back to 0700", async () => {
    if (typeof process.getuid !== "function") return;
    mockedExistsSync.mockImplementation((p) => (String(p).includes("res_") ? true : true));
    mockedLstatSync
      .mockReturnValueOnce({
      uid: process.getuid!(),
      mode: 0o755, // ours, but world-readable
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>)
      .mockReturnValueOnce({
        uid: process.getuid!(),
        mode: 0o700,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof lstatSync>);
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{}}');

    const promise = sendCommand("var x = 1;", { tempDir: "/tmp/test-bridge" });
    await vi.advanceTimersByTimeAsync(200);
    await promise;

    expect(mockedChmodSync).toHaveBeenCalledWith("/tmp/test-bridge", 0o700);
  });

  it("refuses an existing temp dir that was writable by other users", async () => {
    if (typeof process.getuid !== "function") return;
    mockedExistsSync.mockReturnValue(true);
    mockedLstatSync.mockReturnValueOnce({
      uid: process.getuid!(),
      mode: 0o777,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);

    await expect(sendCommand("var x = 1;", { tempDir: "/tmp/unsafe-bridge" }))
      .rejects.toThrow(/was writable by other users/i);
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it("validates preexisting POSIX write permissions independent of the test host", () => {
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync.mockReturnValueOnce({
      uid: 1000,
      mode: 0o777,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);

    expect(() => ensurePrivateBridgeDirectory("/tmp/unsafe-bridge", "linux", 1000))
      .toThrow(/was writable by other users/i);
  });

  it("refuses a Windows directory with an untrusted effective writer", () => {
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync.mockReturnValueOnce({
      uid: 0,
      mode: 0,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\shared\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [{ sid: "S-1-5-21-2000", isInherited: false }],
      }),
    )).toThrow(/write access to untrusted identities/i);
  });

  it("refuses a Windows path with a replaceable ancestor", () => {
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync.mockReturnValueOnce({
      uid: 0,
      mode: 0,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\shared\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [],
        unsafeAncestorEntries: [{
          sid: "S-1-5-21-2000",
          path: "C:\\shared",
          reason: "replacement_rights",
        }],
      }),
    )).toThrow(/replaceable ancestor.*C:\\shared/i);
  });

  function mockWindowsDirectoryStatus(): void {
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync.mockReturnValueOnce({
      uid: 0,
      mode: 0,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);
  }

  it("refuses the bridge directory with a specific message when ACL inspection times out", () => {
    mockWindowsDirectoryStatus();
    const inspect = vi.fn(() => {
      throw Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
    });

    expect(() => ensurePrivateBridgeDirectory("C:\\private\\premiere-mcp-bridge", "win32", undefined, inspect))
      .toThrow(/Windows ACL check timed out.*security software/i);
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("lists every unsafe Windows ancestor with its reason and SID", () => {
    mockWindowsDirectoryStatus();

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\link\\shared\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [],
        unsafeAncestorEntries: [
          { sid: "S-1-5-21-2000", path: "C:\\shared", reason: "replacement_rights" },
          { sid: "", path: "C:\\link", reason: "reparse_point" },
        ],
      }),
    )).toThrow(
      "Bridge path has a replaceable ancestor C:\\shared (replacement_rights: S-1-5-21-2000); " +
        "C:\\link (reparse_point: none).",
    );
  });

  it("ignores Windows capability and app-container SIDs inherited on AppData", () => {
    mockWindowsDirectoryStatus();

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\Users\\editor\\AppData\\Local\\Temp\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [
          { sid: "S-1-15-3-3557520199-3666692283-3112367039", isInherited: true },
          { sid: "s-1-15-2-1", isInherited: true },
        ],
        unsafeAncestorEntries: [{
          sid: "S-1-15-3-3557520199-3666692283-3112367039",
          path: "C:\\Users\\editor\\AppData",
          reason: "replacement_rights",
        }],
      }),
    )).not.toThrow();
  });

  it("still refuses account SIDs listed beside a capability SID", () => {
    mockWindowsDirectoryStatus();

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\Temp\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [
          { sid: "S-1-15-3-1", isInherited: true },
          { sid: "S-1-5-21-2000", isInherited: true },
        ],
      }),
    )).toThrow("Bridge temp dir C:\\Temp\\premiere-mcp-bridge grants write access to untrusted identities (S-1-5-21-2000).");
  });

  it("still refuses an ancestor owned by a capability SID", () => {
    mockWindowsDirectoryStatus();

    expect(() => ensurePrivateBridgeDirectory(
      "C:\\odd\\premiere-mcp-bridge",
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [],
        unsafeAncestorEntries: [{ sid: "S-1-15-3-1", path: "C:\\odd", reason: "owner" }],
      }),
    )).toThrow("Bridge path has a replaceable ancestor C:\\odd (owner: S-1-15-3-1).");
  });

  it("recognizes only S-1-15-* SIDs as Windows capability SIDs", () => {
    expect(isWindowsCapabilitySid("S-1-15-3-1024-1")).toBe(true);
    expect(isWindowsCapabilitySid("S-1-15-2-1")).toBe(true);
    expect(isWindowsCapabilitySid("S-1-5-21-2000")).toBe(false);
    expect(isWindowsCapabilitySid("S-1-150-1")).toBe(false);
    expect(isWindowsCapabilitySid("")).toBe(false);
    expect(isWindowsCapabilitySid(undefined)).toBe(false);
  });

  it("refuses a POSIX path beneath an untrusted replaceable parent", () => {
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync
      .mockReturnValueOnce({
        uid: 1000,
        mode: 0o700,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof lstatSync>)
      .mockReturnValueOnce({
        uid: 0,
        mode: 0o777,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      } as unknown as ReturnType<typeof lstatSync>);

    expect(() => ensurePrivateBridgeDirectory("/shared/premiere-mcp-bridge", "linux", 1000))
      .toThrow(/replaceable ancestor.*\/shared/i);
  });

  it("refuses commands staged during new Windows directory ACL initialization", () => {
    const directory = "C:\\Users\\editor\\Temp\\premiere-mcp-bridge";
    mockedMkdirSync.mockReturnValue(directory);
    mockedLstatSync.mockReturnValueOnce({
      uid: 0,
      mode: 0,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    } as unknown as ReturnType<typeof lstatSync>);
    mockedReaddirSync.mockReturnValue(["cmd_attacker.jsx"] as never);

    expect(() => ensurePrivateBridgeDirectory(
      directory,
      "win32",
      undefined,
      () => ({
        ownerSid: "S-1-5-21-1000",
        currentUserSid: "S-1-5-21-1000",
        unsafeWriteAces: [],
      }),
    )).toThrow(/unexpected contents appeared during creation/i);
  });

  it("refuses a symbolic-link temp dir before publishing commands", async () => {
    mockedExistsSync.mockReturnValue(true);
    mockedLstatSync.mockReturnValueOnce({
      uid: myUid,
      mode: 0o700,
      isDirectory: () => true,
      isSymbolicLink: () => true,
    } as unknown as ReturnType<typeof lstatSync>);

    await expect(sendCommand("var x = 1;", { tempDir: "/tmp/link-bridge" }))
      .rejects.toThrow(/symbolic link/i);
    expect(mockedWriteFileSync).not.toHaveBeenCalled();
  });

  it("atomically publishes a complete command file as .jsx", async () => {
    mockedExistsSync.mockImplementation((path) => {
      if (String(path).includes("res_")) return true;
      return true;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{}}');

    const promise = sendCommand("var x = 1;", { tempDir: "/tmp/test-bridge" });
    await vi.advanceTimersByTimeAsync(200);
    await promise;

    const writeCall = mockedWriteFileSync.mock.calls.find(([path]) => String(typeof path === "number" ? descriptorPaths.get(path) : path).endsWith(".jsx.staged"));
    expect(writeCall).toBeDefined();
    expect(descriptorPaths.get(writeCall![0] as number)).toMatch(/cmd_.*\.jsx\.staged$/);
    const publishedPath = mockedRenameSync.mock.calls[0]?.[1];
    expect(String(publishedPath)).toMatch(/cmd_.*\.jsx$/);
    // command = one-line helpers bootstrap, then the script itself
    const content = String(writeCall?.[1]);
    expect(content.endsWith("\nvar x = 1;")).toBe(true);
    expect(content.replaceAll("\\\\", "/")).toContain('$.evalFile("/tmp/test-bridge/helpers_');
    expect(writeCall?.[2]).toBe("utf-8");
    expect(mockedOpenSync).toHaveBeenCalledWith(descriptorPaths.get(writeCall![0] as number), "wx", 0o600);
  });

  it("names a headless-routed command so its reply file matches", async () => {
    mockedExistsSync.mockImplementation(() => true);
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"closed":true}}');

    const promise = sendCommand("var x = 1;", { tempDir: "/tmp/test-bridge", hostEngine: "headless" });
    await vi.advanceTimersByTimeAsync(200);
    await expect(promise).resolves.toMatchObject({ success: true, data: { closed: true } });

    const publishedPath = String(mockedRenameSync.mock.calls[0]?.[1]);
    expect(publishedPath).toMatch(/cmd_[0-9a-f-]{36}\.headless\.jsx$/);
    const id = publishedPath.replace(/.*cmd_/, "").replace(/\.jsx$/, "");
    expect(mockedReadFileSync.mock.calls.some(([path]) => String(path).endsWith(`res_${id}.json`))).toBe(true);
  });

  it("returns parsed JSON response", async () => {
    mockedExistsSync.mockImplementation((path) => {
      if (String(path).includes("res_")) return true;
      return true;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"version":"24.0"}}');

    const promise = sendCommand("test", { tempDir: "/tmp/test-bridge" });
    await vi.advanceTimersByTimeAsync(200);
    const result = await promise;

    expect(result).toEqual({ success: true, data: { version: "24.0" } });
  });

  it("rejects an oversized bridge response before reading it into memory", async () => {
    mockedExistsSync.mockReturnValue(true);
    mockedStatSync.mockReturnValue({
      uid: myUid,
      mode: 0o700,
      size: MAX_BRIDGE_RESPONSE_BYTES + 1,
    } as unknown as ReturnType<typeof statSync>);

    await expect(sendCommand("test", { tempDir: "/tmp/test-bridge" })).resolves.toEqual({
      success: false,
      error: `Bridge response exceeds the ${MAX_BRIDGE_RESPONSE_BYTES}-byte limit`,
    });
    expect(mockedReadFileSync).not.toHaveBeenCalled();
  });

  it("creates command files with private permissions and exclusive ownership", async () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue('{"success":true}');
    await sendCommand("test", { tempDir: "/tmp/test-bridge" });
    const commands = mockedWriteFileSync.mock.calls.filter(([path]) => String(typeof path === "number" ? descriptorPaths.get(path) : path).endsWith(".jsx.staged"));
    expect(commands).toHaveLength(1);
    expect(mockedOpenSync).toHaveBeenCalledWith(descriptorPaths.get(commands[0][0] as number), "wx", 0o600);
    expect(mockedCloseSync).toHaveBeenCalledWith(commands[0][0]);
  });

  it.each([sendCommand, sendRawCommand])("cleans an owned partial command stage after a write error and allows retry", async (send) => {
    mockedExistsSync.mockReturnValue(true);
    mockedWriteFileSync.mockImplementationOnce(() => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
    await expect(send("test", { tempDir: "/tmp/test-bridge" })).rejects.toThrow("disk full");
    const stage = String(mockedOpenSync.mock.calls[0]?.[0] ?? mockedWriteFileSync.mock.calls[0]?.[0]);
    expect(stage).toMatch(/cmd_.*\.jsx\.staged$/);
    expect(mockedUnlinkSync).toHaveBeenCalledExactlyOnceWith(stage);
    expect(mockedRenameSync).not.toHaveBeenCalled();
    expect(mockedCloseSync).toHaveBeenCalledExactlyOnceWith(mockedOpenSync.mock.results[0].value);
    mockedReadFileSync.mockReturnValue('{"success":true}');
    await expect(send("retry", { tempDir: "/tmp/test-bridge" })).resolves.toMatchObject({ success: true });
  });

  it.each([sendCommand, sendRawCommand])("preserves unowned files after exclusive staging creation fails", async (send) => {
    mockedExistsSync.mockReturnValue(true);
    mockedOpenSync.mockImplementation(() => { throw Object.assign(new Error("staging collision"), { code: "EEXIST" }); });
    await expect(send("test", { tempDir: "/tmp/test-bridge" })).rejects.toThrow("staging collision");
    expect(mockedRenameSync).not.toHaveBeenCalled();
    expect(mockedUnlinkSync).not.toHaveBeenCalled();
  });

  it.each([sendCommand, sendRawCommand])("preserves a racing helper collision and unrelated command files", async (send) => {
    mockedExistsSync.mockImplementation((path) => !String(path).includes("helpers_"));
    mockedOpenSync.mockImplementation(() => { throw Object.assign(new Error("helper collision"), { code: "EEXIST" }); });
    await expect(send("test", { tempDir: "/tmp/test-bridge" })).rejects.toThrow("helper collision");
    expect(mockedRenameSync).not.toHaveBeenCalled();
    expect(mockedUnlinkSync).not.toHaveBeenCalled();
  });

  it.each([sendCommand, sendRawCommand])("removes an owned partially written helper so a later command can recreate it", async (send) => {
    let helperExists = false;
    const open = mockedOpenSync.getMockImplementation()!;
    mockedOpenSync.mockImplementation((...args) => {
      const descriptor = open(...args);
      if (String(args[0]).includes("helpers_")) helperExists = true;
      return descriptor;
    });
    mockedExistsSync.mockImplementation((path) => String(path).includes("helpers_") ? helperExists : true);
    mockedWriteFileSync.mockImplementationOnce(() => { throw new Error("helper disk full"); });
    mockedUnlinkSync.mockImplementation((path) => { if (String(path).includes("helpers_")) helperExists = false; });
    await expect(send("test", { tempDir: "/tmp/test-bridge" })).rejects.toThrow("helper disk full");
    const helperPath = mockedOpenSync.mock.calls[0][0];
    expect(String(helperPath)).toContain("helpers_");
    expect(mockedUnlinkSync).toHaveBeenCalledExactlyOnceWith(helperPath);
    expect(mockedCloseSync).toHaveBeenCalledOnce();
    expect(mockedRenameSync).not.toHaveBeenCalled();
    mockedReadFileSync.mockReturnValue('{"success":true}');
    await expect(send("retry", { tempDir: "/tmp/test-bridge" })).resolves.toMatchObject({ success: true });
    expect(mockedOpenSync.mock.calls.filter(([path]) => String(path) === String(helperPath))).toHaveLength(2);
  });

  it("uses distinct cryptographic IDs for concurrently-created command files", async () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue('{"success":true}');

    await Promise.all([
      sendCommand("first", { tempDir: "/tmp/test-bridge" }),
      sendCommand("second", { tempDir: "/tmp/test-bridge" }),
    ]);

    const publishedPaths = mockedRenameSync.mock.calls.map(([, target]) => String(target));
    expect(publishedPaths).toHaveLength(2);
    expect(new Set(publishedPaths).size).toBe(2);
    expect(publishedPaths.every((path) => /cmd_[0-9a-f-]{36}\.jsx$/.test(path))).toBe(true);
  });

  it("attempts event-driven response watching before using the polling fallback", async () => {
    mockedExistsSync.mockImplementation((path) => String(path).includes("res_"));
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{}}');

    const promise = sendCommand("test", { tempDir: "/tmp/test-bridge" });
    await vi.advanceTimersByTimeAsync(100);
    await promise;

    expect(mockedWatch).toHaveBeenCalledWith(
      dirname(join("/tmp/test-bridge", "response.json")),
      { persistent: false },
      expect.any(Function),
    );
  });

  it("resolves immediately when the watcher reports the response file", async () => {
    let responseExists = false;
    let onChange: ((event: string, filename: string) => void) | undefined;
    const fakeWatcher = { on: vi.fn().mockReturnThis(), close: vi.fn() };
    mockedWatch.mockImplementationOnce(((_path, _options, listener) => {
      onChange = listener as (event: string, filename: string) => void;
      return fakeWatcher;
    }) as typeof watch);
    mockedExistsSync.mockImplementation((path) =>
      String(path).includes("res_") ? responseExists : true,
    );
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"eventDriven":true}}');

    const promise = sendCommand("test", { tempDir: "/tmp/test-bridge" });
    const responsePath = mockedWatch.mock.calls[0]?.[0];
    expect(responsePath).toBeDefined();
    responseExists = true;
    const commandPath = String(mockedRenameSync.mock.calls[0]?.[1]);
    const responseName = commandPath.replace(/.*[\\/]+cmd_/, "res_").replace(/\.jsx$/, ".json");
    onChange?.("rename", responseName);

    await expect(promise).resolves.toEqual({ success: true, data: { eventDriven: true } });
    expect(fakeWatcher.close).toHaveBeenCalled();
  });

  it("serializes concurrent bridge commands before they reach CEP", async () => {
    const readyResponses = new Set<string>();
    let onChange: ((event: string, filename: string) => void) | undefined;
    const fakeWatcher = { on: vi.fn().mockReturnThis(), close: vi.fn() };
    mockedWatch.mockImplementation(((_path, _options, listener) => {
      onChange = listener as (event: string, filename: string) => void;
      return fakeWatcher;
    }) as typeof watch);
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      return value.includes("res_") ? readyResponses.has(value) : true;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{"shared":true}}');

    const pending = [
      sendCommand("first", { tempDir: "/tmp/shared-watch-bridge" }),
      sendCommand("second", { tempDir: "/tmp/shared-watch-bridge" }),
    ];
    expect(mockedWatch).toHaveBeenCalledTimes(1);
    expect(mockedRenameSync).toHaveBeenCalledTimes(1);

    const signalResponse = (commandPath: unknown) => {
      const responsePath = String(commandPath)
        .replace(/cmd_/, "res_")
        .replace(/\.jsx$/, ".json");
      readyResponses.add(responsePath);
      onChange?.("rename", responsePath.split(/[\\/]/).pop()!);
    };
    signalResponse(mockedRenameSync.mock.calls[0]?.[1]);
    await expect(pending[0]).resolves.toEqual({ success: true, data: { shared: true } });

    await vi.advanceTimersByTimeAsync(0);
    expect(mockedRenameSync).toHaveBeenCalledTimes(2);
    expect(mockedWatch).toHaveBeenCalledTimes(2);
    signalResponse(mockedRenameSync.mock.calls[1]?.[1]);

    await expect(pending[1]).resolves.toEqual({ success: true, data: { shared: true } });
    expect(fakeWatcher.close).toHaveBeenCalledTimes(2);
  });

  it("fails fast when a bridge directory already has the bounded command backlog", async () => {
    mockedExistsSync.mockImplementation((path) => !String(path).includes("res_"));
    const commands = Array.from({ length: 34 }, (_, index) => sendCommand(`queued-${index}`, {
      tempDir: "/tmp/queue-capacity-bridge",
    }));

    await expect(commands[33]).resolves.toEqual({
      success: false,
      error: "Bridge command queue is full (32 waiting); retry after an active command finishes",
    });
  });

  it("keeps polling a malformed response without resending the command", async () => {
    mockedExistsSync.mockImplementation((path) => {
      if (String(path).includes("res_")) return true;
      if (String(path).includes("busy_")) return false;
      return true;
    });
    mockedReadFileSync.mockReturnValue("not valid json{{{");

    const promise = sendCommand("test", { tempDir: "/tmp/test-bridge", timeoutMs: 500 });
    await vi.advanceTimersByTimeAsync(700);
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.error).toContain("Failed to parse response");
    expect(mockedRenameSync).toHaveBeenCalledTimes(1);
  });

  it("returns timeout error when response file never appears", async () => {
    mockedExistsSync.mockReturnValue(false);

    const promise = sendCommand("test", {
      tempDir: "/tmp/test-bridge",
      timeoutMs: 500,
    });

    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result.success).toBe(false);
    expect(result.error).toContain("timed out");
    expect(result.error).toContain("MCP connector panel running in Premiere Pro");
  });

  it("reports unknown mutation state when an edit times out with a stuck busy marker", async () => {
    mockedExistsSync.mockImplementation((path) => String(path).includes("busy_"));
    mockedStatSync.mockImplementation((path) => String(path).includes("busy_")
      ? ({ mtimeMs: 0 } as unknown as ReturnType<typeof statSync>)
      : ({ uid: myUid, mode: 0o700 } as unknown as ReturnType<typeof statSync>));

    const promise = sendCommand("edit script", { tempDir: "/tmp/test-bridge", timeoutMs: 50, mutationOnTimeout: true });
    await vi.advanceTimersByTimeAsync(100);
    const result = await promise;

    expect(result).toMatchObject({
      success: false,
      data: { mutationOutcome: "unknown", timelineChanged: null },
    });
    expect(result.error).toContain("timeline state is unknown");
    expect(result.error).toContain("inspect the timeline");
  });

  it("explains a queued command behind a fresh busy operation and proves mutating request was not applied", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      if (value.includes("res_") || value.includes("bridge-heartbeat")) return false;
      if (value.includes("busy_previous.json")) return true;
      if (value.includes("busy_")) return false;
      return true; // the cmd file remains unclaimed while the earlier command owns the panel
    });
    mockedReaddirSync.mockReturnValue(["busy_previous.json"] as never);
    mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_previous.json")
      ? { uid: myUid, mode: 0o600, mtimeMs: Date.now() - 1000 }
      : { uid: myUid, mode: 0o700 }) as unknown as typeof statSync);

    const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", timeoutMs: 500, mutating: true });
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result).toMatchObject({
      success: false,
      error: "Premiere is busy or blocked by an earlier command (for example an export or a dialog). This command was not run; retry when Premiere is responsive. Call get_bridge_telemetry (read-only; it sends no command) and read its blocking.state to see whether a dialog is blocking Premiere before you retry.",
      data: { mutationOutcome: "not_applied", timelineChanged: false },
    });
  });

  it("cancels an unclaimed command behind a stale busy marker still within the hard cap", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      if (value.includes("res_") || value.includes("bridge-heartbeat")) return false;
      if (value.includes("busy_previous.json")) return true;
      if (value.includes("busy_")) return false;
      return true;
    });
    mockedReaddirSync.mockReturnValue(["busy_previous.json"] as never);
    mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_previous.json")
      ? { uid: myUid, mode: 0o600, mtimeMs: Date.now() - 30_000 }
      : { uid: myUid, mode: 0o700 }) as unknown as typeof statSync);

    const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", timeoutMs: 500, mutating: true });
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result).toMatchObject({
      success: false,
      error: "Premiere is busy or blocked by an earlier command (for example an export or a dialog). This command was not run; retry when Premiere is responsive. Call get_bridge_telemetry (read-only; it sends no command) and read its blocking.state to see whether a dialog is blocking Premiere before you retry.",
      data: { mutationOutcome: "not_applied", timelineChanged: false },
    });
    expect(mockedRenameSync).toHaveBeenCalledWith(expect.stringMatching(/cmd_.*\.jsx$/), expect.stringMatching(/cmd_.*\.jsx\.cancelled$/));
  });

  it("cancels an unclaimed command when the connector heartbeat was recently alive", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      if (value.includes("res_") || value.includes("busy_")) return false;
      if (value.includes("bridge-heartbeat")) return true;
      return true;
    });
    mockedReadFileSync.mockReturnValue('{"protocolVersion":1,"state":"running"}');
    mockedReaddirSync.mockReturnValue([]);
    mockedStatSync.mockReturnValue({ uid: myUid, mode: 0o700, mtimeMs: Date.now() } as unknown as ReturnType<typeof statSync>);

    const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", timeoutMs: 500, mutating: true });
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result).toMatchObject({
      success: false,
      error: "Premiere is busy or blocked by an earlier command (for example an export or a dialog). This command was not run; retry when Premiere is responsive. Call get_bridge_telemetry (read-only; it sends no command) and read its blocking.state to see whether a dialog is blocking Premiere before you retry.",
      data: { mutationOutcome: "not_applied", timelineChanged: false },
    });
  });

  it("reports unknown mutation state after Premiere accepted a command but its busy marker stopped", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      if (value.includes("res_")) return false;
      if (value.includes("busy_")) return true;
      return true;
    });
    mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_")
      ? { uid: myUid, mode: 0o600, mtimeMs: 0 }
      : { uid: myUid, mode: 0o700 }) as unknown as typeof statSync);

    const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", timeoutMs: 500, mutating: true });
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "unknown", timelineChanged: null } });
    expect(result.error).toContain("outcome is unknown");
    expect(result.error).toContain("inspect Premiere Pro before retrying");
  });

  it("does not claim not_applied if CEP wins the atomic command-claim race", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => {
      const value = String(path);
      if (value.includes("res_")) return false;
      if (value.includes("busy_previous.json")) return true;
      if (value.includes("busy_")) return false;
      return true;
    });
    mockedReaddirSync.mockReturnValue(["busy_previous.json"] as never);
    mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_previous.json")
      ? { uid: myUid, mode: 0o600, mtimeMs: Date.now() - 1000 }
      : { uid: myUid, mode: 0o700 }) as unknown as typeof statSync);
    mockedRenameSync.mockImplementation(((source: unknown, target: unknown) => {
      if (String(target).endsWith(".cancelled")) throw new Error("CEP claimed command first");
      return undefined;
    }) as unknown as typeof renameSync);

    const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", timeoutMs: 500, mutating: true });
    await vi.advanceTimersByTimeAsync(600);
    const result = await promise;

    expect(result).toMatchObject({ success: false, data: { mutationOutcome: "unknown", timelineChanged: null } });
    expect(result.error).toContain("claimed this command");
    expect(result.error).not.toContain("safe to retry");
  });

  it("fails health-style commands before publication when a current connector is waiting", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => String(path).includes("bridge-heartbeat"));
    mockedReadFileSync.mockReturnValue('{"protocolVersion":1,"state":"waiting"}');
    mockedStatSync.mockReturnValue({
      uid: myUid,
      mode: 0o700,
      mtimeMs: 9_500,
    } as unknown as ReturnType<typeof statSync>);

    await expect(sendCommand("var health = true;", {
      tempDir: "/tmp/test-bridge",
      failFastOnUnreadyHeartbeat: true,
    })).resolves.toMatchObject({ success: false, error: expect.stringContaining("not running") });
    expect(mockedRenameSync).not.toHaveBeenCalled();
  });

  it("fails health-style commands before publication when a known connector heartbeat is stale", async () => {
    vi.setSystemTime(new Date(10_000));
    mockedExistsSync.mockImplementation((path) => String(path).includes("bridge-heartbeat"));
    mockedReadFileSync.mockReturnValue('{"protocolVersion":1,"state":"running"}');
    mockedStatSync.mockReturnValue({
      uid: myUid,
      mode: 0o700,
      mtimeMs: 1_000,
    } as unknown as ReturnType<typeof statSync>);

    await expect(sendCommand("var health = true;", {
      tempDir: "/tmp/test-bridge",
      failFastOnUnreadyHeartbeat: true,
    })).resolves.toMatchObject({ success: false, error: expect.stringContaining("heartbeat is stale") });
    expect(mockedRenameSync).not.toHaveBeenCalled();
  });

  it("fails at once when a connector that always publishes a heartbeat has none (live: AE tools waited 30 s)", async () => {
    mockedExistsSync.mockImplementation(() => false);

    await expect(sendCommand("var ae = true;", {
      tempDir: "/tmp/test-bridge",
      hostLabel: "After Effects",
      requireHeartbeat: true,
    })).resolves.toMatchObject({ success: false, error: expect.stringContaining("After Effects is not running its MCP connector") });
    expect(mockedRenameSync).not.toHaveBeenCalled();
  });

  it("falls back to normal command delivery when no heartbeat exists", async () => {
    mockedExistsSync.mockImplementation((path) => String(path).includes("res_"));
    mockedReadFileSync.mockReturnValue('{"success":true}');

    await expect(sendCommand("var legacy = true;", {
      tempDir: "/tmp/test-bridge",
      failFastOnUnreadyHeartbeat: true,
    })).resolves.toEqual({ success: true });
    expect(mockedRenameSync).toHaveBeenCalled();
  });

  describe("ordinary commands with a stale connector heartbeat (live: open_project to a closed Premiere waited 30 s and locked recovery)", () => {
    function heartbeat(state: { mtimeMs: number; responds?: boolean; gone?: boolean; partial?: boolean }) {
      mockedExistsSync.mockImplementation((path) => {
        const value = String(path);
        if (value.includes("bridge-heartbeat")) return state.gone !== true;
        if (value.includes("res_")) return state.responds === true;
        return false;
      });
      mockedReadFileSync.mockImplementation((path) => String(path).includes("bridge-heartbeat")
        ? (state.partial ? '{"protocolVersion":1,"sta' : '{"protocolVersion":1,"state":"running"}')
        : '{"success":true,"data":{"opened":true}}');
      mockedStatSync.mockImplementation((path) => ({
        uid: myUid,
        mode: 0o700,
        mtimeMs: String(path).includes("bridge-heartbeat") ? state.mtimeMs : Date.now(),
      }) as unknown as ReturnType<typeof statSync>);
    }

    it("refuses a mutating command unsent after the grace period and never marks recovery", async () => {
      vi.setSystemTime(new Date(100_000));
      heartbeat({ mtimeMs: 50_000 });
      const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", mutating: true });
      await vi.advanceTimersByTimeAsync(4_000);
      expect(mockedRenameSync).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_500);
      const result = await promise;

      expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", timelineChanged: false } });
      expect(result.error).toContain("heartbeat is stale (last seen 55 s ago)");
      expect(result.error).toContain("may be closed");
      expect(result.error).toContain("No command was sent");
      expect(mockedRenameSync).not.toHaveBeenCalled();
      expect(mockedOpenSync).not.toHaveBeenCalled();
      expect(vi.mocked(markHostRecovery)).not.toHaveBeenCalled();
    });

    it("refuses a read without claiming a mutation outcome", async () => {
      vi.setSystemTime(new Date(100_000));
      heartbeat({ mtimeMs: 50_000 });
      const promise = sendCommand("read", { tempDir: "/tmp/test-bridge", mutating: false });
      await vi.advanceTimersByTimeAsync(5_500);
      const result = await promise;
      expect(result).toMatchObject({ success: false, error: expect.stringContaining("heartbeat is stale") });
      expect(result.data).toBeUndefined();
    });

    it("sends the command when the heartbeat refreshes within the grace period", async () => {
      vi.setSystemTime(new Date(100_000));
      const state = { mtimeMs: 90_000, responds: false };
      heartbeat(state);
      const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", mutating: true });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockedRenameSync).not.toHaveBeenCalled();
      state.mtimeMs = Date.now();
      state.responds = true;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({ success: true, data: { opened: true } });
      expect(mockedRenameSync).toHaveBeenCalledWith(expect.stringMatching(/\.staged$/), expect.stringMatching(/cmd_.*\.jsx$/));
    });

    it.each([["removed", { gone: true }], ["half-written", { partial: true }]] as const)(
      "keeps refusing when a stale heartbeat is %s during the recheck (Codex review of #1049)",
      async (_label, change) => {
        vi.setSystemTime(new Date(100_000));
        const state: { mtimeMs: number; responds: boolean; gone?: boolean; partial?: boolean } = { mtimeMs: 50_000, responds: true };
        heartbeat(state);
        const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", mutating: true });
        Object.assign(state, change);
        await vi.advanceTimersByTimeAsync(5_500);
        const result = await promise;
        expect(result).toMatchObject({ success: false, error: expect.stringContaining("heartbeat is stale"), data: { mutationOutcome: "not_applied" } });
        expect(mockedRenameSync).not.toHaveBeenCalled();
        expect(mockedOpenSync).not.toHaveBeenCalled();
      },
    );

    it("sends once a half-written heartbeat is followed by a real refresh", async () => {
      vi.setSystemTime(new Date(100_000));
      const state = { mtimeMs: 50_000, responds: false, partial: false };
      heartbeat(state);
      const promise = sendCommand("mutate", { tempDir: "/tmp/test-bridge", mutating: true });
      state.partial = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(mockedRenameSync).not.toHaveBeenCalled();
      Object.assign(state, { partial: false, mtimeMs: Date.now(), responds: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(promise).resolves.toEqual({ success: true, data: { opened: true } });
    });

    it("bounds the grace period by a shorter command timeout", async () => {
      vi.setSystemTime(new Date(100_000));
      heartbeat({ mtimeMs: 50_000 });
      const promise = sendRawCommand("raw", { tempDir: "/tmp/test-bridge", timeoutMs: 1_000, mutating: true });
      await vi.advanceTimersByTimeAsync(1_300);
      await expect(promise).resolves.toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
      expect(mockedRenameSync).not.toHaveBeenCalled();
    });

    it("never reads the heartbeat for a fresh one and ignores a stale file from an unknown protocol", async () => {
      vi.setSystemTime(new Date(100_000));
      heartbeat({ mtimeMs: 99_500, responds: true });
      await expect(sendCommand("fresh", { tempDir: "/tmp/test-bridge" })).resolves.toMatchObject({ success: true });
      expect(mockedReadFileSync).not.toHaveBeenCalledWith(expect.stringContaining("bridge-heartbeat"), expect.anything());

      vi.clearAllMocks();
      heartbeat({ mtimeMs: 50_000, responds: true });
      mockedReadFileSync.mockImplementation((path) => String(path).includes("bridge-heartbeat")
        ? '{"state":"running"}'
        : '{"success":true}');
      await expect(sendCommand("legacy", { tempDir: "/tmp/test-bridge" })).resolves.toEqual({ success: true });
    });
  });

  it("cleans up command and response files after success", async () => {
    let responseExists = false;
    mockedExistsSync.mockImplementation((path) => {
      if (String(path).includes("res_")) return responseExists;
      return true;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{}}');

    const promise = sendCommand("test", { tempDir: "/tmp/test-bridge" });
    responseExists = true;
    await vi.advanceTimersByTimeAsync(200);
    await promise;

    // unlinkSync should be called for both cmd and res files
    expect(mockedUnlinkSync).toHaveBeenCalled();
  });

  it("rejects scripts containing eval()", async () => {
    await expect(
      sendCommand('eval("dangerous")', { tempDir: "/tmp/test-bridge" })
    ).rejects.toThrow("blocked pattern");
  });

  it("rejects scripts containing new Function()", async () => {
    await expect(
      sendCommand('new Function("code")', { tempDir: "/tmp/test-bridge" })
    ).rejects.toThrow("blocked pattern");
  });

  it("rejects scripts containing System.callSystem()", async () => {
    await expect(
      sendCommand('System.callSystem("rm -rf /")', {
        tempDir: "/tmp/test-bridge",
      })
    ).rejects.toThrow("blocked pattern");
  });

  it("rejects scripts exceeding 500KB", async () => {
    const largeScript = "x".repeat(501 * 1024);
    await expect(
      sendCommand(largeScript, { tempDir: "/tmp/test-bridge" })
    ).rejects.toThrow("500KB size limit");
  });

  describe("host heartbeats", () => {
    let finished = false;
    let busyPresent = true;
    beforeEach(() => {
      finished = false;
      busyPresent = true;
      vi.setSystemTime(new Date(100_000));
      mockedExistsSync.mockImplementation((path) => {
        const value = String(path);
        if (value.endsWith("bridge-heartbeat.json")) return false;
        if (value.includes("res_")) return finished;
        if (value.includes("busy_")) return busyPresent;
        return true;
      });
      // The panel refreshes its busy marker every ~2 s while evalScript runs.
      mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_")
        ? { uid: myUid, mode: 0o600, mtimeMs: Date.now() - 1_000, size: 10 }
        : { uid: myUid, mode: 0o700, size: 40 }) as unknown as typeof statSync);
      mockedReadFileSync.mockReturnValue('{"success":true,"data":{"rendered":true}}');
    });

    it("emits periodic progress heartbeats while a fresh busy marker shows the command is still running", async () => {
      const notify = vi.fn().mockResolvedValue(undefined);
      const promise = withInvocationContext({ progressToken: "render-1", notify }, () =>
        sendCommand("render()", { tempDir: "/tmp/test-bridge", timeoutMs: 600_000 }));
      await vi.advanceTimersByTimeAsync(9_000);
      expect(notify).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(notify).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(notify).toHaveBeenCalledTimes(3);
      const params = notify.mock.calls.map(([notification]) => notification.params);
      expect(params[0]).toMatchObject({ progressToken: "render-1", message: expect.stringMatching(/Host still working \(1\d s elapsed\); outcome unverified\./) });
      expect(params.every((entry) => entry.total === undefined)).toBe(true);
      expect(params[1].progress).toBeGreaterThan(params[0].progress);
      expect(params[2].progress).toBeGreaterThan(params[1].progress);
      expect(params[2].progress).toBeLessThan(1);
      finished = true;
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toMatchObject({ success: true, data: { rendered: true } });
      const count = notify.mock.calls.length;
      await vi.advanceTimersByTimeAsync(30_000);
      expect(notify).toHaveBeenCalledTimes(count);
    });

    it("is a no-op without a progress token", async () => {
      const notify = vi.fn().mockResolvedValue(undefined);
      const promise = withInvocationContext({ notify }, () =>
        sendCommand("render()", { tempDir: "/tmp/test-bridge", timeoutMs: 600_000 }));
      await vi.advanceTimersByTimeAsync(35_000);
      finished = true;
      await vi.advanceTimersByTimeAsync(500);
      await promise;
      expect(notify).not.toHaveBeenCalled();
    });

    it("sends no heartbeat while the command has no live busy marker (queued, stuck, or gone)", async () => {
      busyPresent = false;
      const notify = vi.fn().mockResolvedValue(undefined);
      const promise = withInvocationContext({ progressToken: 7, notify }, () =>
        sendCommand("render()", { tempDir: "/tmp/test-bridge", timeoutMs: 600_000 }));
      await vi.advanceTimersByTimeAsync(25_000);
      expect(notify).not.toHaveBeenCalled();
      busyPresent = true;
      mockedStatSync.mockImplementation(((path: unknown) => String(path).includes("busy_")
        ? { uid: myUid, mode: 0o600, mtimeMs: Date.now() - 60_000, size: 10 }
        : { uid: myUid, mode: 0o700, size: 40 }) as unknown as typeof statSync);
      await vi.advanceTimersByTimeAsync(25_000);
      expect(notify).not.toHaveBeenCalled();
      finished = true;
      await vi.advanceTimersByTimeAsync(500);
      await promise;
    });

    it("keeps heartbeats on the invoking request's progress token and survives a failed notification", async () => {
      const notify = vi.fn().mockRejectedValue(new Error("client gone"));
      const promise = withInvocationContext({ progressToken: "mine", notify }, () =>
        sendCommand("render()", { tempDir: "/tmp/test-bridge", timeoutMs: 600_000 }));
      await vi.advanceTimersByTimeAsync(21_000);
      expect(notify).toHaveBeenCalledTimes(2);
      expect(notify.mock.calls.every(([notification]) => notification.params.progressToken === "mine")).toBe(true);
      finished = true;
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toMatchObject({ success: true });
    });
  });
});

describe("getBridgeLiveness", () => {
  it("reports fresh, stale, and unknown states without exposing heartbeat contents", () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReadFileSync.mockReturnValue('{"protocolVersion":1,"state":"running"}');
    mockedStatSync.mockReturnValue({ mtimeMs: 9_000 } as ReturnType<typeof statSync>);
    expect(getBridgeLiveness({ tempDir: "/tmp/test-bridge" }, 10_000)).toEqual({
      state: "running",
      ageMs: 1_000,
    });

    mockedStatSync.mockReturnValue({ mtimeMs: 1_000 } as ReturnType<typeof statSync>);
    expect(getBridgeLiveness({ tempDir: "/tmp/test-bridge" }, 10_000)).toEqual({
      state: "stale",
      ageMs: 9_000,
    });

    mockedReadFileSync.mockReturnValue('{"state":"running"}');
    expect(getBridgeLiveness({ tempDir: "/tmp/test-bridge" }, 10_000)).toEqual({
      state: "unknown",
      ageMs: null,
    });

    // This module-level fs mock is shared with the following raw-command
    // suite, which exercises the POSIX ownership guard.
    mockedStatSync.mockReturnValue({
      uid: myUid,
      mode: 0o700,
      mtimeMs: Date.now(),
    } as unknown as ReturnType<typeof statSync>);
  });
});

describe("sendRawCommand", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("allows eval() in raw commands", async () => {
    mockedExistsSync.mockImplementation((path) => {
      if (String(path).includes("res_")) return true;
      return true;
    });
    mockedReadFileSync.mockReturnValue('{"success":true,"data":{}}');

    const promise = sendRawCommand('eval("1+1")', {
      tempDir: "/tmp/test-bridge",
    });
    await vi.advanceTimersByTimeAsync(200);
    const result = await promise;

    expect(result.success).toBe(true);
  });

  it("still enforces size limit on raw commands", async () => {
    const largeScript = "x".repeat(501 * 1024);
    await expect(
      sendRawCommand(largeScript, { tempDir: "/tmp/test-bridge" })
    ).rejects.toThrow("500KB size limit");
  });
});

describe("cleanupTempDir", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("removes cmd_ and res_ files", () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReaddirSync.mockReturnValue([
      "cmd_123.jsx" as any,
      "cmd_124.jsx.staged" as any,
      "res_123.json" as any,
      "other_file.txt" as any,
    ]);

    cleanupTempDir({ tempDir: "/tmp/test-bridge" });

    // Should unlink cmd_ and res_ files but not other_file.txt
    const unlinkCalls = mockedUnlinkSync.mock.calls.map((c) => String(c[0]));
    expect(unlinkCalls).toContainEqual(
      join("/tmp/test-bridge", "cmd_123.jsx")
    );
    expect(unlinkCalls).toContainEqual(
      join("/tmp/test-bridge", "res_123.json")
    );
    expect(unlinkCalls).toContainEqual(
      join("/tmp/test-bridge", "cmd_124.jsx.staged")
    );
    expect(unlinkCalls).not.toContainEqual(
      join("/tmp/test-bridge", "other_file.txt")
    );
  });

  it("does nothing if temp dir does not exist", () => {
    mockedExistsSync.mockReturnValue(false);
    cleanupTempDir({ tempDir: "/tmp/nonexistent" });
    expect(mockedReaddirSync).not.toHaveBeenCalled();
  });

  it("refuses a symbolic-link bridge directory before deleting protocol files", () => {
    mockedExistsSync.mockReturnValue(true);
    mockedMkdirSync.mockReturnValue(undefined);
    mockedLstatSync.mockReturnValueOnce({
      uid: myUid,
      mode: 0o700,
      isDirectory: () => true,
      isSymbolicLink: () => true,
    } as unknown as ReturnType<typeof lstatSync>);

    expect(() => cleanupTempDir({ tempDir: "/tmp/link-bridge" }))
      .toThrow(/symbolic link/i);
    expect(mockedReaddirSync).not.toHaveBeenCalled();
    expect(mockedUnlinkSync).not.toHaveBeenCalled();
  });

  it("handles errors gracefully", () => {
    mockedExistsSync.mockReturnValue(true);
    mockedReaddirSync.mockImplementation(() => {
      throw new Error("permission denied");
    });

    // Should not throw
    expect(() => cleanupTempDir({ tempDir: "/tmp/test-bridge" })).not.toThrow();
  });
});
