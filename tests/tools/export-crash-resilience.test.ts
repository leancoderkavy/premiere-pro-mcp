import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import * as acorn from "acorn";
vi.mock("../../src/bridge/file-bridge.js", async original => {
  const actual = await original<typeof import("../../src/bridge/file-bridge.js")>();
  return { ...actual, sendCommand: vi.fn(), ensurePrivateBridgeDirectory: vi.fn(actual.ensurePrivateBridgeDirectory) };
});
vi.mock("../../src/tools/media-evidence.js", () => ({ probeMediaDurationSeconds: vi.fn().mockResolvedValue(10) }));
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(), execFile: vi.fn((_file, _args, _options, callback) => callback(null, "", "")) }));
import { ensurePrivateBridgeDirectory, sendCommand } from "../../src/bridge/file-bridge.js";
import { execFile } from "node:child_process";
import { runWithUndoTracking } from "../../src/bridge/undo-tracking.js";
import { inspectHostRecovery } from "../../src/bridge/host-lease.js";
import { getHelpersSource } from "../../src/bridge/script-builder.js";
import { getOperationRecoveryTools } from "../../src/tools/operation-recovery.js";
import { getExportTools } from "../../src/tools/export.js";
import { listExportRecovery, readExportRecovery, recoverableExport, waitForExportFile } from "../../src/tools/export-recovery.js";
import { probeMediaDurationSeconds } from "../../src/tools/media-evidence.js";
import { cleanupTempDirs, makePrivateBridgeTempDir } from "../helpers/temp-dir.js";
let root: string;
beforeEach(() => { vi.clearAllMocks(); root = makePrivateBridgeTempDir("export-recovery-"); vi.mocked(probeMediaDurationSeconds).mockResolvedValue(10); });
afterEach(() => { vi.useRealTimers(); cleanupTempDirs(); });
function callExport(args: Parameters<ReturnType<typeof getExportTools>["export_sequence"]["handler"]>[0]) { return runWithUndoTracking(true, () => getExportTools({ tempDir: root }).export_sequence.handler(args)); }
function records() { return readdirSync(root).filter(name => /^export-operation-.*\.json$/.test(name)).map(name => JSON.parse(readFileSync(join(root, name), "utf8"))); }
// A double quote exercises script escaping but is not a legal Windows file name.
const OUTPUT_NAME = process.platform === "win32" ? "output '日本.mov" : 'output "日本.mov';
function fakeHost(options: { rejectActivation?: boolean; crash?: boolean } = {}) {
  const preset = join(root, "preset.epr");
  writeFileSync(preset, '<PremiereData><ExporterFileType>1299148630</ExporterFileType></PremiereData>');
  const renders: string[] = [];
  const make = (id: string) => ({ sequenceID: id, name: `name:${id}`, timebase: "10160640000", end: String(10 * 254016000000), getInPoint: () => 0, getOutPoint: () => 10, getExportFileExtension: () => ".mov", exportAsMediaDirect: (path: string) => { renders.push(id); writeFileSync(path, "encoded media"); if (options.crash) throw new Error("host disappeared"); return true; } });
  const first = make('first'), second = make('second "\\ 日本');
  let active = first;
  const project = { sequences: Object.assign([first, second], { numSequences: 2 }), get activeSequence() { return active; }, set activeSequence(value) { if (!options.rejectActivation) active = value; } };
  function File(this: any, path: string) { this.fsName = path; this.parent = { exists: true }; this.exists = existsSync(path); this.length = this.exists ? lstatSync(path).size : 0; this.modified = this.exists ? lstatSync(path).mtime : null; }
  vi.mocked(sendCommand).mockImplementation(async script => {
    acorn.parse(script, { ecmaVersion: 3 });
    return JSON.parse(String(runInNewContext(getHelpersSource() + '\n' + script, { app: { project, encoder: { ENCODE_ENTIRE: 0 } }, File })));
  });
  return { project, second, renders, preset, output: join(root, OUTPUT_NAME) };
}
it('refuses a mismatched exact sequence before activation or encoding', async () => {
  const host = fakeHost();
  const result = await callExport({ output_path: host.output, preset_path: host.preset, sequence_id: host.second.sequenceID });
  expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied", exportRecovery: { status: "not_applied", fileComplete: null } } });
  expect(host.renders).toEqual([]); expect(host.project.activeSequence.sequenceID).toBe('first');
});
it('activates only with explicit permission, verifies it, exports the escaped ID and observes settlement', async () => {
  const host = fakeHost();
  const result = await callExport({ output_path: host.output, preset_path: host.preset, sequence_id: host.second.sequenceID, activate: true });
  expect(result).toMatchObject({ success: true, data: { sequenceId: host.second.sequenceID, activationAttempted: true, activationVerified: true, settle: { hostResponsive: true, nativeIdleVerified: false, file: { settled: true } }, verified: true } });
  expect(host.renders).toEqual([host.second.sequenceID]); expect(records()[0].status).toBe("returned");
});
it('does not encode after unreadable or ignored activation', async () => {
  const host = fakeHost({ rejectActivation: true });
  expect(await callExport({ output_path: host.output, preset_path: host.preset, sequence_id: host.second.sequenceID, activate: true })).toMatchObject({ success: false, data: { mutationOutcome: "unknown", recoveryRequired: true } });
  expect(host.renders).toEqual([]); expect(inspectHostRecovery(root).recoveryRequired).toBe(true);
});
it('persists the pending record before dispatch and preserves unknown file completeness after a lost reply', async () => {
  vi.mocked(sendCommand).mockImplementation(async () => { expect(records()[0]).toMatchObject({ status: "dispatch_pending", fileComplete: null }); throw Error("crash"); });
  const result = await recoverableExport("script", { tempDir: root }, join(root, "out.mov"));
  expect(result).toMatchObject({ success: false, data: { mutationOutcome: "unknown", exportRecovery: { status: "unknown", fileComplete: null, replayAuthorized: false } } });
  expect(readExportRecovery({ tempDir: root }, records()[0].id).fileComplete).toBeNull();
  // Windows reports synthetic mode bits; the directory ACL protects the record there.
  if (process.platform !== "win32") expect(lstatSync(join(root, `export-operation-${records()[0].id}.json`)).mode & 0o077).toBe(0);
});
it('reconciles expected duration plus full decode without contacting or acknowledging the host', async () => {
  const output = join(root, "lost.mov");
  vi.mocked(sendCommand).mockResolvedValue({ success: false, data: { mutationOutcome: "unknown" }, error: "lost reply" });
  await recoverableExport("script", { tempDir: root }, output);
  writeFileSync(output, "local artifact");
  const id = records()[0].id, revision = inspectHostRecovery(root).recoveryRevision;
  vi.mocked(sendCommand).mockClear();
  const result = await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: id, expected_duration_seconds: 10, expected_frame_rate: 25 });
  expect(result).toMatchObject({ success: true, data: { exportRecovery: { fileComplete: true, hostReconciled: false, artifactEvidence: { durationMatches: true, decode: "passed" } } } });
  expect(sendCommand).not.toHaveBeenCalled(); expect(inspectHostRecovery(root).recoveryRevision).toBe(revision);
});
it('never treats existence alone as complete and rejects a different recovery path', async () => {
  const output = join(root, "lost.mov"); writeFileSync(output, "partial");
  vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "lost" }); await recoverableExport("script", { tempDir: root }, output);
  const tools = getExportTools({ tempDir: root }), id = records()[0].id;
  expect(await tools.verify_delivery_file.handler({ output_path: output, export_recovery_id: id })).toMatchObject({ success: true, data: { exportRecovery: { fileComplete: null } } });
  expect(await tools.verify_delivery_file.handler({ output_path: join(root, "different.mov"), export_recovery_id: id })).toMatchObject({ success: false, error: expect.stringContaining("must match") });
});
it('marks a known truncated duration incomplete', async () => {
  const output = join(root, "lost.mov"); writeFileSync(output, "partial"); vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "lost" }); await recoverableExport("script", { tempDir: root }, output);
  vi.mocked(probeMediaDurationSeconds).mockResolvedValue(2);
  expect(await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: records()[0].id, expected_duration_seconds: 10, expected_frame_rate: 25 })).toMatchObject({ data: { exportRecovery: { fileComplete: false } } });
});
it('bounds the settlement window when a file keeps changing', async () => {
  vi.useFakeTimers(); const output = join(root, "growing.mov"); writeFileSync(output, "x");
  const pending = waitForExportFile(output, { timeoutMs: 40, stableMs: 30, pollMs: 10 });
  for (let i = 0; i < 5; i++) { appendFileSync(output, "x"); await vi.advanceTimersByTimeAsync(10); }
  expect(await pending).toMatchObject({ settled: false, elapsedMs: 50 });
});
it.each([{ activate: true }, { sequence_id: '' }, { activate: 'yes', sequence_id: 'first' }])('refuses malformed targeting before dispatch: %j', async args => {
  expect(await callExport({ output_path: join(root, 'x.mov'), ...args } as never)).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
  expect(sendCommand).not.toHaveBeenCalled(); expect(records()).toEqual([]);
});

it('keeps export intent discoverable when host recovery inspection cannot get a reply', async () => {
  vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "host unavailable" });
  await recoverableExport("script", { tempDir: root }, join(root, "lost.mov"));
  expect(await getOperationRecoveryTools(undefined, { tempDir: root }).inspect_operation_recovery.handler({ backend: "cep" })).toMatchObject({ success: false, error: "host unavailable", data: { hostStateRevision: null, exports: { records: [{ executionOutcome: "unknown", fileComplete: null }] } } });
});

it('does not reconcile an unchanged pre-existing artifact as the new export', async () => {
  const output = join(root, "old.mov"); writeFileSync(output, "old complete artifact");
  vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "lost reply" }); await recoverableExport("script", { tempDir: root }, output);
  expect(await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: records()[0].id, expected_duration_seconds: 10, expected_frame_rate: 25 })).toMatchObject({ data: { exportRecovery: { fileComplete: null, artifactEvidence: { changedSinceDispatch: false } } } });
});
it('keeps a returned export unverified if the post-encode host readback fails', async () => {
  const host = fakeHost(), render = vi.mocked(sendCommand).getMockImplementation()!;
  let calls = 0;
  vi.mocked(sendCommand).mockImplementation(async (...args) => ++calls === 1 ? render(...args) : { success: false, error: "panel unavailable" });
  expect(await callExport({ output_path: host.output, preset_path: host.preset })).toMatchObject({ success: true, data: { verified: false, outcome: "committed_unverified", settle: { hostResponsive: false } } });
  expect(records()[0]).toMatchObject({ status: "returned", fileComplete: null });
});
it('reconciles a separately known checksum without inventing an intended duration', async () => {
  const output = join(root, "lost.mov"); vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "lost" });
  await recoverableExport("script", { tempDir: root }, output); writeFileSync(output, "known bytes");
  const { createHash } = await import("node:crypto");
  const expected = createHash("sha512").update("known bytes").digest("hex");
  expect(await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: records()[0].id, checksum_algorithm: "sha512", expected_checksum: expected })).toMatchObject({ data: { exportRecovery: { fileComplete: true, artifactEvidence: { decode: "not_requested", durationMatches: null } } } });
});

it('does not accept a sequence name in place of its exact ID', async () => {
  const host = fakeHost();
  expect(await callExport({ output_path: host.output, preset_path: host.preset, sequence_id: host.second.name, activate: true })).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
  expect(host.renders).toEqual([]);
});
it('can explicitly activate a target when no sequence is active', async () => {
  const host = fakeHost(); host.project.activeSequence = null as never;
  expect(await callExport({ output_path: host.output, preset_path: host.preset, sequence_id: host.second.sequenceID, activate: true })).toMatchObject({ success: true, data: { previousSequenceId: null, activationVerified: true, sequenceId: host.second.sequenceID } });
});

it('cannot acknowledge unavailable host state even with a direct null revision', async () => {
  vi.mocked(sendCommand).mockResolvedValue({ success: false, error: "host unavailable" });
  await recoverableExport("script", { tempDir: root }, join(root, "lost.mov"));
  const revision = inspectHostRecovery(root).recoveryRevision!;
  expect(await getOperationRecoveryTools(undefined, { tempDir: root }).acknowledge_operation_recovery.handler({ backend: "cep", expected_recovery_revision: revision, expected_host_state_revision: null as never, reviewed: true })).toMatchObject({ success: false, error: expect.stringContaining("acknowledgement is refused") });
  expect(inspectHostRecovery(root).recoveryRevision).toBe(revision);
});

function seedRecords(count: number, status: "returned" | "not_applied" | "unknown", ageStartMs: number) {
  const ids: string[] = [];
  for (let index = 0; index < count; index++) {
    const id = randomUUID(), path = join(root, `export-operation-${id}.json`);
    writeFileSync(path, JSON.stringify({ version: 1, id, outputPath: join(root, `old-${index}.mov`), resolvedOutputPath: null, sequenceId: null, outputBefore: null, status, fileComplete: null }), { mode: 0o600 });
    const when = new Date(ageStartMs + index * 1000);
    utimesSync(path, when, when);
    ids.push(id);
  }
  return ids;
}
it('prunes old finished export records so the ledger never blocks exports', async () => {
  const host = fakeHost();
  seedRecords(300, "returned", Date.now() - 3_600_000);
  const unknown = seedRecords(3, "unknown", Date.now() - 7_200_000);
  const result = await callExport({ output_path: host.output, preset_path: host.preset });
  expect(result.success).toBe(true);
  const left = records();
  expect(left.filter(record => record.status === "unknown").map(record => record.id).sort()).toEqual([...unknown].sort());
  expect(left.filter(record => record.status === "returned").length).toBeLessThanOrEqual(51);
});
it('refuses new exports only when unknown outcomes pile up', async () => {
  const host = fakeHost();
  seedRecords(256, "unknown", Date.now() - 3_600_000);
  const result = await callExport({ output_path: host.output, preset_path: host.preset });
  expect(result).toMatchObject({ success: false, data: { mutationOutcome: "not_applied" } });
  expect(result.error).toContain("unknown outcomes");
  expect(host.renders).toEqual([]);
});
it('checks directory ownership a fixed number of times however many records exist', async () => {
  vi.mocked(sendCommand).mockResolvedValue({ success: false, data: { mutationOutcome: "not_applied" }, error: "refused" });
  const checksForOneExport = async () => {
    vi.mocked(ensurePrivateBridgeDirectory).mockClear();
    await recoverableExport("script", { tempDir: root }, join(root, "out.mov"));
    return vi.mocked(ensurePrivateBridgeDirectory).mock.calls.length;
  };
  const emptyLedger = await checksForOneExport();
  seedRecords(40, "unknown", Date.now() - 3_600_000);
  expect(await checksForOneExport()).toBe(emptyLedger);
  vi.mocked(ensurePrivateBridgeDirectory).mockClear();
  expect(listExportRecovery({ tempDir: root }).records).toHaveLength(20);
  expect(ensurePrivateBridgeDirectory).toHaveBeenCalledTimes(1);
});
it('lists export recovery even when one record is unreadable', async () => {
  fakeHost();
  const [good] = seedRecords(1, "unknown", Date.now() - 1000);
  writeFileSync(join(root, "export-operation-00000000-0000-0000-0000-000000000000.json"), "{not json", { mode: 0o600 });
  const tools = getOperationRecoveryTools(undefined, { tempDir: root });
  const reply: any = await (tools.inspect_operation_recovery.handler as any)({ backend: "cep" });
  const exports = reply.data?.exports ?? reply.exports;
  expect(exports.unreadable).toBe(1);
  expect(exports.records.map((record: any) => record.id)).toContain(good);
});
async function lostExportWithArtifact() {
  const output = join(root, "cut-off.mp4");
  vi.mocked(sendCommand).mockResolvedValue({ success: false, data: { mutationOutcome: "unknown" }, error: "lost reply" });
  await recoverableExport("script", { tempDir: root }, output);
  writeFileSync(output, "render stopped before its index was written");
  vi.mocked(probeMediaDurationSeconds).mockResolvedValue(null);
  return { output, id: records()[0].id };
}
it('marks a settled file that cannot be decoded as incomplete', async () => {
  const { output, id } = await lostExportWithArtifact();
  vi.mocked(execFile).mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => callback(Object.assign(new Error("moov atom not found"), { code: 1 }))) as any);
  const result = await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: id, expected_duration_seconds: 90, expected_frame_rate: 25 });
  expect(result).toMatchObject({ success: true, data: { exportRecovery: { fileComplete: false, artifactEvidence: { actualDurationSeconds: null, decode: "failed" } } } });
});
it('keeps completeness unknown when ffmpeg is not installed', async () => {
  const { output, id } = await lostExportWithArtifact();
  vi.mocked(execFile).mockImplementationOnce(((_file: string, _args: string[], _options: unknown, callback: (error: Error | null) => void) => callback(Object.assign(new Error("spawn ffmpeg ENOENT"), { code: "ENOENT" }))) as any);
  const result = await getExportTools({ tempDir: root }).verify_delivery_file.handler({ output_path: output, export_recovery_id: id, expected_duration_seconds: 90, expected_frame_rate: 25 });
  expect(result).toMatchObject({ success: true, data: { exportRecovery: { fileComplete: null, artifactEvidence: { decode: "unavailable" } } } });
});
