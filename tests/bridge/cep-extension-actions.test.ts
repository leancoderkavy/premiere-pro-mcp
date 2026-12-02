import { createRequire } from "node:module";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PANEL_COMMAND_MARKER } from "../../src/bridge/file-bridge.js";

const require = createRequire(import.meta.url);
const root = process.cwd();
const ea = require(path.join(root, "cep-plugin", "extension-actions.cjs"));
const panel = require(path.join(root, "cep-plugin", "panel-commands.cjs"));
const env = { fs, path };

// Fast protocol timings for tests (the module reads them at run time).
const REAL = { ...ea.TIMING };
beforeEach(() => Object.assign(ea.TIMING, { ack: 40, open: 300, pingEvery: 20, grace: 50, progressFloor: 200 }));
afterEach(() => Object.assign(ea.TIMING, REAL));

const manifest = {
  schema: 1, product: "voxmark", name: "VoxMark", version: "2.3.4", panel_extension_id: "com.chroma.vox.panel",
  actions: [
    { name: "get_transcript", description: "Read.", writes: false, timeout_ms: 30000, input_schema: { type: "object", properties: { sequence_id: { type: "string" } }, additionalProperties: false } },
    { name: "transcribe", description: "Write.", writes: true, timeout_ms: 1000, input_schema: { type: "object", properties: { dry_run: { type: "boolean" }, max_chars: { type: "integer", minimum: 0, maximum: 500 } }, additionalProperties: false } },
  ],
};

let dir: string;
function bundle(name: string, files: Record<string, string>) {
  const base = path.join(dir, name);
  mkdirSync(path.join(base, "CSXS"), { recursive: true });
  writeFileSync(path.join(base, "CSXS", "manifest.xml"), "<x/>");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(base, rel)), { recursive: true });
    writeFileSync(path.join(base, rel), text);
  }
  return base;
}
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "ext-actions-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Evt = { type: string; scope: string; appId?: string; extensionId?: string; data: string };
// A CEP runtime with an APPLICATION-scope event bus. `product` plays the other panel.
function fakeCep(extensions: unknown[], product?: (evt: Evt, send: (type: string, obj: unknown) => void) => void) {
  const listeners: Record<string, Array<(e: { data: string }) => void>> = {};
  const sent: Evt[] = [];
  const opened: string[] = [];
  const send = (type: string, obj: unknown) => setTimeout(() => (listeners[type] || []).slice().forEach((fn) => fn({ data: JSON.stringify(obj) })), 1);
  const cep = {
    getExtensions: () => JSON.stringify(extensions),
    getHostEnvironment: () => JSON.stringify({ appId: "PPRO" }),
    getExtensionId: () => "com.mcp.connector",
    requestOpenExtension: (id: string) => opened.push(id),
    addEventListener: (type: string, fn: (e: { data: string }) => void) => { (listeners[type] ||= []).push(fn); },
    removeEventListener: (type: string, fn: (e: { data: string }) => void) => { listeners[type] = (listeners[type] || []).filter((f) => f !== fn); },
    dispatchEvent: (evt: Evt) => { sent.push(evt); if (product) product(evt, send); },
  };
  return { cep, sent, opened, listeners };
}
const vox = () => bundle("vox", { "mcp/actions.ppro.json": JSON.stringify(manifest), "mcp/actions.json": "{}", "mcp/skills/t/SKILL.md": "---\nname: voxmark-transcribe\ndescription: Transcribe.\n---\n# x\n" });
const call = (cep: unknown, payload: Record<string, unknown>) => ea.callAction(cep, env, { product: "voxmark", actionName: "transcribe", args: {}, ...payload });

describe("extension actions: discovery", () => {
  it("finds a bundle's Premiere manifest and skills, ignoring the AE one", () => {
    const base = vox();
    bundle("ae-only", { "mcp/actions.json": JSON.stringify({ ...manifest, product: "gulp" }) });
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }, { id: "com.gulp", basePath: path.join(dir, "ae-only") }]);
    const found = ea.discover(cep, env);
    expect(found.products.map((p: any) => p.product)).toEqual(["voxmark"]);
    expect(found.products[0].actions.map((a: any) => [a.name, a.writes])).toEqual([["get_transcript", false], ["transcribe", true]]);
    expect(found.products[0].skills).toEqual([{ name: "voxmark-transcribe", description: "Transcribe.", path: path.join(base, "mcp", "skills", "t", "SKILL.md") }]);
    expect(found.problems).toEqual([]);
  });

  it("walks up from mainPath when CEP gives no basePath", () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", mainPath: path.join(base, "index.html") }]);
    expect(ea.discover(cep, env).products).toHaveLength(1);
  });

  it("rejects a whole manifest whose panel is not in its bundle, and says why", () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.other", basePath: base }]);
    const found = ea.discover(cep, env);
    expect(found.products).toEqual([]);
    expect(found.problems[0].problems.join()).toContain("panel_extension_id");
  });

  it("keeps the newest of two bundles claiming one product", () => {
    const a = vox();
    const b = bundle("vox-old", { "mcp/actions.ppro.json": JSON.stringify({ ...manifest, version: "2.10.0" }) });
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: a }, { id: "com.chroma.vox.panel", basePath: b }]);
    const found = ea.discover(cep, env);
    expect(found.products[0].version).toBe("2.10.0");
    expect(found.problems[0].problems[0]).toContain("not the newest");
  });

  it("is reached through a panel command, which needs Node's fs", async () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }]);
    const cmd = `${PANEL_COMMAND_MARKER}${JSON.stringify({ action: "list_extension_actions" })}`;
    expect(panel.run(cmd, cep).success).toBe(false);
    const r = await panel.run(cmd, cep, env);
    expect(r.success).toBe(true);
    expect(r.data.products[0].actions[0].output_schema).toBeUndefined();
  });
});

describe("extension actions: schema check", () => {
  const s = manifest.actions[1].input_schema;
  it("checks the contract's subset and never more", () => {
    expect(ea.validate(s, { dry_run: true })).toBeNull();
    expect(ea.validate(s, { max_chars: 501 })).toBe("max_chars: must be at most 500");
    expect(ea.validate(s, { nope: 1 })).toBe("nope: is not an argument of this action");
    expect(ea.validate({ ...s, anyOf: [{}] }, { nope: 1 })).toBeNull();
  });
});

describe("extension actions: calls over CEP events", () => {
  function product(opts: { acceptAfterOpen?: boolean; refuse?: boolean; respond?: (req: any) => unknown; silent?: boolean } = {}) {
    let open = !opts.acceptAfterOpen;
    const requests: any[] = [];
    const state = { requests, open: () => { open = true; } };
    const handler = (evt: Evt, send: (t: string, o: unknown) => void) => {
      const m = JSON.parse(evt.data);
      if (evt.type === ea.EVT.ping && open) send(ea.EVT.pong, { v: 1, id: m.id, product: "voxmark", version: "2.3.4", licensed: true, ready: true, busy: false });
      if (evt.type !== ea.EVT.request || !open || opts.silent) return;
      requests.push({ evt, m });
      if (opts.refuse) return send(ea.EVT.ack, { v: 1, id: m.id, product: "voxmark", accepted: false, error: { code: "busy", message: "Busy.", next_steps: ["Wait."] } });
      send(ea.EVT.ack, { v: 1, id: m.id, product: "voxmark", accepted: true });
      const res = opts.respond ? opts.respond(m) : { ok: true, wrote: true, result: { markers_created: 3, warnings: ["w"] } };
      if (res) setTimeout(() => send(ea.EVT.response, { v: 1, id: m.id, product: "voxmark", ...(res as object) }), 5);
    };
    return { handler, state };
  }

  it("sends a full CSEvent request and returns an applied result", async () => {
    const base = vox();
    const p = product();
    const { cep, sent } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], p.handler);
    const r = await call(cep, { args: { max_chars: 40 } });
    expect(r.success).toBe(true);
    expect(r.data).toMatchObject({ product: "voxmark", action: "transcribe", ok: true, wrote: true, outcome: "applied", mutationOutcome: "changed", product_warnings: ["w"] });
    const req = sent.find((e) => e.type === ea.EVT.request)!;
    expect(req).toMatchObject({ scope: "APPLICATION", appId: "PPRO", extensionId: "com.mcp.connector" });
    expect(JSON.parse(req.data)).toMatchObject({ v: 1, product: "voxmark", action: "transcribe", args: { max_chars: 40 }, deadline_ms: 1000 });
  });

  it("refuses bad arguments before sending anything", async () => {
    const base = vox();
    const { cep, sent } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], product().handler);
    const r = await call(cep, { args: { max_chars: -1 } });
    expect(r).toMatchObject({ success: false, data: { code: "invalid_args", outcome: "not_applied" } });
    expect(sent).toEqual([]);
  });

  it("maps a dry run to no_op and a refusal to not_applied with its next steps", async () => {
    const base = vox();
    const dry = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], product({ respond: () => ({ ok: true, wrote: false, result: { dry_run: true } }) }).handler);
    expect((await call(dry.cep, {})).data.outcome).toBe("no_op");
    const busy = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], product({ refuse: true }).handler);
    const r = await call(busy.cep, {});
    expect(r).toMatchObject({ success: false, data: { code: "busy", outcome: "not_applied", next_steps: ["Wait."] } });
  });

  it("treats a failed write that changed something as unknown", async () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], product({ respond: () => ({ ok: false, wrote: true, error: { code: "failed", message: "half" } }) }).handler);
    const r = await call(cep, {});
    expect(r).toMatchObject({ success: false, error: "failed: half", data: { outcome: "unknown", mutationOutcome: "unknown", recoveryRequired: true } });
  });

  it("opens a closed panel, waits for a ready pong and resends the same id", async () => {
    const base = vox();
    const p = product({ acceptAfterOpen: true });
    const f = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], p.handler);
    const origOpen = f.cep.requestOpenExtension;
    f.cep.requestOpenExtension = (id: string) => { origOpen(id); setTimeout(p.state.open, 30); };
    const r = await call(f.cep, {});
    expect(f.opened).toEqual(["com.chroma.vox.panel"]);
    const ids = f.sent.filter((e) => e.type === ea.EVT.request).map((e) => JSON.parse(e.data).id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
    expect(r.success).toBe(true);
  });

  it("gives up with panel_not_ready when nothing answers", async () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }]);
    const r = await call(cep, { requestId: "keep-me" });
    expect(r).toMatchObject({ success: false, data: { code: "panel_not_ready", outcome: "not_applied", request_id: "keep-me" } });
  });

  it("times out an accepted write as unknown", async () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }], product({ respond: () => null }).handler);
    const r = await call(cep, {});
    expect(r).toMatchObject({ success: false, data: { code: "timeout", outcome: "unknown", recoveryRequired: true } });
  }, 10000);

  it("names the installed products when asked for an unknown one", async () => {
    const base = vox();
    const { cep } = fakeCep([{ id: "com.chroma.vox.panel", basePath: base }]);
    const r = await ea.callAction(cep, env, { product: "gulp", actionName: "x" });
    expect(r.error).toContain("Installed: voxmark");
  });
});
