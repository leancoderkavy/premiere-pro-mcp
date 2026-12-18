(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PremiereMcpOperationLedger = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";
  const STORAGE_KEY = "premiere-mcp.operation-ledger.v1";
  const MAX_OPERATIONS = 4096;
  const MAX_STORAGE_CHARS = 1024 * 1024;
  // Finished operations leave the record list when it fills up. Named IDs stay
  // refused through a short fixed-width fingerprint; a chance fingerprint match
  // can only refuse an unused ID, never allow a consumed one.
  const ANONYMOUS_PREFIX = "anonymous:";
  const RECENT_OPERATIONS = 256;
  const FINGERPRINT_CHARS = 12;
  const MAX_RETIRED = 65536;
  // A reservation must leave room for its longest outcome, because the outcome
  // is written after Premiere has already changed.
  const OUTCOME_HEADROOM_CHARS = 32;
  function failure(code, message) { const error = new Error(message); error.code = code; return error; }
  function createSecureSessionId(prefix) {
    // These global UXP Crypto APIs are documented since UXP 6.2 (Premiere
    // 25.6 includes UXP 8.1). Never substitute time or Math.random for entropy.
    // https://developer.adobe.com/premiere-pro/uxp/uxp-api/reference-js/global-members/crypto/crypto
    const crypto = typeof globalThis !== "undefined" && globalThis.crypto;
    if (crypto && typeof crypto.randomUUID === "function") {
      try {
        const uuid = crypto.randomUUID();
        if (typeof uuid === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(uuid)) return prefix + "-" + uuid;
      } catch (_) {}
    }
    if (crypto && typeof crypto.getRandomValues === "function") {
      try {
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        let hex = "";
        for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
        return prefix + "-" + hex;
      } catch (_) {}
    }
    throw failure("UXP_SECURE_IDENTITY_UNAVAILABLE", "Documented UXP cryptographic entropy is unavailable; mutations are disabled until the panel runs in a supported host");
  }
  function canonical(value, depth) {
    if ((depth || 0) > 32) throw failure("UXP_INVALID_ARGUMENT", "Invocation exceeds maximum object depth");
    if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
    if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
    if (Array.isArray(value)) return "[" + value.map((item) => canonical(item, (depth || 0) + 1)).join(",") + "]";
    if (value && typeof value === "object") {
      const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
      if (keys.length > 4096) throw failure("UXP_INVALID_ARGUMENT", "Invocation has too many fields");
      return "{" + keys.map((key) => JSON.stringify(key) + ":" + canonical(value[key], (depth || 0) + 1)).join(",") + "}";
    }
    throw failure("UXP_INVALID_ARGUMENT", "Invocation must contain finite JSON values");
  }
  function createOperationLedger(options) {
    const storage = options.storage;
    const digest = options.digest;
    const durable = !!(storage && typeof storage.getItem === "function" && typeof storage.setItem === "function");
    // Explicit sessionId is a dependency-injected fixture identity. Production
    // supplies no override; reloads retain their validated durable binding.
    let sessionId = options.sessionId || null;
    if (sessionId && (typeof sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(sessionId))) throw failure("UXP_INVALID_ARGUMENT", "Invalid injected operation session identity");
    const records = new Map();
    let retired = "";
    let corrupt = false;
    function fingerprint(id) { return digest("retired-operation:" + id).slice(7, 7 + FINGERPRINT_CHARS); }
    function isRetired(id) {
      if (!retired) return false;
      const wanted = fingerprint(id);
      for (let at = retired.indexOf(wanted); at !== -1; at = retired.indexOf(wanted, at + 1)) if (at % FINGERPRINT_CHARS === 0) return true;
      return false;
    }
    // Nothing can replay a finished anonymous operation: its ID is unique to one
    // panel load and callers cannot supply that prefix. Pending and unknown
    // records always stay.
    function compact() {
      const finished = Array.from(records.values()).filter((item) => item.outcome !== "pending" && item.outcome !== "unknown");
      for (const record of finished) if (record.id.startsWith(ANONYMOUS_PREFIX)) records.delete(record.id);
      const named = finished.filter((item) => !item.id.startsWith(ANONYMOUS_PREFIX));
      const room = MAX_RETIRED - retired.length / FINGERPRINT_CHARS;
      for (const record of named.slice(0, Math.min(room, Math.max(0, named.length - RECENT_OPERATIONS)))) {
        retired += fingerprint(record.id);
        records.delete(record.id);
      }
    }
    function refresh(initial) {
      if (!durable) return;
      try {
        const raw = storage.getItem(STORAGE_KEY);
        if (raw) {
          if (raw.length > MAX_STORAGE_CHARS) throw new Error("Oversized ledger");
          const value = JSON.parse(raw);
          const incomingRetired = value.version === 2 ? value.retired : "";
          if (![1, 2].includes(value.version) || typeof incomingRetired !== "string" || incomingRetired.length % FINGERPRINT_CHARS !== 0 || incomingRetired.length > MAX_RETIRED * FINGERPRINT_CHARS || !/^[a-f0-9]*$/.test(incomingRetired) || typeof value.sessionId !== "string" || !/^[A-Za-z0-9._:-]{1,256}$/.test(value.sessionId) || !Array.isArray(value.records) || value.records.length > MAX_OPERATIONS || Object.keys(value).some((key) => !(value.version === 2 ? ["version", "sessionId", "records", "retired"] : ["version", "sessionId", "records"]).includes(key))) throw new Error("Invalid ledger");
          sessionId = value.sessionId;
          const incoming = new Map();
          for (const record of value.records) {
            if (!record || typeof record.id !== "string" || !/^[A-Za-z0-9._:-]{1,512}$/.test(record.id) || incoming.has(record.id) || Object.keys(record).some((key) => !["id", "binding", "scope", "outcome"].includes(key)) || !/^sha256:[a-f0-9]{64}$/.test(record.binding) || !/^sha256:[a-f0-9]{64}$/.test(record.scope) || !["pending", "unknown", "consumed", "verified", "committed", "committed_unverified", "failed", "not_applied"].includes(record.outcome)) throw new Error("Invalid ledger record");
            // A persisted reservation has no trustworthy terminal response after reload.
            const previous = records.get(record.id);
            incoming.set(record.id, { ...record, outcome: record.outcome === "pending" ? !initial && previous && previous.outcome === "pending" && previous.binding === record.binding ? "pending" : "unknown" : record.outcome });
          }
          records.clear();
          for (const [id, record] of incoming) records.set(id, record);
          retired = incomingRetired;
        } else if (records.size > 0 || retired) corrupt = true;
      } catch (_) { corrupt = true; }
    }
    refresh(true);
    if (!sessionId) { try { sessionId = createSecureSessionId("panel"); } catch (_) {} }
    function assertSecureIdentity() {
      if (!sessionId) throw failure("UXP_SECURE_IDENTITY_UNAVAILABLE", "Documented UXP cryptographic entropy is unavailable; no host mutation was dispatched");
    }
    function serialize() {
      const value = { version: retired ? 2 : 1, sessionId, records: Array.from(records.values()) };
      return JSON.stringify(retired ? { ...value, retired } : value);
    }
    function ledgerFull() { return failure("UXP_OPERATION_LEDGER_FULL", "Operation ledger is full and has no finished operations left to compact; consumed IDs are never forgotten, so no new host mutation was dispatched. Restarting or reconnecting does not free space"); }
    function overCapacity() { return records.size > MAX_OPERATIONS || durable && serialize().length + OUTCOME_HEADROOM_CHARS > MAX_STORAGE_CHARS; }
    function persist() {
      assertSecureIdentity();
      if (!storage || typeof storage.setItem !== "function") return;
      const raw = serialize();
      if (raw.length > MAX_STORAGE_CHARS) throw ledgerFull();
      try { storage.setItem(STORAGE_KEY, raw); } catch (_) { throw failure("UXP_OPERATION_LEDGER_UNAVAILABLE", "Cannot preserve operation reservation; no new host mutation was dispatched"); }
    }
    function scope(identity) { return digest(canonical({ backend: "uxp", sessionId, project: identity.projectGuid || null })); }
    function bind(command, args, identity) { refresh(false); assertSecureIdentity(); return digest(canonical({ version: 1, backend: "uxp", sessionId, command, args, identity })); }
    function inspect(identity) {
      refresh(false);
      const targetScope = scope(identity);
      const operations = Array.from(records.values()).filter((item) => item.scope === targetScope && (item.outcome === "unknown" || item.outcome === "pending"));
      const value = { version: 1, backend: "uxp", sessionId, projectGuid: identity.projectGuid || null, recoveryRequired: corrupt || operations.length > 0, ledgerCorrupt: corrupt, operations };
      return { ...value, recoveryRevision: digest(canonical(value)), identityRevision: digest(canonical(identity)) };
    }
    return {
      get sessionId() { return sessionId; },
      get secureIdentityAvailable() { return !!sessionId; },
      durable,
      bind,
      get(id, binding) {
        refresh(false);
        const record = records.get(id);
        if (record && record.binding !== binding) throw failure("UXP_OPERATION_CONFLICT", "Operation ID is bound to different arguments, project, sequence, or command; inspect current state and use a new reviewed operation ID");
        if (!record && isRetired(id)) throw failure("UXP_OPERATION_CONSUMED", "Operation ID was already consumed by an earlier operation. Inspect current state; replay is not authorized");
        return record || null;
      },
      assertReady(identity) { if (inspect(identity).recoveryRequired) throw failure("UXP_RECOVERY_REQUIRED", "An earlier mutation has unknown outcome. Inspect operation recovery and current project state before acknowledging reviewed reconciliation"); },
      reserve(id, binding, identity) {
        refresh(false);
        assertSecureIdentity();
        if (records.has(id) || isRetired(id)) throw failure("UXP_OPERATION_CONSUMED", "Operation ID was already reserved by another panel context; inspect its outcome before proceeding");
        if (options.requireDurability === true && !durable) throw failure("UXP_OPERATION_LEDGER_UNAVAILABLE", "Persistent operation storage is unavailable; no host mutation was dispatched");
        if (corrupt) throw failure("UXP_RECOVERY_REQUIRED", "Stored operation ledger cannot be validated; mutations are blocked");
        const record = { id, binding, scope: scope(identity), outcome: "pending" };
        const before = { records: Array.from(records), retired };
        records.set(id, record);
        try {
          if (overCapacity()) compact();
          if (overCapacity()) throw ledgerFull();
          persist();
        } catch (error) {
          records.clear();
          for (const [key, value] of before.records) records.set(key, value);
          retired = before.retired;
          throw error;
        }
      },
      finish(id, outcome) { refresh(false); const record = records.get(id); if (record) { record.outcome = ["verified", "committed", "committed_unverified", "failed", "not_applied"].includes(outcome) ? outcome : "unknown"; persist(); } },
      unknown(id) { refresh(false); const record = records.get(id); if (record) { record.outcome = "unknown"; persist(); } },
      releasePreflight(id) { refresh(false); records.delete(id); persist(); },
      inspect,
      acknowledge(identity, args) {
        const view = inspect(identity);
        if (corrupt) throw failure("UXP_RECOVERY_REQUIRED", "Corrupt operation ledger requires manual repair; acknowledgement cannot discard it");
        if (args.reviewed !== true || args.expectedRecoveryRevision !== view.recoveryRevision || args.expectedIdentityRevision !== view.identityRevision || canonical(args.operationIds) !== canonical(view.operations.map((item) => item.id))) throw failure("UXP_STALE_RECOVERY", "Reviewed recovery must match the latest inspected operation IDs, revision, and current host identity");
        for (const record of view.operations) records.get(record.id).outcome = "consumed";
        persist();
        return { acknowledged: true, replayAuthorized: false, reconciledOperationIds: view.operations.map((item) => item.id), recoveryRequired: false, boundary: "user_reviewed_current_host_state", outcome: "verified" };
      }
    };
  }
  return { createOperationLedger, createSecureSessionId, canonical, STORAGE_KEY, MAX_OPERATIONS, MAX_RETIRED, ANONYMOUS_PREFIX };
});
