/* Panel-side commands: the few things only the CEP panel itself can do, because
 * they need the panel's CEP runtime (window.__adobe_cep__) rather than Premiere's
 * ExtendScript engine. Listing installed extensions and opening one are the first.
 *
 * The server publishes these as cmd_<id>.jsx files like any other command, but the
 * file holds ONLY the marker line and a JSON payload: no helper bootstrap. Every
 * ExtendScript command starts with that bootstrap, so a file that begins with the
 * marker cannot be an ExtendScript command, and an ExtendScript command can never
 * be mistaken for one. Loaded as a plain <script> in the panel and with require()
 * in tests; the CEP runtime is always passed in. */
(function (root, factory) {
  var api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.MCPPanelCommands = api;
}(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var MARKER = "/* @panel-command */";

  function isPanelCommand(script) {
    return typeof script === "string" && script.indexOf(MARKER) === 0;
  }

  function installedExtensions(cep) {
    if (!cep || typeof cep.getExtensions !== "function") return null;
    var raw = cep.getExtensions(JSON.stringify([]));
    var list = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(list) ? list : [];
  }

  function summary(ext) {
    return {
      id: ext.id,
      name: ext.name,
      windowType: ext.windowType,
      isActive: ext.isActive === true,
    };
  }

  function listExtensions(cep) {
    var list = installedExtensions(cep);
    if (!list) return { success: false, error: "This CEP runtime cannot list extensions." };
    var out = [];
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id) out.push(summary(list[i]));
    return { success: true, data: { extensions: out, count: out.length } };
  }

  function openExtension(cep, extensionId, params) {
    if (typeof extensionId !== "string" || !extensionId.trim()) {
      return { success: false, error: "extension_id must be a non-empty extension ID." };
    }
    extensionId = extensionId.trim();
    var list = installedExtensions(cep);
    if (!list || typeof cep.requestOpenExtension !== "function") {
      return { success: false, error: "This CEP runtime cannot open extensions." };
    }
    var found = null;
    for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === extensionId) found = list[i];
    if (!found) {
      return { success: false, error: "Extension is not installed: " + extensionId + ". Use list_extensions to see installed IDs." };
    }
    cep.requestOpenExtension(extensionId, typeof params === "string" ? params : "");
    return {
      success: true,
      data: {
        extensionId: extensionId,
        wasActive: found.isActive === true,
        requested: true,
        verified: false,
        outcome: "committed_unverified",
        verification: "api-call",
        limitation: "CEP has no panel-visibility getter; check the visible panel in Premiere Pro.",
      },
    };
  }

  // Extension actions (extension-actions.cjs): the panel global, or require() in tests.
  function extensionActions() {
    var g = typeof globalThis !== "undefined" ? globalThis : this;
    if (g && g.MCPExtensionActions) return g.MCPExtensionActions;
    if (typeof require === "function") { try { return require("./extension-actions.cjs"); } catch (e) {} }
    return null;
  }

  function message(e) {
    return e && e.message ? e.message : String(e);
  }

  // An async command's promise, made to resolve with a result whatever happens. A call that
  // may have reached another panel cannot claim it did nothing, so its failure is unknown.
  function settle(promise, outcomeUnknown) {
    return Promise.resolve(promise).then(null, function (e) {
      var failed = { success: false, error: "Panel command failed: " + message(e) };
      if (outcomeUnknown) failed.data = { outcome: "unknown", mutationOutcome: "unknown", recoveryRequired: true };
      return failed;
    });
  }

  /** Runs `produce` (a call to run) and hands exactly one result to io.finish, on every path:
   * a plain result, a resolved or rejected Promise, or a synchronous throw. While a Promise is
   * pending, io.beat runs every io.beatMs (the busy heartbeat); its interval is cleared and
   * io.endBusy runs before io.finish. io: { finish, beat, endBusy?, beatMs?, setInterval?, clearInterval? }. */
  function deliver(produce, io) {
    var setI = io.setInterval || setInterval;
    var clearI = io.clearInterval || clearInterval;
    var nothing = { success: false, error: "Panel command returned nothing." };
    var out;
    try {
      out = produce();
    } catch (e) {
      out = { success: false, error: "Panel command failed: " + message(e) };
    }
    if (!out || typeof out.then !== "function") {
      io.finish(out && typeof out === "object" ? out : nothing);
      return false;
    }
    var settled = false;
    var timer = null;
    function done(result) {
      if (settled) return;
      settled = true;
      try { if (timer !== null) clearI(timer); } catch (e) {}
      try { if (io.endBusy) io.endBusy(); } catch (e2) {}
      io.finish(result && typeof result === "object" ? result : nothing);
    }
    try {
      timer = setI(function () { try { io.beat(); } catch (e) {} }, io.beatMs || 2000);
    } catch (e3) {
      timer = null;
    }
    try {
      out.then(done, function (e) { done({ success: false, error: "Panel command failed: " + message(e) }); });
    } catch (e4) {
      done({ success: false, error: "Panel command failed: " + message(e4) });
    }
    return true;
  }

  /** Runs one panel command file's contents. Never throws: a failure is a result.
   * Most commands answer at once; the extension-action ones return a Promise of the result
   * (`env` carries Node's fs and path for them). */
  function run(script, cep, env) {
    var payload;
    try {
      payload = JSON.parse(script.slice(MARKER.length));
    } catch (e) {
      return { success: false, error: "Panel command payload is not valid JSON." };
    }
    try {
      if (payload && payload.action === "list_extensions") return listExtensions(cep);
      if (payload && payload.action === "open_extension") return openExtension(cep, payload.extensionId, payload.params);
      if (payload && (payload.action === "list_extension_actions" || payload.action === "call_extension_action")) {
        var ea = extensionActions();
        if (!ea || !cep || typeof cep.getExtensions !== "function" || typeof cep.dispatchEvent !== "function") {
          return { success: false, error: "This CEP runtime cannot reach other extensions' actions.", data: { outcome: "not_applied", mutationOutcome: "not_applied" } };
        }
        if (!env || !env.fs || !env.path) return { success: false, error: "The connector panel has no Node file access for extension manifests.", data: { outcome: "not_applied", mutationOutcome: "not_applied" } };
        if (payload.action === "list_extension_actions") return settle(ea.listActions(cep, env, payload), false);
        return settle(ea.callAction(cep, env, payload), true);
      }
      return { success: false, error: "Unknown panel command: " + (payload && payload.action) };
    } catch (e) {
      return { success: false, error: "Panel command failed: " + (e && e.message ? e.message : String(e)) };
    }
  }

  return { MARKER: MARKER, isPanelCommand: isPanelCommand, run: run, deliver: deliver };
}));
