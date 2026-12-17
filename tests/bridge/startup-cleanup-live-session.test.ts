import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupTempDir, isBridgeArtifactName, sendCommand } from "../../src/bridge/file-bridge.js";
import { hostLeaseMayBeHeld } from "../../src/bridge/host-lease.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "../helpers/temp-dir.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync), readdirSync: vi.fn(actual.readdirSync) };
});

afterAll(cleanupTempDirs);

const ID = "0b9c6d1e-2f3a-4b5c-8d7e-9f0a1b2c3d4e";
const PROTOCOL_FILES = [`cmd_${ID}.jsx`, `cmd_${ID}.jsx.staged`, `res_${ID}.json`, `busy_${ID}.json`];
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
    utimesSync(join(directory, `busy_${ID}.json`), now, now);
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual([`busy_${ID}.json`]);
  });

  it("removes only bridge file shapes and keeps unrelated files (Codex review of #1051)", () => {
    const legacy = "1700000000000_3";
    const removed = [
      `cmd_${ID}.headless.jsx`, `cmd_${ID}.headless.jsx.staged`, `cmd_${ID}.jsx.k3x9q2.claimed`,
      `res_${ID}.headless.json`, `res_${ID}.json.staged`, `res_${ID}.json.k3x9q2.staged`, `busy_${ID}.json.staged`,
      `cmd_${legacy}.jsx`, `res_${legacy}.json`, "cmd_hand-written.jsx",
    ];
    const kept = ["cmd_notes.txt", "res_reference.png", "busy_notes.md", "res_final.json", "cmd_a.jsx.bak", "notes_cmd_x.jsx.txt", "helpers.jsx"];
    const old = new Date(Date.now() - 60_000);
    for (const name of [...removed, ...kept]) {
      writeFileSync(join(directory, name), "x", { mode: 0o600 });
      utimesSync(join(directory, name), old, old);
    }
    cleanupTempDir({ tempDir: directory });
    expect(remaining()).toEqual([]);
    expect(removed.filter((name) => existsSync(join(directory, name)))).toEqual([]);
    expect(kept.filter((name) => existsSync(join(directory, name)))).toEqual(kept);
    expect(kept.some(isBridgeArtifactName)).toBe(false);

  });

  it("lets an in-flight command finish when a second session starts", async () => {
    const pending = sendCommand("return 1;", { tempDir: directory, timeoutMs: 5_000, mutating: false });
    let command: string | undefined;
    await vi.waitFor(() => {
      command = readdirSync(directory).find((name) => /^cmd_[0-9a-f-]{36}\.jsx$/.test(name) && !name.includes(ID));
      expect(command).toBeDefined();
    });
    cleanupTempDir({ tempDir: directory });
    expect(existsSync(join(directory, command!))).toBe(true);
    writeFileSync(join(directory, command!.replace("cmd_", "res_").replace(".jsx", ".json")), JSON.stringify({ success: true, data: 1 }), { mode: 0o600 });
    await expect(pending).resolves.toMatchObject({ success: true, data: 1 });
  });
});
