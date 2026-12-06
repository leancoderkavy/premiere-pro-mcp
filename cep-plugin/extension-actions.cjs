/* Extension actions: run actions that another CEP extension declares, over CEP events.
 *
 * Some panels expose their own operations to agents (VoxMark: transcribe a sequence, import or
 * export an SRT). They declare them in a manifest inside their extension bundle and answer
 * requests sent as APPLICATION-scope CEP events. The protocol is the Chroma "product automation"
 * contract v1, which the chroma-ae MCP uses for After Effects:
 * https://github.com/jameslashmar/chroma-ae-mcp/blob/main/docs/PRODUCT-AUTOMATION.md
 * This module is the Premiere caller side of it.
 *
 * Discovery: a bundle opts in for Premiere by shipping mcp/actions.ppro.json (same format as the
 * contract's mcp/actions.json, which is After Effects' and is ignored here, because its actions
 * target AE comps). Skills (mcp/skills/<name>/SKILL.md) are listed with their paths.
 *
 * Transport (both directions JSON strings, every message { v: 1, id }):
 *   ping/pong       london.chroma.automation.ping / .pong
 *   request         -> { v, id, product, action, args, deadline_ms }
 *   ack             <- { accepted: true } or { accepted: false, error }: a refusal, no response follows
 *   progress        <- { pct?, note? }: extends the wait to at least 60 s ahead
 *   response        <- { ok, result | error, wrote }: exactly one per accepted request
 * No ack in 2 s: ask CEP to open the product's panel, ping every 500 ms for up to 15 s until a
 * ready pong, send the request once more with the same id, wait 2 s, else panel_not_ready.
 * The deadline runs from the ack, with 10 s of grace; hard cap twice the timeout (<= 30 min).
 *
 * Loaded as a plain <script> in the panel and with require() in tests. The CEP runtime and Node's
 * fs/path are always passed in. */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.MCPExtensionActions = api;
}(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var PROTOCOL = 1;
  var MANIFEST = "actions.ppro.json";
  var EVT = {
    ping: "london.chroma.automation.ping",
    pong: "london.chroma.automation.pong",
    request: "london.chroma.automation.request",
    ack: "london.chroma.automation.ack",
    progress: "london.chroma.automation.progress",
    response: "london.chroma.automation.response",
  };
  var T = { ack: 2000, open: 15000, pingEvery: 500, grace: 10000, progressFloor: 60000, cap: 1800000, maxTimeout: 1800000, defaultTimeout: 120000 };
  var PRODUCT_RE = /^[a-z][a-z0-9]*(_[a-z0-9]+)*$/;
  var ACTION_RE = /^[a-z][a-z0-9_]*$/;
  var MAX_MANIFEST_BYTES = 1024 * 1024;
  var MAX_DATA_CHARS = 4 * 1024 * 1024;

  // ── Manifests ───────────────────────────────────────────────────────────────
  function bundleRoot(ext, env) {
    if (ext.basePath) return String(ext.basePath);
    if (!ext.mainPath) return null;
    var dir = env.path.dirname(String(ext.mainPath).replace(/^file:\/+/i, ""));
    for (var i = 0; i < 6 && dir; i++) {
      if (env.fs.existsSync(env.path.join(dir, "CSXS", "manifest.xml"))) return dir;
      var up = env.path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    return null;
  }

  function versionParts(v) {
    return String(v).split(/[+-]/)[0].split(".").map(function (n) { return parseInt(n, 10) || 0; });
  }
  function newer(a, b) {
    var x = versionParts(a), y = versionParts(b);
    for (var i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
    }
    return false;
  }

  // The manifest's problems ([] = usable). Any problem rejects the whole manifest.
  function checkManifest(m, bundleIds) {
    var out = [];
    if (!m || typeof m !== "object") return ["not a JSON object"];
    if (m.schema !== 1) out.push("schema must be 1");
    if (typeof m.product !== "string" || !PRODUCT_RE.test(m.product) || m.product.length > 40) out.push("product must be a lowercase name");
    if (typeof m.name !== "string" || !m.name || m.name.length > 80) out.push("name must be 1-80 characters");
    if (typeof m.version !== "string" || !/^[0-9A-Za-z.+-]{1,40}$/.test(m.version)) out.push("version missing or malformed");
    if (typeof m.panel_extension_id !== "string" || bundleIds.indexOf(m.panel_extension_id) < 0) out.push("panel_extension_id must be an extension of the same bundle");
    if (!Array.isArray(m.actions) || m.actions.length > 100) { out.push("actions must be an array of at most 100"); return out; }
    var names = {};
    for (var i = 0; i < m.actions.length; i++) {
      var a = m.actions[i] || {};
      var n = String(a.name || "");
      if (!ACTION_RE.test(n) || n.length > 64) out.push("bad action name " + n);
      if (names[n]) out.push("duplicate action " + n);
      names[n] = true;
      if (typeof a.writes !== "boolean") out.push(n + ": writes must be a boolean");
      if (a.timeout_ms !== undefined && !(Number.isInteger(a.timeout_ms) && a.timeout_ms >= 1000 && a.timeout_ms <= T.maxTimeout)) out.push(n + ": timeout_ms must be 1000-1800000");
      if (typeof a.description !== "string" || !a.description || a.description.length > 1024) out.push(n + ": description must be 1-1024 characters");
      if (!a.input_schema || a.input_schema.type !== "object") out.push(n + ": input_schema must be an object schema");
    }
    return out;
  }

  function readSkills(base, product, env) {
    var dir = env.path.join(base, "mcp", "skills");
    var prefix = product.replace(/_/g, "-");
    var out = [];
    var entries = [];
    try { entries = env.fs.readdirSync(dir).slice(0, 100); } catch (e) { return out; }
    for (var i = 0; i < entries.length; i++) {
      var file = env.path.join(dir, entries[i], "SKILL.md");
      var text;
      try {
        if (env.fs.statSync(file).size > 2 * 1024 * 1024) continue;
        text = String(env.fs.readFileSync(file, "utf8")).replace(/^﻿/, "").replace(/\r\n/g, "\n");
      } catch (e) { continue; }
      var fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
      if (!fm) continue;
      var name = (/^name:\s*(.+)$/m.exec(fm[1]) || [])[1];
      var desc = (/^description:\s*(.+)$/m.exec(fm[1]) || [])[1];
      name = name ? name.trim() : "";
      if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || (name !== prefix && name.indexOf(prefix + "-") !== 0)) continue;
      out.push({ name: name, description: desc ? desc.trim() : "", path: file });
    }
    return out;
  }

  /** Every installed bundle that ships mcp/actions.ppro.json: { products, problems }. */
  function discover(cep, env) {
    var raw = cep.getExtensions(JSON.stringify([]));
    var list = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!Array.isArray(list)) list = [];
    var bundles = {};
    for (var i = 0; i < list.length; i++) {
      var ext = list[i];
      if (!ext || !ext.id) continue;
      var base = bundleRoot(ext, env);
      if (!base) continue;
      var key = env.path.resolve(base).toLowerCase();
      if (!bundles[key]) bundles[key] = { base: base, ids: [] };
      bundles[key].ids.push(String(ext.id));
    }
    var products = {};
    var problems = [];
    Object.keys(bundles).forEach(function (key) {
      var b = bundles[key];
      var file = env.path.join(b.base, "mcp", MANIFEST);
      if (!env.fs.existsSync(file)) return;
      var m;
      try {
        if (env.fs.statSync(file).size > MAX_MANIFEST_BYTES) throw new Error("larger than 1 MiB");
        m = JSON.parse(String(env.fs.readFileSync(file, "utf8")).replace(/^﻿/, ""));
      } catch (e) {
        problems.push({ manifest: file, problems: ["unreadable: " + (e && e.message ? e.message : e)] });
        return;
      }
      var bad = checkManifest(m, b.ids);
      if (bad.length) { problems.push({ manifest: file, product: m && m.product, problems: bad }); return; }
      var entry = { product: m.product, name: m.name, version: m.version, panel_extension_id: m.panel_extension_id, folder: b.base, manifest: m };
      var prior = products[m.product];
      if (prior) {
        var keep = newer(m.version, prior.version) ? entry : prior;
        var drop = keep === entry ? prior : entry;
        problems.push({ manifest: env.path.join(drop.folder, "mcp", MANIFEST), product: m.product, problems: ["ignored: version " + drop.version + " is not the newest installed (" + keep.version + ")"] });
        products[m.product] = keep;
      } else {
        products[m.product] = entry;
      }
    });
    var names = Object.keys(products).sort();
    return {
      products: names.map(function (n) {
        var p = products[n];
        return {
          product: p.product, name: p.name, version: p.version, panel_extension_id: p.panel_extension_id, folder: p.folder,
          actions: p.manifest.actions.map(function (a) {
            return {
              name: a.name, title: a.title || a.name, description: a.description, writes: a.writes,
              timeout_ms: a.timeout_ms || T.defaultTimeout, input_schema: a.input_schema,
              output_schema: a.output_schema,
            };
          }),
          skills: readSkills(p.folder, p.product, env),
          _manifest: p.manifest,
        };
      }),
      problems: problems,
    };
  }

  // ── JSON Schema, the contract's subset ─────────────────────────────────────────
  function typeIs(t, v) {
    switch (t) {
      case "object": return !!v && typeof v === "object" && !Array.isArray(v);
      case "array": return Array.isArray(v);
      case "string": return typeof v === "string";
      case "boolean": return typeof v === "boolean";
      case "number": return typeof v === "number" && isFinite(v);
      case "integer": return typeof v === "number" && Number.isInteger(v);
      case "null": return v === null;
      default: return false;
    }
  }
  var UNCHECKED_APPLICATORS = ["patternProperties", "allOf", "anyOf", "oneOf", "not", "$ref", "if", "then", "else", "dependentSchemas", "unevaluatedProperties", "propertyNames"];
  /** null when valid, else a message naming the first problem. Checks less than JSON Schema, never more. */
  function validate(schema, value, at) {
    var field = at || "";
    var bad = function (msg) { return (field ? field + ": " : "") + msg; };
    if (!schema || typeof schema !== "object") return null;
    if (schema.type) {
      var types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(function (t) { return typeIs(t, value); })) return bad("must be " + types.join(" or "));
    }
    if (Array.isArray(schema.enum) && !schema.enum.some(function (e) { return e === value; })) {
      return bad("must be one of " + schema.enum.map(function (e) { return JSON.stringify(e); }).join(", "));
    }
    if (typeof value === "number") {
      if (typeof schema.minimum === "number" && value < schema.minimum) return bad("must be at least " + schema.minimum);
      if (typeof schema.maximum === "number" && value > schema.maximum) return bad("must be at most " + schema.maximum);
      if (typeof schema.exclusiveMinimum === "number" && !(value > schema.exclusiveMinimum)) return bad("must be greater than " + schema.exclusiveMinimum);
      if (typeof schema.exclusiveMaximum === "number" && !(value < schema.exclusiveMaximum)) return bad("must be less than " + schema.exclusiveMaximum);
    }
    if (Array.isArray(value) && schema.items && typeof schema.items === "object" && !Array.isArray(schema.items) && !schema.prefixItems && !schema.contains) {
      for (var i = 0; i < value.length; i++) {
        var r = validate(schema.items, value[i], field + "[" + i + "]");
        if (r) return r;
      }
    }
    if (typeIs("object", value)) {
      var props = schema.properties || {};
      var required = Array.isArray(schema.required) ? schema.required : [];
      for (var j = 0; j < required.length; j++) {
        if (value[required[j]] === undefined) return (field ? field + "." : "") + required[j] + ": is required";
      }
      var open = UNCHECKED_APPLICATORS.some(function (k) { return schema[k] !== undefined; });
      var keys = Object.keys(value);
      for (var k = 0; k < keys.length; k++) {
        var name = keys[k];
        var sub = (field ? field + "." : "") + name;
        if (Object.prototype.hasOwnProperty.call(props, name)) {
          var r2 = validate(props[name], value[name], sub);
          if (r2) return r2;
        } else if (schema.additionalProperties === false && !open) {
          return sub + ": is not an argument of this action";
        } else if (schema.additionalProperties && typeof schema.additionalProperties === "object" && !open) {
          var r3 = validate(schema.additionalProperties, value[name], sub);
          if (r3) return r3;
        }
      }
    }
    return null;
  }

  // ── Transport ────────────────────────────────────────────────────────────────
  function parse(data) {
    var v = data;
    if (typeof v === "string") {
      if (v.length > MAX_DATA_CHARS) return null;
      try { v = JSON.parse(v); } catch (e) { return null; }
    }
    return (v && typeof v === "object" && !Array.isArray(v) && v.v === PROTOCOL) ? v : null;
  }

  function context(cep) {
    var appId = "PPRO", extId = "";
    try { var envJ = JSON.parse(cep.getHostEnvironment()); if (envJ && envJ.appId) appId = String(envJ.appId); } catch (e) {}
    try { extId = String(cep.getExtensionId() || ""); } catch (e2) {}
    return { appId: appId, extId: extId };
  }

  // A full CSEvent: CEP silently drops an event whose appId is "" or whose appId/extensionId
  // key is missing (measured in AE 26.3, 2026-11-29, by the chroma-ae and VoxMark sessions).
  function emit(cep, ctx, type, obj) {
    cep.dispatchEvent({ type: type, scope: "APPLICATION", appId: ctx.appId || "PPRO", extensionId: ctx.extId || undefined, data: JSON.stringify(obj) });
  }

  function listen(cep, handlers) {
    var bound = [];
    Object.keys(handlers).forEach(function (type) {
      var fn = function (evt) { handlers[type](parse(evt && evt.data)); };
      cep.addEventListener(type, fn, null);
      bound.push([type, fn]);
    });
    return function off() {
      for (var i = 0; i < bound.length; i++) {
        try { cep.removeEventListener(bound[i][0], bound[i][1], null); } catch (e) {}
      }
    };
  }

  function newId() {
    return "ppmcp-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
  }

  /** Ping every product (or one) and collect pongs for `waitMs`: { product: pong }. */
  function ping(cep, product, waitMs) {
    var ctx = context(cep);
    var id = newId();
    var seen = {};
    return new Promise(function (resolve) {
      var off = listen(cep, (function () {
        var h = {};
        h[EVT.pong] = function (m) {
          if (!m || String(m.id) !== id || typeof m.product !== "string") return;
          if (product && m.product !== product) return;
          seen[m.product] = { version: m.version, licensed: m.licensed, ready: m.ready, busy: m.busy };
        };
        return h;
      })());
      emit(cep, ctx, EVT.ping, { v: PROTOCOL, id: id });
      setTimeout(function () { off(); resolve(seen); }, waitMs);
    });
  }

  function stateOf(pong) {
    if (!pong) return "not_answering";
    if (pong.licensed === false) return "not_licensed";
    if (pong.ready === false) return "not_ready";
    if (pong.busy) return "busy";
    return "ready";
  }

  /** list_extension_actions: the products, their actions and skills, and (ping) their panels' state. */
  function listActions(cep, env, payload) {
    var found = discover(cep, env);
    var out = found.products.map(function (p) {
      var copy = Object.assign({}, p);
      delete copy._manifest;
      if (!payload || !payload.includeSchemas) copy.actions = copy.actions.map(function (a) { var c = Object.assign({}, a); delete c.output_schema; return c; });
      return copy;
    });
    var result = function (states) {
      if (states) out.forEach(function (p) { p.panel = stateOf(states[p.product]); if (states[p.product]) p.panel_version = states[p.product].version; });
      return { success: true, data: { products: out, count: out.length, problems: found.problems, manifest_file: "mcp/" + MANIFEST } };
    };
    if (!payload || !payload.ping || !out.length) return result(null);
    return ping(cep, null, 1500).then(result);
  }

  /** call_extension_action: run one action. Resolves (never rejects) to a panel-command result. */
  function callAction(cep, env, payload, clock) {
    var now = (clock && clock.now) || function () { return Date.now(); };
    var found = discover(cep, env);
    var p = null;
    for (var i = 0; i < found.products.length; i++) if (found.products[i].product === payload.product) p = found.products[i];
    if (!p) {
      var known = found.products.map(function (x) { return x.product; });
      return Promise.resolve({ success: false, error: "No installed extension declares product \"" + payload.product + "\" for Premiere (mcp/" + MANIFEST + ")." + (known.length ? " Installed: " + known.join(", ") + "." : " None is installed."), data: { outcome: "not_applied", mutationOutcome: "not_applied", problems: found.problems } });
    }
    var spec = null;
    for (var j = 0; j < p.actions.length; j++) if (p.actions[j].name === payload.actionName) spec = p.actions[j];
    if (!spec) {
      return Promise.resolve({ success: false, error: p.name + " has no action \"" + payload.actionName + "\". Actions: " + p.actions.map(function (a) { return a.name; }).join(", ") + ".", data: { outcome: "not_applied", mutationOutcome: "not_applied" } });
    }
    var args = payload.args == null ? {} : payload.args;
    var invalid = validate(spec.input_schema, args);
    if (invalid) {
      return Promise.resolve({ success: false, error: "invalid_args: " + invalid, data: { product: p.product, action: spec.name, code: "invalid_args", outcome: "not_applied", mutationOutcome: "not_applied" } });
    }
    var timeout = Math.min(T.maxTimeout, Math.max(1000, payload.timeoutMs > 0 ? payload.timeoutMs : spec.timeout_ms));
    var id = typeof payload.requestId === "string" && payload.requestId ? payload.requestId : newId();
    var ctx = context(cep);
    var base = { product: p.product, version: p.version, action: spec.name, writes: spec.writes, request_id: id };

    return new Promise(function (resolve) {
      var acked = null;          // the ack message (or a progress/response counted as one)
      var lastPong = null;
      var notes = [];
      var timers = [];
      var deadlineAt = 0, capAt = 0;
      var done = false;
      var later = function (fn, ms) { var t = setTimeout(fn, ms); timers.push(t); return t; };

      function finish(res) {
        if (done) return;
        done = true;
        off();
        for (var k = 0; k < timers.length; k++) clearTimeout(timers[k]);
        resolve(res);
      }
      function outcomeOf(ok, wrote) {
        if (ok) return wrote ? "applied" : "no_op";
        return wrote ? "unknown" : "not_applied";
      }
      function mutation(outcome) {
        return outcome === "applied" ? "changed" : outcome === "unknown" ? "unknown" : "not_applied";
      }
      function fromResponse(m) {
        var ok = m.ok === true;
        var wrote = typeof m.wrote === "boolean" ? m.wrote : (ok ? true : null);
        var outcome = typeof m.ok !== "boolean" ? "unknown" : (wrote === null ? "unknown" : outcomeOf(ok, wrote));
        var result = m.result && typeof m.result === "object" ? m.result : (m.result === undefined ? null : m.result);
        var warnings = [].concat((result && Array.isArray(result.warnings)) ? result.warnings : [], Array.isArray(m.warnings) ? m.warnings : []);
        var data = Object.assign({}, base, {
          ok: ok, wrote: wrote, outcome: outcome, mutationOutcome: spec.writes || wrote ? mutation(outcome) : "not_applied",
          result: result, product_warnings: warnings.filter(function (w, i2) { return typeof w === "string" && warnings.indexOf(w) === i2; }).slice(0, 50),
        });
        if (typeof m.wrote !== "boolean") data.note = "The product's response had no boolean wrote.";
        if (!spec.writes && wrote === true) data.note = "A read-only action reported that it changed the project.";
        if (notes.length) data.progress = notes.slice(-5);
        if (ok) return finish({ success: true, data: data });
        var err = m.error && typeof m.error === "object" ? m.error : { code: "failed", message: "The product answered ok: false without an error." };
        data.code = /^[a-z0-9_]{1,64}$/.test(String(err.code)) ? String(err.code) : "failed";
        if (Array.isArray(err.next_steps)) data.next_steps = err.next_steps.slice(0, 10).map(function (s) { return String(s).slice(0, 500); });
        if (outcome === "unknown") data.recoveryRequired = true;
        finish({ success: false, error: data.code + ": " + String(err.message || data.code).slice(0, 2000), data: data });
      }
      function startDeadline() {
        var t0 = now();
        deadlineAt = t0 + timeout + T.grace;
        // Twice the timeout, at most 30 min, never less than the timeout plus the grace.
        capAt = t0 + Math.max(Math.min(2 * timeout, T.cap), timeout + T.grace);
        tick();
      }
      function tick() {
        if (done) return;
        var t = now();
        if (t >= Math.min(deadlineAt, capAt)) {
          var data = Object.assign({}, base, { ok: false, wrote: null, outcome: spec.writes ? "unknown" : "not_applied", mutationOutcome: spec.writes ? "unknown" : "not_applied", code: "timeout" });
          if (spec.writes) data.recoveryRequired = true;
          if (notes.length) data.progress = notes.slice(-5);
          return finish({ success: false, error: "timeout: " + p.name + " did not answer " + spec.name + " within its deadline (" + Math.round(timeout / 1000) + " s plus grace)." + (spec.writes ? " It may have changed the project: inspect Premiere before retrying." : ""), data: data });
        }
        later(tick, Math.min(1000, Math.min(deadlineAt, capAt) - t));
      }
      function onAck(m) {
        if (acked) return;
        acked = m;
        if (m.accepted === false) {
          var err = m.error && typeof m.error === "object" ? m.error : { code: "failed", message: "Refused." };
          var data = Object.assign({}, base, { ok: false, wrote: false, outcome: "not_applied", mutationOutcome: "not_applied", code: /^[a-z0-9_]{1,64}$/.test(String(err.code)) ? String(err.code) : "failed" });
          if (Array.isArray(err.next_steps)) data.next_steps = err.next_steps.slice(0, 10).map(function (s) { return String(s).slice(0, 500); });
          return finish({ success: false, error: data.code + ": " + String(err.message || data.code).slice(0, 2000), data: data });
        }
        startDeadline();
      }
      var handlers = {};
      handlers[EVT.ack] = function (m) { if (m && String(m.id) === id && m.product === p.product) onAck(m); };
      handlers[EVT.progress] = function (m) {
        if (!m || String(m.id) !== id) return;
        if (!acked) onAck({ accepted: true });
        if (typeof m.note === "string" && m.note) { if (notes[notes.length - 1] !== m.note) notes.push(m.note.slice(0, 500)); }
        deadlineAt = Math.max(deadlineAt, now() + T.progressFloor);
      };
      handlers[EVT.response] = function (m) {
        if (!m || String(m.id) !== id || m.product !== p.product) return;
        if (!acked) acked = { accepted: true };
        fromResponse(m);
      };
      handlers[EVT.pong] = function (m) {
        if (m && m.product === p.product) lastPong = { version: m.version, licensed: m.licensed, ready: m.ready, busy: m.busy };
      };
      var off = listen(cep, handlers);
      var request = { v: PROTOCOL, id: id, product: p.product, action: spec.name, args: args, deadline_ms: timeout };
      emit(cep, ctx, EVT.request, request);

      later(function () {
        if (acked || done) return;
        // No ack: open the product's panel once, wait for a ready pong, send once more.
        try { cep.requestOpenExtension(p.panel_extension_id, ""); } catch (e) {}
        var opened = now();
        var pingId = newId();
        var pollPong = function () {
          if (acked || done) return;
          if ((lastPong && lastPong.ready === true && lastPong.licensed !== false) || now() - opened >= T.open) {
            emit(cep, ctx, EVT.request, request);
            later(function () {
              if (acked || done) return;
              var why = !lastPong ? "the panel never answered a ping (it may not have opened)" :
                lastPong.licensed === false ? "the panel says it is not licensed" :
                lastPong.ready === false ? "the panel says it is not ready" :
                lastPong.busy ? "the panel says it is busy" : "the panel answered pings but not the request";
              var data = Object.assign({}, base, { ok: false, wrote: false, outcome: "not_applied", mutationOutcome: "not_applied", code: "panel_not_ready", last_pong: lastPong });
              data.next_steps = ["Open the " + p.name + " panel in Premiere (Window > Extensions) and check it is licensed, then retry with the same request_id: the product never runs an id twice."];
              finish({ success: false, error: "panel_not_ready: " + p.name + " did not take the request: " + why + ".", data: data });
            }, T.ack);
            return;
          }
          emit(cep, ctx, EVT.ping, { v: PROTOCOL, id: pingId });
          later(pollPong, T.pingEvery);
        };
        pollPong();
      }, T.ack);
    });
  }

  return {
    PROTOCOL: PROTOCOL, MANIFEST: MANIFEST, EVT: EVT, TIMING: T,
    discover: discover, checkManifest: checkManifest, validate: validate,
    listActions: listActions, callAction: callAction, ping: ping,
  };
}));
