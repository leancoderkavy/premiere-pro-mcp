import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
const require = createRequire(import.meta.url);
const Ledger = require("../../uxp-plugin/operation-ledger.cjs");
const Commands = require("../../uxp-plugin/commands.cjs");
const Protocol = require("../../uxp-plugin/protocol.cjs");
const digest = (value: string) => "sha256:" + createHash("sha256").update(value).digest("hex");
const identity = { projectGuid: "project-1", sequenceGuid: "sequence-1" };
function stored() {
  const values = new Map<string, string>();
  return { values, getItem: (key: string) => values.get(key) || null, setItem: (key: string, value: string) => values.set(key, value) };
}
function ledger(storage?: ReturnType<typeof stored>) { return Ledger.createOperationLedger({ storage, sessionId: "session-1", digest }); }
function host(storage?: ReturnType<typeof stored>) {
  const sequence = { guid: "sequence-1", getVideoTrackCount: async () => 0, getAudioTrackCount: async () => 0, getVideoTrack: vi.fn(), getAudioTrack: vi.fn() };
  const project = { guid: "project-1", getActiveSequence: async () => sequence };
  const mutation = vi.fn(async (args: { value?: number }) => ({ value: args.value, outcome: "verified" }));
  const registry = Commands.createCommandRegistry({ ppro: { Project: { getActiveProject: async () => project } }, Protocol, storage, Workflows: { createWorkflowDefinitions: () => ({ "test.mutate": { handler: mutation } }) } });
  return { registry, project, sequence, mutation };
}
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe("documented UXP cryptographic session identity", () => {
  it("uses native randomUUID and retains the durable session across reloads", async () => {
    // Deterministic CSPRNG outputs are explicitly injected test fixtures only.
    const randomUUID = vi.fn()
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000002")
      .mockReturnValueOnce("00000000-0000-4000-8000-000000000003");
    vi.stubGlobal("crypto", { randomUUID });
    const weakRandom = vi.spyOn(Math, "random").mockImplementation(() => { throw new Error("Weak entropy is forbidden"); });
    const storage = stored(), first = host(storage);
    await first.registry.dispatch("test.mutate", { value: 1 });
    const restored = host(storage);
    await restored.registry.dispatch("test.mutate", { value: 2 });
    const persisted = JSON.parse(storage.values.get(Ledger.STORAGE_KEY)!);
    expect(persisted.sessionId).toBe("panel-00000000-0000-4000-8000-000000000001");
    expect(persisted.records.map((record: { id: string }) => record.id)).toEqual([
      "anonymous:panel-00000000-0000-4000-8000-000000000001:invocation-00000000-0000-4000-8000-000000000002:1",
      "anonymous:panel-00000000-0000-4000-8000-000000000001:invocation-00000000-0000-4000-8000-000000000003:1",
    ]);
    expect(randomUUID).toHaveBeenCalledTimes(3);
    expect(weakRandom).not.toHaveBeenCalled();
  });
  it.each([undefined, () => { throw new Error("randomUUID unavailable"); }, () => "invalid-uuid"])("uses getRandomValues CSPRNG when randomUUID is unavailable or invalid (%s)", (randomUUID) => {
    const getRandomValues = vi.fn((bytes: Uint8Array) => { for (let index = 0; index < bytes.length; index++) bytes[index] = index; return bytes; });
    vi.stubGlobal("crypto", { randomUUID, getRandomValues });
    const weakRandom = vi.spyOn(Math, "random");
    const value = Ledger.createOperationLedger({ digest });
    expect(value.sessionId).toBe("panel-000102030405060708090a0b0c0d0e0f");
    expect(value.secureIdentityAvailable).toBe(true);
    expect(getRandomValues).toHaveBeenCalledOnce();
    expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
    expect(weakRandom).not.toHaveBeenCalled();
  });
  it.each([undefined, {}, { randomUUID: () => { throw new Error("entropy unavailable"); }, getRandomValues: () => { throw new Error("entropy unavailable"); } }])("keeps inspection available and refuses all mutations without secure entropy (%s)", async (crypto) => {
    vi.stubGlobal("crypto", crypto);
    const storage = stored(), value = Ledger.createOperationLedger({ storage, digest });
    expect(value.inspect(identity)).toMatchObject({ sessionId: null, recoveryRequired: false });
    expect(value.secureIdentityAvailable).toBe(false);
    expect(() => value.bind("test.mutate", {}, identity)).toThrow(/cryptographic entropy/);
    expect(() => value.reserve("cannot-dispatch", digest("cannot-dispatch"), identity)).toThrow(/no host mutation was dispatched/);
    const panel = host(storage);
    const capabilities = await panel.registry.dispatch("capabilities.get", {});
    expect(capabilities.commands["operations.recovery.inspect"].supported).toBe(true);
    expect(capabilities.commands["test.mutate"]).toMatchObject({ supported: false, reason: expect.stringContaining("cryptographic entropy") });
    await expect(panel.registry.dispatch("operations.recovery.inspect", {})).resolves.toMatchObject({ sessionId: null });
    for (const args of [{}, { operationId: "caller-supplied-id" }]) await expect(panel.registry.dispatch("test.mutate", args)).rejects.toMatchObject({ code: "UXP_SECURE_IDENTITY_UNAVAILABLE", noHostDispatch: true, dispatchEvidence: "panel_pre_dispatch" });
    expect(panel.mutation).not.toHaveBeenCalled();
    expect(storage.values.size).toBe(0);
  });
  it("preserves persisted replay bindings without allowing an entropy-free registry to write", async () => {
    const storage = stored(), first = host(storage);
    await first.registry.dispatch("test.mutate", { operationId: "reserved", value: 1 });
    const previous = await first.registry.dispatch("operations.recovery.inspect", {});
    vi.stubGlobal("crypto", undefined);
    const restored = host(storage);
    await expect(restored.registry.dispatch("operations.recovery.inspect", {})).resolves.toMatchObject({ sessionId: previous.sessionId });
    await expect(restored.registry.dispatch("test.mutate", { operationId: "new", value: 2 })).rejects.toMatchObject({ code: "UXP_SECURE_IDENTITY_UNAVAILABLE", noHostDispatch: true });
    expect(restored.mutation).not.toHaveBeenCalled();
    expect(JSON.parse(storage.values.get(Ledger.STORAGE_KEY)!).records).toHaveLength(1);
  });
  it("allows explicitly injected deterministic ledger fixture identities but rejects invalid overrides", () => {
    vi.stubGlobal("crypto", undefined);
    expect(ledger().sessionId).toBe("session-1");
    expect(() => Ledger.createOperationLedger({ digest, sessionId: "invalid/session" })).toThrow(/Invalid injected/);
  });
});
describe("canonical operation binding and durable consumed receipts", () => {
  it("canonicalizes nested objects without depending on property order", () => {
    expect(Ledger.canonical({ b: [{ z: 1, a: "x" }], a: true })).toBe(Ledger.canonical({ a: true, b: [{ a: "x", z: 1 }] }));
    expect(Ledger.canonical({ missing: undefined, present: null })).toBe('{"present":null}');
    expect(() => Ledger.canonical({ value: NaN })).toThrow(/finite JSON/);
    expect(() => Ledger.canonical(Symbol("bad"))).toThrow(/finite JSON/);
    let nested: unknown = null; for (let index = 0; index < 34; index++) nested = [nested];
    expect(() => Ledger.canonical(nested)).toThrow(/depth/);
  });
  it("binds arguments, command, project, sequence and panel session", () => {
    const value = ledger();
    const binding = value.bind("test.mutate", { value: 1 }, identity);
    value.reserve("id-1", binding, identity);
    for (const changed of [value.bind("test.other", { value: 1 }, identity), value.bind("test.mutate", { value: 2 }, identity), value.bind("test.mutate", { value: 1 }, { ...identity, projectGuid: "project-2" }), value.bind("test.mutate", { value: 1 }, { ...identity, sequenceGuid: "sequence-2" })]) expect(() => value.get("id-1", changed)).toThrow(/bound/);
    expect(value.get("id-1", binding)).toMatchObject({ outcome: "pending" });
    expect(ledger().bind("test.mutate", { value: 1 }, identity)).toBe(binding);
    const otherSession = Ledger.createOperationLedger({ sessionId: "session-2", digest });
    expect(otherSession.bind("test.mutate", { value: 1 }, identity)).not.toBe(binding);
  });
  it("persists only digests and operation metadata, with pending outcomes unknown after reload", () => {
    const storage = stored(), first = ledger(storage);
    const binding = first.bind("test.mutate", { name: "private-media.mov", path: "/private/project" }, identity);
    first.reserve("operation-1", binding, identity);
    const raw = storage.values.get(Ledger.STORAGE_KEY)!;
    expect(raw).not.toContain("private-media"); expect(raw).not.toContain("/private"); expect(raw).not.toContain("project-1");
    const restored = ledger(storage);
    expect(restored.get("operation-1", binding)).toMatchObject({ outcome: "unknown" });
    expect(() => restored.assertReady(identity)).toThrow(/unknown outcome/);
    expect(() => restored.assertReady({ ...identity, projectGuid: "unrelated" })).not.toThrow();
  });
  it("requires the exact inspected ledger, host identity and IDs before consuming reviewed recovery", () => {
    const value = ledger(), binding = value.bind("test.mutate", {}, identity);
    value.reserve("uncertain", binding, identity); value.unknown("uncertain");
    const snapshot = value.inspect({ ...identity, hostStateRevision: "host-before" });
    const args = { reviewed: true, expectedRecoveryRevision: snapshot.recoveryRevision, expectedIdentityRevision: snapshot.identityRevision, operationIds: ["uncertain"] };
    for (const changed of [{ ...args, reviewed: false }, { ...args, operationIds: [] }, { ...args, expectedRecoveryRevision: "stale" }]) expect(() => value.acknowledge({ ...identity, hostStateRevision: "host-before" }, changed)).toThrow(/latest inspected/);
    expect(() => value.acknowledge({ ...identity, hostStateRevision: "host-after" }, args)).toThrow(/latest inspected/);
    expect(value.acknowledge({ ...identity, hostStateRevision: "host-before" }, args)).toMatchObject({ replayAuthorized: false });
    expect(value.get("uncertain", binding)).toMatchObject({ outcome: "consumed" });
    expect(() => value.assertReady(identity)).not.toThrow();
  });
  it("refuses corrupt, oversized and unavailable persistent stores", () => {
    const storage = stored(); storage.setItem(Ledger.STORAGE_KEY, "{broken");
    expect(() => ledger(storage).assertReady(identity)).toThrow(/unknown outcome/);
    expect(() => ledger(storage).reserve("x", digest("x"), identity)).toThrow(/cannot be validated/);
    storage.setItem(Ledger.STORAGE_KEY, "x".repeat(1024 * 1024 + 1));
    expect(ledger(storage).inspect(identity)).toMatchObject({ ledgerCorrupt: true });
    const unavailable = Ledger.createOperationLedger({ digest, storage: { getItem: () => null, setItem: () => { throw new Error("quota"); } } });
    expect(() => unavailable.reserve("x", digest("x"), identity)).toThrow(/no new host mutation/);
    expect(unavailable.get("x", digest("x"))).toBeNull();
  });
  describe("when the ledger fills up", () => {
    const record = (id: string, outcome = "verified") => ({ id, binding: digest(id), scope: digest("scope"), outcome });
    function seeded(records: ReturnType<typeof record>[], extra: Record<string, unknown> = {}) {
      const storage = stored();
      storage.setItem(Ledger.STORAGE_KEY, JSON.stringify({ version: 1, sessionId: "session-1", records, ...extra }));
      return storage;
    }
    const read = (storage: ReturnType<typeof stored>) => JSON.parse(storage.values.get(Ledger.STORAGE_KEY)!);
    const named = (count: number) => Array.from({ length: count }, (_, index) => record("id-" + index));

    it("opens a ledger an earlier version left full and still refuses every consumed ID", () => {
      const storage = seeded(named(Ledger.MAX_OPERATIONS)), value = ledger(storage);
      value.reserve("next", digest("next"), identity); value.finish("next", "verified");
      const raw = read(storage);
      expect(raw.version).toBe(2);
      expect(raw.records.length).toBeLessThan(300);
      for (const reopened of [value, ledger(storage)]) {
        expect(reopened.inspect(identity)).toMatchObject({ ledgerCorrupt: false, recoveryRequired: false });
        for (let index = 0; index < Ledger.MAX_OPERATIONS; index += 63) expect(() => reopened.reserve("id-" + index, digest("id-" + index), identity)).toThrow(/already reserved/);
        expect(() => reopened.get("id-0", digest("id-0"))).toThrow(/already consumed/);
        expect(() => reopened.get("id-0", digest("changed"))).toThrow(/already consumed/);
        expect(reopened.get("id-4095", digest("id-4095"))).toMatchObject({ outcome: "verified" });
        expect(reopened.get("never-used", digest("never-used"))).toBeNull();
      }
    });
    it("works without durable storage too", () => {
      const value = ledger();
      for (let index = 0; index <= Ledger.MAX_OPERATIONS; index++) { value.reserve("id-" + index, digest(String(index)), identity); value.finish("id-" + index, "verified"); }
      expect(() => value.reserve("id-0", digest("0"), identity)).toThrow(/already reserved/);
      expect(value.get("id-4096", digest("4096"))).toMatchObject({ outcome: "verified" });
    });
    it("keeps unresolved operations and drops finished anonymous ones", () => {
      const anonymous = Array.from({ length: Ledger.MAX_OPERATIONS - 2 }, (_, index) => record("anonymous:a:" + index));
      const storage = seeded([record("uncertain", "unknown"), record("anonymous:uncertain", "unknown"), ...anonymous]);
      const value = ledger(storage);
      value.reserve("next", digest("next"), identity);
      expect(read(storage)).toMatchObject({ version: 1, records: [{ id: "uncertain", outcome: "unknown" }, { id: "anonymous:uncertain", outcome: "unknown" }, { id: "next", outcome: "pending" }] });
    });
    it("compacts on size before the count limit", () => {
      const long = (index: number) => ("long-" + index).padEnd(128, "x");
      const storage = seeded(Array.from({ length: 3080 }, (_, index) => record(long(index), "committed_unverified"))), value = ledger(storage);
      for (let index = 3080; index < 3140; index++) { value.reserve(long(index), digest(long(index)), identity); value.finish(long(index), "committed_unverified"); }
      expect(read(storage).retired.length).toBeGreaterThan(0);
      expect(() => value.reserve(long(0), digest(long(0)), identity)).toThrow(/already reserved/);
    });
    it("leaves room to record the longest outcome after the edit has run", () => {
      const records = Array.from({ length: 4000 }, (_, index) => record("id-" + index)), next = record("next", "pending");
      const size = () => JSON.stringify({ version: 1, sessionId: "session-1", records: [...records, next] }).length;
      // Pad earlier IDs until the reservation itself fits with five characters to spare.
      let spare = 1024 * 1024 - 5 - size();
      for (const item of records) { const length = Math.min(512, item.id.length + spare); spare -= length - item.id.length; item.id = item.id.padEnd(length, "x"); }
      expect(size()).toBe(1024 * 1024 - 5);
      const storage = seeded(records), value = ledger(storage);
      value.reserve("next", next.binding, identity);
      expect(() => value.finish("next", "committed_unverified")).not.toThrow();
      expect(read(storage).records.at(-1)).toMatchObject({ id: "next", outcome: "committed_unverified" });
    });
    it("refuses and keeps the stored ledger when nothing can be compacted", () => {
      const storage = seeded(Array.from({ length: Ledger.MAX_OPERATIONS }, (_, index) => record("id-" + index, "unknown")));
      const before = storage.values.get(Ledger.STORAGE_KEY), value = ledger(storage);
      expect(() => value.reserve("next", digest("next"), identity)).toThrow(expect.objectContaining({ code: "UXP_OPERATION_LEDGER_FULL" }));
      expect(storage.values.get(Ledger.STORAGE_KEY)).toBe(before);
      expect(value.get("id-0", digest("id-0"))).toMatchObject({ outcome: "unknown" });
      expect(value.get("next", digest("next"))).toBeNull();
    });
    it("refuses instead of forgetting once the fingerprint list is full", () => {
      const retired = Array.from({ length: Ledger.MAX_RETIRED }, (_, index) => index.toString(16).padStart(12, "0")).join("");
      const free = 1024 * 1024 - JSON.stringify({ version: 2, sessionId: "session-1", records: [], retired }).length;
      const value = ledger(seeded(Array.from({ length: Math.floor(free / (JSON.stringify(record("id-1000")).length + 1)) }, (_, index) => record("id-" + (1000 + index))), { version: 2, retired }));
      expect(() => value.reserve("next", digest("next"), identity)).toThrow(expect.objectContaining({ code: "UXP_OPERATION_LEDGER_FULL" }));
      expect(value.get("id-1000", digest("id-1000"))).toMatchObject({ outcome: "verified" });
    });
    it("restores the in-memory ledger when the compacted copy cannot be stored", () => {
      const storage = seeded(named(Ledger.MAX_OPERATIONS)), value = ledger(storage);
      const write = storage.setItem;
      storage.setItem = () => { throw new Error("quota"); };
      expect(() => value.reserve("next", digest("next"), identity)).toThrow(/no new host mutation/);
      storage.setItem = write;
      expect(value.get("id-0", digest("id-0"))).toMatchObject({ outcome: "verified" });
      expect(read(storage).records).toHaveLength(Ledger.MAX_OPERATIONS);
    });
    it("matches fingerprints only on entry boundaries", () => {
      const target = digest("retired-operation:wanted").slice(7, 19);
      const shifted = "0" + target + "0".repeat(11);
      expect(ledger(seeded([], { version: 2, retired: shifted })).get("wanted", digest("wanted"))).toBeNull();
      expect(() => ledger(seeded([], { version: 2, retired: shifted + target })).get("wanted", digest("wanted"))).toThrow(/already consumed/);
    });
    it.each([
      ["a version 1 ledger with fingerprints", { version: 1, retired: "0".repeat(12) }],
      ["a version 2 ledger without them", { version: 2 }],
      ["a partial fingerprint", { version: 2, retired: "0".repeat(13) }],
      ["non-hex fingerprints", { version: 2, retired: "z".repeat(12) }],
      ["an unknown version", { version: 3, retired: "" }],
    ])("blocks edits on %s", (_name, extra) => {
      expect(ledger(seeded([], extra)).inspect(identity)).toMatchObject({ ledgerCorrupt: true });
    });
    it("treats a vanished compacted ledger as unreadable", () => {
      const storage = seeded([], { version: 2, retired: "0".repeat(12) }), value = ledger(storage);
      storage.values.clear();
      expect(() => value.assertReady(identity)).toThrow(/unknown outcome/);
    });
  });
  it("refreshes durable bindings across separate panel contexts without overwriting consumed IDs", () => {
    const storage = stored(), first = ledger(storage), second = ledger(storage);
    const binding = first.bind("test.mutate", { value: 1 }, identity);
    first.reserve("shared-id", binding, identity); first.finish("shared-id", "verified");
    expect(second.get("shared-id", binding)).toMatchObject({ outcome: "verified" });
    expect(() => second.reserve("shared-id", binding, identity)).toThrow(/already reserved/);
    const next = second.bind("test.mutate", { value: 2 }, identity);
    second.reserve("another", next, identity); second.finish("another", "verified");
    expect(first.get("another", next)).toMatchObject({ outcome: "verified" });
    expect(first.get("shared-id", binding)).toMatchObject({ outcome: "verified" });
    storage.values.clear(); expect(() => first.assertReady(identity)).toThrow(/unknown outcome/);
  });
  it("disables production mutations when persistent panel storage is unavailable", () => {
    const value = Ledger.createOperationLedger({ digest, requireDurability: true });
    expect(value.durable).toBe(false);
    expect(() => value.reserve("unsupported", digest("unsupported"), identity)).toThrow(/Persistent operation storage is unavailable/);
  });
});
describe("registry transport fault behavior", () => {
  it("edits again after a full ledger without rerunning an old operation", async () => {
    const storage = stored(), first = host(storage);
    await first.registry.dispatch("test.mutate", { operationId: "old", value: 1 });
    const state = JSON.parse(storage.values.get(Ledger.STORAGE_KEY)!);
    while (state.records.length < Ledger.MAX_OPERATIONS) state.records.push({ ...state.records[0], id: "filler-" + state.records.length });
    storage.setItem(Ledger.STORAGE_KEY, JSON.stringify(state));
    const restored = host(storage);
    await expect(restored.registry.dispatch("test.mutate", { operationId: "new", value: 2 })).resolves.toMatchObject({ value: 2 });
    await expect(restored.registry.dispatch("test.mutate", { value: 3 })).resolves.toMatchObject({ value: 3 });
    await expect(restored.registry.dispatch("test.mutate", { operationId: "old", value: 1 })).rejects.toMatchObject({ code: "UXP_OPERATION_CONSUMED", noHostDispatch: true });
    expect(restored.mutation).toHaveBeenCalledTimes(2);
  });
  it("refuses caller IDs in the panel's own anonymous namespace", async () => {
    const value = host();
    await expect(value.registry.dispatch("test.mutate", { operationId: "anonymous:panel:1" })).rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT", noHostDispatch: true });
    expect(value.mutation).not.toHaveBeenCalled();
  });
  it("keeps a write followed by a typed validation error unknown and consumed", async () => {
    const value = host(); let nativeWrites = 0;
    value.mutation.mockImplementationOnce(async () => {
      nativeWrites++;
      throw Object.assign(new Error("typed error after host write"), { code: "UXP_INVALID_ARGUMENT" });
    });
    await expect(value.registry.dispatch("test.mutate", { operationId: "write-then-error" })).rejects.toMatchObject({ code: "UXP_INVALID_ARGUMENT" });
    await expect(value.registry.dispatch("test.mutate", { operationId: "write-then-error" })).rejects.toMatchObject({ code: "UXP_OPERATION_CONSUMED" });
    await expect(value.registry.dispatch("test.mutate", { operationId: "dependent" })).rejects.toMatchObject({ code: "UXP_RECOVERY_REQUIRED", noHostDispatch: true, dispatchEvidence: "panel_pre_dispatch" });
    expect(nativeWrites).toBe(1);
  });
  it("rejects changed arguments and concurrent IDs without a second mutation", async () => {
    const value = host(); let release = () => {};
    value.mutation.mockImplementationOnce(async () => { await new Promise<void>((resolve) => { release = resolve; }); return { value: 1, outcome: "verified" }; });
    const first = value.registry.dispatch("test.mutate", { operationId: "same", value: 1 });
    await vi.waitFor(() => expect(value.mutation).toHaveBeenCalledOnce());
    await expect(value.registry.dispatch("test.mutate", { operationId: "same", value: 2 })).rejects.toMatchObject({ code: "UXP_OPERATION_CONFLICT" });
    const duplicate = value.registry.dispatch("test.mutate", { value: 1, operationId: "same" }); release();
    await expect(first).resolves.toMatchObject({ value: 1 }); await expect(duplicate).resolves.toMatchObject({ replayed: true });
    expect(value.mutation).toHaveBeenCalledOnce();
    value.sequence.guid = "different";
    await expect(value.registry.dispatch("test.mutate", { operationId: "same", value: 1 })).rejects.toMatchObject({ code: "UXP_OPERATION_CONFLICT" });
  });
  it("survives post-write throws, panel reload, reconciliation and result-cache expiry", async () => {
    const storage = stored(), first = host(storage);
    first.mutation.mockRejectedValueOnce(new Error("host wrote, reply lost"));
    await expect(first.registry.dispatch("test.mutate", { operationId: "uncertain", value: 1 })).rejects.toThrow(/reply lost/);
    const restored = host(storage);
    await expect(restored.registry.dispatch("test.mutate", { operationId: "uncertain", value: 1 })).rejects.toMatchObject({ code: "UXP_OPERATION_CONSUMED" });
    await expect(restored.registry.dispatch("test.mutate", { operationId: "new", value: 2 })).rejects.toMatchObject({ code: "UXP_RECOVERY_REQUIRED" });
    const inspection = await restored.registry.dispatch("operations.recovery.inspect", {});
    await restored.registry.dispatch("operations.recovery.acknowledge", { expectedRecoveryRevision: inspection.recoveryRevision, expectedIdentityRevision: inspection.identityRevision, operationIds: inspection.operations.map((item: { id: string }) => item.id), reviewed: true });
    await restored.registry.dispatch("test.mutate", { operationId: "new", value: 2 });
    for (let index = 0; index < 256; index++) await restored.registry.dispatch("test.mutate", { operationId: "cache-" + index, value: index });
    await expect(restored.registry.dispatch("test.mutate", { operationId: "new", value: 2 })).rejects.toMatchObject({ code: "UXP_OPERATION_CONSUMED" });
    expect(restored.mutation).toHaveBeenCalledTimes(257);
  });
  it("fails incompatible command and receipt schemas before dispatch", () => {
    for (const field of ["commandSchemaVersion", "receiptVersion"]) expect(() => Protocol.parseCommand({ protocolVersion: 2, type: "command", command: "test.mutate", [field]: 99 })).toThrow(/matching MCP panel/);
    expect(Protocol.parseCommand({ protocolVersion: 2, type: "command", command: "test.mutate", commandSchemaVersion: 1, receiptVersion: 1 }).command).toBe("test.mutate");
  });
});
