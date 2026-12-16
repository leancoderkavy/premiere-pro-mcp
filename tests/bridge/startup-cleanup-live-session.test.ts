import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDir, sendCommand } from "../../src/bridge/file-bridge.js";
import { hostLeaseMayBeHeld } from "../../src/bridge/host-lease.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "../helpers/temp-dir.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), readdirSync: vi.fn(actual.readdirSync) };
});

afterAll(cleanupTempDirs);

const PROTOCOL_FILES = ["cmd_a.jsx", "cmd_a.jsx.staged", "res_a.json", "busy_a.json"];
let directory: string;
const lock = () => join(directory, ".host-owner-lease");
const remaining = () => PROTOCOL_FILES.filter((name) => existsSync(join(directory, name)));

/** Protocol files old enough that no busy marker counts as fresh. */
function writeProtocolFiles(): void {
  const old = new Date(Date.now() - 60_000);
  for (const name of PROTOCOL_FILES) {
    writeFileSync(join(directory, name), "{}", { mode: 0o600 });
    utimesSync(join(directory, name), old, old);
  }
}
function writeLease(contents: string): void {
  mkdirSync(lock(), { mode: 0o700 });
  writeFileSync(join(lock(), "owner.json"), contents, { mode: 0o600 });
}
const owner = (pid: number) => JSON.stringify({ version: 1, pid, token: "other-session" });
/** The pid of a process that has already exited. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("startup cleanup with another session running", () => {
  beforeEach(() => {
    directory = makePrivateBridgeTempDir("premiere-startup-cleanup-");
    writeProtocolFiles();
  });

  it("leaves a live session's command, response and busy files alone", () => {
    writeLease(owner(process.pid));
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual(PROTOCOL_FILES);
    expect(existsSync(join(lock(), "owner.json"))).toBe(true);
  });

  it("removes leftovers when no session holds the lease", () => {
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual([]);
  });

  it("removes leftovers of a session that died, without taking or clearing its lease", () => {
    writeLease(owner(deadPid()));
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual([]);
    expect(existsSync(join(lock(), "owner.json"))).toBe(true);
    expect(existsSync(join(directory, ".host-recovery.json"))).toBe(false);
  });

  it.each([["being written", null], ["malformed", "{"], ["without a usable pid", JSON.stringify({ version: 1, pid: "x" })]])(
    "treats a lease record %s as held",
    (_label, contents) => {
      if (contents === null) mkdirSync(lock(), { mode: 0o700 });
      else writeLease(contents);
      cleanupTempDir({ tempDir: directory });
      expect(remaining()).toEqual(PROTOCOL_FILES);
    },
  );

  it("treats a lease released during the read as free", () => {
    writeLease(owner(process.pid));
    vi.mocked(readFileSync).mockImplementationOnce(() => {
      rmSync(lock(), { recursive: true });
      throw Object.assign(new Error("released"), { code: "ENOENT" });
    });
    expect(hostLeaseMayBeHeld(directory)).toBe(false);
  });

  it("does not delete a command published after the files were listed", () => {
    const listed = readdirSync(directory);
    vi.mocked(readdirSync).mockImplementationOnce((() => {
      writeFileSync(join(directory, "cmd_new.jsx"), "new", { mode: 0o600 });
      return listed;
    }) as never);
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual([]);
    expect(existsSync(join(directory, "cmd_new.jsx"))).toBe(true);
  });

  it("keeps a busy marker the panel is still refreshing after its session ended", () => {
    const now = new Date();
    utimesSync(join(directory, "busy_a.json"), now, now);
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual(["busy_a.json"]);
  });

  it("lets an in-flight command finish when a second session starts", async () => {
    const pending = sendCommand("return 1;", { tempDir: directory, timeoutMs: 5_000, mutating: false });
    let command: string | undefined;
    await vi.waitFor(() => {
      command = readdirSync(directory).find((name) => /^cmd_[0-9a-f-]{36}\.jsx$/.test(name));
      expect(command).toBeDefined();
    });
    cleanupTempDir({ tempDir: directory });
    expect(existsSync(join(directory, command!))).toBe(true);
    writeFileSync(join(directory, command!.replace("cmd_", "res_").replace(".jsx", ".json")), JSON.stringify({ success: true, data: 1 }), { mode: 0o600 });
    await expect(pending).resolves.toMatchObject({ success: true, data: 1 });
  });
});
