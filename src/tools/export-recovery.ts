import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve, extname } from "node:path";
import { type BridgeOptions, type CommandResult, ensurePrivateBridgeDirectory, getTempDir, sendCommand, withBridgeWorkflow } from "../bridge/file-bridge.js";
import { markHostRecovery } from "../bridge/host-lease.js";
import { buildToolScript } from "../bridge/script-builder.js";

export interface ExportRecoveryRecord {
  version: 1;
  id: string;
  outputPath: string;
  resolvedOutputPath: string | null;
  sequenceId: string | null;
  outputBefore: { size: number; modifiedAt: string } | null;
  status: "dispatch_pending" | "not_applied" | "unknown" | "returned";
  fileComplete: boolean | null;
  expectedDurationSeconds?: number;
  frameDurationSeconds?: number;
  artifactEvidence?: Record<string, unknown>;
}
function directory(options: BridgeOptions): string {
  const root = getTempDir(options);
  ensurePrivateBridgeDirectory(root);
  return root;
}
function recordPath(root: string, id: string): string {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid export recovery ID");
  return join(root, `export-operation-${id}.json`);
}
export function readExportRecovery(options: BridgeOptions, id: string): ExportRecoveryRecord {
  return readRecord(directory(options), id);
}
/** Read one record from an already validated ledger directory. */
function readRecord(root: string, id: string): ExportRecoveryRecord {
  const path = recordPath(root, id), stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 16384 || (process.platform !== "win32" && ((stat.mode & 0o077) !== 0 || (process.getuid && stat.uid !== process.getuid())))) throw new Error("Unsafe export recovery record");
  const record = JSON.parse(readFileSync(path, "utf8"));
  if (record.version !== 1 || record.id !== id || typeof record.outputPath !== "string" || !["dispatch_pending", "not_applied", "unknown", "returned"].includes(record.status)) throw new Error("Invalid export recovery record");
  return record;
}
export function saveExportRecovery(options: BridgeOptions, record: ExportRecoveryRecord): void {
  const path = recordPath(directory(options), record.id), temporary = `${path}.${randomUUID()}.tmp`;
  const text = JSON.stringify(record);
  if (Buffer.byteLength(text) > 16384) throw new Error("Export recovery evidence exceeds its bound");
  writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  renameSync(temporary, path);
}
const RECORD_NAME = /^export-operation-([a-f0-9-]{36})\.json$/;
/** Records that ended with a known outcome; older ones are pruned so the ledger never fills up. */
const RESOLVED_RECORDS_KEPT = 50;
/** Unknown outcomes are never pruned; this many unreconciled exports block new ones. */
const UNRESOLVED_RECORD_LIMIT = 256;
function ledgerEntries(root: string): Array<{ name: string; id: string; mtimeMs: number }> {
  const entries: Array<{ name: string; id: string; mtimeMs: number }> = [];
  for (const name of readdirSync(root)) {
    const match = RECORD_NAME.exec(name);
    if (!match) continue;
    try { entries.push({ name, id: match[1], mtimeMs: lstatSync(join(root, name)).mtimeMs }); } catch { /* removed concurrently */ }
  }
  return entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
}
/**
 * Takes the validated root, not the options: the ownership check spawns PowerShell
 * on Windows (about 0.35 s), so a ledger scan must run it once, not once per record.
 */
function tryReadRecord(root: string, id: string): ExportRecoveryRecord | null {
  try { return readRecord(root, id); } catch { return null; }
}
/**
 * Drop the oldest records whose outcome is known (returned or not_applied), keeping the newest few
 * as evidence. Unknown and dispatch_pending records stay until reconciled. Returns how many
 * unresolved records remain.
 */
function pruneExportRecovery(options: BridgeOptions): number {
  const root = directory(options);
  let resolvedSeen = 0, unresolved = 0;
  for (const entry of ledgerEntries(root)) {
    const record = tryReadRecord(root, entry.id);
    const resolved = record !== null && (record.status === "returned" || record.status === "not_applied");
    if (!resolved) { unresolved++; continue; }
    resolvedSeen++;
    if (resolvedSeen > RESOLVED_RECORDS_KEPT) { try { unlinkSync(join(root, entry.name)); } catch { /* already gone */ } }
  }
  return unresolved;
}
export function listExportRecovery(options: BridgeOptions) {
  const root = directory(options);
  const entries = ledgerEntries(root);
  const records: Array<ReturnType<typeof exportRecoveryView>> = [];
  let unreadable = 0;
  for (const entry of entries.slice(0, 20)) {
    const record = tryReadRecord(root, entry.id);
    if (record) records.push(exportRecoveryView(record)); else unreadable++;
  }
  return { records, unreadable, truncated: entries.length > 20, boundary: "Local intent and artifact evidence only; dispatch_pending after restart is unknown, never safe to replay." };
}
export function exportRecoveryView(record: ExportRecoveryRecord) {
  return { ...record, executionOutcome: record.status === "returned" ? "returned" : record.status === "not_applied" ? "not_applied" : "unknown", hostReconciled: false, replayAuthorized: false, boundary: "Artifact evidence does not establish native readiness, render lineage, frame order or host recovery." };
}
export async function waitForExportFile(path: string, options = { timeoutMs: 5000, stableMs: 500, pollMs: 100 }): Promise<{ settled: boolean; elapsedMs: number; reason: string }> {
  const started = Date.now();
  let signature: string | null = null, stableSince = started;
  while (Date.now() - started <= options.timeoutMs) {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0) return { settled: false, elapsedMs: Date.now() - started, reason: "Output is not a non-empty regular file" };
      const current = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
      if (current !== signature) { signature = current; stableSince = Date.now(); }
      else if (Date.now() - stableSince >= options.stableMs) return { settled: true, elapsedMs: Date.now() - started, reason: "File identity, size and modification time remained stable" };
    } catch { return { settled: false, elapsedMs: Date.now() - started, reason: "Output file is unavailable" }; }
    await new Promise(resolveWait => setTimeout(resolveWait, options.pollMs));
  }
  return { settled: false, elapsedMs: Date.now() - started, reason: "Output did not settle within the bounded observation window" };
}
export async function recoverableExport(script: string, options: BridgeOptions, requestedPath: string, sequenceId?: string): Promise<CommandResult> {
  return withBridgeWorkflow(options, async () => {
    if (pruneExportRecovery(options) >= UNRESOLVED_RECORD_LIMIT) return { success: false, data: { mutationOutcome: "not_applied" }, error: `${UNRESOLVED_RECORD_LIMIT} exports have unknown outcomes; inspect them with inspect_operation_recovery and reconcile with verify_delivery_file before exporting again` };
    let outputBefore: ExportRecoveryRecord["outputBefore"] = null;
    try { const before = lstatSync(resolve(requestedPath)); if (!before.isFile() || before.isSymbolicLink()) throw new Error("Output is not a regular file"); outputBefore = { size: before.size, modifiedAt: before.mtime.toISOString() }; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { success: false, error: String(error), data: { mutationOutcome: "not_applied" } }; }
    const record: ExportRecoveryRecord = { version: 1, id: randomUUID(), outputPath: resolve(requestedPath), resolvedOutputPath: null, sequenceId: sequenceId ?? null, status: "dispatch_pending", fileComplete: null, outputBefore };
    saveExportRecovery(options, record);
    let result: CommandResult;
    try { result = await sendCommand(script, { ...options, mutating: true, mutationOnTimeout: true }); }
    catch (error) { result = { success: false, error: error instanceof Error ? error.message : String(error), data: { mutationOutcome: "unknown" } }; }
    const data = result.data as Record<string, unknown> | undefined;
    record.status = data?.mutationOutcome === "not_applied" ? "not_applied" : result.success ? "returned" : "unknown";
    if (record.status === "unknown") markHostRecovery(directory(options), "unknown_command_outcome");
    if (typeof data?.outputPath === "string") record.resolvedOutputPath = resolve(data.outputPath);
    if (typeof data?.sequenceId === "string") record.sequenceId = data.sequenceId;
    if (typeof data?.expectedDurationSeconds === "number") record.expectedDurationSeconds = data.expectedDurationSeconds;
    if (typeof data?.frameDurationSeconds === "number") record.frameDurationSeconds = data.frameDurationSeconds;
    let settle: Record<string, unknown> | undefined;
    if (result.success && record.resolvedOutputPath) {
      const file = await waitForExportFile(record.resolvedOutputPath);
      let hostResponsive = false;
      const readbackStarted = Date.now();
      if (file.settled) {
        try { const response = await sendCommand(buildToolScript('var seq = app.project && app.project.activeSequence; return __result({ sequenceId: seq ? String(seq.sequenceID) : null });'), { ...options, timeoutMs: 5000, mutating: false, mutationOnTimeout: false });
        hostResponsive = response.success && !!record.sequenceId && (response.data as { sequenceId?: string })?.sequenceId === record.sequenceId; } catch { hostResponsive = false; }
      }
      settle = { file, hostResponsive, hostReadbackElapsedMs: Date.now() - readbackStarted, hostReadbackTimeoutMs: 5000, hostReadbackBusyHardCapMs: 120000, nativeIdleVerified: false, scope: "Stable file and same-sequence responsiveness only; no documented encoder-idle signal is available." };
    }
    saveExportRecovery(options, record);
    const settled = settle?.hostResponsive === true;
    return { ...result, data: { ...data, ...(record.status === "unknown" ? { mutationOutcome: "unknown", recoveryRequired: true } : {}), exportRecovery: exportRecoveryView(record), ...(settle ? { settle, ...(!settled ? { verified: false, outcome: "committed_unverified" } : {}) } : {}) } };
  });
}
export function requireRecoveryPath(record: ExportRecoveryRecord, outputPath: string): void {
  const expected = record.resolvedOutputPath ?? record.outputPath;
  if (resolve(outputPath) !== expected) throw new Error(`Recovery output_path must match ${expected}${!extname(expected) ? "; the extension was unknown after the lost reply, so file association needs manual review" : ""}`);
  if (record.status === "not_applied") throw new Error("This export was refused before dispatch; there is no export to reconcile");
}
