import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const read = (file: string) => readFileSync(join(process.cwd(), "cep-plugin", file), "utf8");
const dirs: string[] = [];
const tempRoot = () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-panel-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Host = {
  postMessage: (msg: unknown) => void;
  addEventListener: (type: string, fn: (e: { data: any }) => void) => void;
  shutdown: () => void;
};


function loadHost(options: { headless?: boolean; bridgeRunning?: boolean } = {}) {
  const data = tempRoot();
  const startBridge = vi.fn();
  const openURLInDefaultBrowser = vi.fn();
  const window: Record<string, unknown> = {};
  const context = {
    window,
    IS_HEADLESS_ENGINE: options.headless ?? false,
    bridgeRunning: options.bridgeRunning ?? false,
    startBridge,
    tempDir: data,
    cs: { openURLInDefaultBrowser },
    MCPBridgeUpdater: { CURRENT_VERSION: "9.9.9" },
    nodeRequire: (name: string) => name === "process"
      ? { env: { LOCALAPPDATA: data, APPDATA: data, PATH: "" } }
      : name === "os" ? { ...require("os"), homedir: () => data } : require(name),
    setTimeout, Promise, JSON, console,
  };
  runInNewContext(read("agent-launcher.cjs"), context);
  runInNewContext(read("agent-host.cjs"), context);
  return { data, host: window.MCPAgentHost as Host | undefined, launcher: window.MCPAgentLauncher, startBridge, openURLInDefaultBrowser };
}

describe("CEP agent chat host", () => {
  it("does not load in the headless engine", () => {
    const loaded = loadHost({ headless: true });
    expect(loaded.host).toBeUndefined();
    expect(loaded.launcher).toBeUndefined();
  });

  it("answers the page protocol, including saved chat lookups", async () => {
    const host = loadHost().host!;
    const messages: any[] = [];
    host.addEventListener("message", (e) => messages.push(e.data));
    host.postMessage({ type: "history" });
    host.postMessage({ type: "openChat", id: "not-an-id" });
    host.postMessage({ type: "openChat", id: "0123456789abcdef0123456789abcdef" });
    await new Promise((r) => setTimeout(r, 20));
    expect(messages.find((m) => m.type === "history")).toMatchObject({ items: [], canUndo: false });
    expect(messages.some((m) => m.type === "navigationRejected")).toBe(true);
    expect(JSON.stringify(messages)).not.toContain("is not defined");
  });

  it("rereads only saved chats that changed when it lists history", async () => {
    const { host, data } = loadHost();
    const folder = join(data, process.platform === "win32" ? "." : "Library/Application Support", "PremiereAgent");
    mkdirSync(join(folder, "history"), { recursive: true });
    const ids = ["a", "b"].map((letter) => letter.repeat(32));
    const file = (id: string) => join(folder, "history", `${id}.json`);
    const write = (id: string, title: string) => writeFileSync(file(id), JSON.stringify({ id, title, backend: "ClaudeAccount", updated: "2026-12-01T00:00:00.000Z", events: [{ type: "user", text: "cut it" }] }));
    ids.forEach((id) => write(id, "First"));
    const lists: any[][] = [];
    host!.addEventListener("message", (e) => { if (e.data.type === "history") lists.push(e.data.items); });
    const reads = vi.spyOn(require("fs"), "readFileSync");
    const list = async () => { reads.mockClear(); host!.postMessage({ type: "history" }); await new Promise((r) => setTimeout(r, 10)); return reads.mock.calls.filter(([name]) => String(name).endsWith(".json") && ids.some((id) => String(name).includes(id))).length; };
    try {
      expect(await list()).toBe(2);
      expect(await list()).toBe(0);
      write(ids[0], "Renamed elsewhere");
      expect(await list()).toBe(1);
      rmSync(file(ids[1]));
      expect(await list()).toBe(0);
    } finally { reads.mockRestore(); }
    expect(lists.map((items) => items.map((item) => item.title).sort())).toEqual([["First", "First"], ["First", "First"], ["First", "Renamed elsewhere"], ["Renamed elsewhere"]]);
  });

  it("groups saved chats by date and shows the text a search matched", () => {
    const ui = read("chat-ui.js");
    const context: any = { Date, Math, String };
    runInNewContext(["function esc(", "function historyGroup(", "function historyPreview("].map((start) => {
      const from = ui.indexOf(start);
      expect(from).toBeGreaterThan(-1);
      return ui.slice(from, start === "function esc(" ? ui.indexOf("\n", from) : ui.indexOf("\n}", from) + 2);
    }).join("\n"), context);
    const daysAgo = (days: number) => { const date = new Date(); date.setHours(12, 0, 0, 0); date.setDate(date.getDate() - days); return date.toISOString(); };
    expect([0, 1, 6].map((days) => context.historyGroup({ updated: daysAgo(days) }))).toEqual(["Today", "Yesterday", "Previous 7 days"]);
    expect(context.historyGroup({ updated: "2020-03-15T12:00:00.000Z" })).toContain("2020");
    expect(context.historyGroup({ updated: daysAgo(40), pinned: true })).toBe("Pinned");
    const chat = { preview: "last <b>", searchText: "User: please trim the <intro> clip to five seconds\nAssistant: Done" };
    expect(context.historyPreview(chat, "")).toBe("last &lt;b&gt;");
    expect(context.historyPreview(chat, "<intro>")).toContain("<mark>&lt;intro&gt;</mark> clip");
    expect(context.historyPreview(chat, "only in title")).toBe("last &lt;b&gt;");
  });

  it("never starts a stopped bridge when a message is sent", async () => {
    const { host, startBridge } = loadHost({ bridgeRunning: false });
    const messages: any[] = [];
    host!.addEventListener("message", (e) => messages.push(e.data));
    host!.postMessage({ type: "send", text: "cut the first clip" });
    await new Promise((r) => setTimeout(r, 30));
    expect(startBridge).not.toHaveBeenCalled();
    expect(JSON.stringify(messages)).toContain("The Premiere bridge is stopped");
  });

  it("opens the vendor's install page instead of running an installer", () => {
    const { host, openURLInDefaultBrowser } = loadHost();
    host!.postMessage({ type: "install", backend: "ClaudeAccount" });
    expect(openURLInDefaultBrowser).toHaveBeenCalledWith("https://code.claude.com/docs/en/setup");
    const code = read("agent-host.cjs") + read("agent-launcher.cjs");
    for (const banned of ["| iex", "winget", "ExecutionPolicy", "npx"]) expect(code).not.toContain(banned);
  });

  it("limits each CLI to the Premiere MCP tools", () => {
    const host = read("agent-host.cjs");
    for (const flag of ['"--allowedTools", "mcp__premiere"', '"--tools", ""', '"--strict-mcp-config"',
      '"--setting-sources", ""', '"--sandbox", "read-only"', '"--ignore-user-config"']) {
      expect(host).toContain(flag);
    }
    // Grok's isolation from other MCP servers is unverified, so it cannot be chosen.
    expect(host).toContain('var ACCOUNTS = ["ClaudeAccount", "ChatGPTAccount"];');
    expect(host).toContain('if (ACCOUNTS.indexOf(backend) === -1) throw');
  });

  it("folds narration between steps into one step group", () => {
    expect(read("chat-ui.js")).toContain("function foldNarration()");
  });
});

describe.each(["win32", "darwin"])("CEP agent launcher on %s", (platform) => {
  function launcher(installed?: { name?: string; version: string }, env: Record<string, string> = {}) {
    const files = new Map<string, string>();
    const path = platform === "win32" ? require("path").win32 : require("path").posix;
    const home = platform === "win32" ? "C:\\Users\\u" : "/Users/u";
    const modules = platform === "win32" ? "C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules" : "/usr/local/lib/node_modules";
    files.set(platform === "win32" ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node", "");
    const entry = path.join(modules, "premiere-pro-mcp", "dist", "index.js");
    if (installed) {
      files.set(entry, "");
      files.set(path.join(modules, "premiere-pro-mcp", "package.json"), JSON.stringify({ name: "premiere-pro-mcp", ...installed }));
    }
    const spawn = vi.fn(() => ({ pid: 42, exitCode: null, signalCode: null, kill: vi.fn(), on() {} }));
    const spawnSync = vi.fn((): { status: number } => ({ status: 0 }));
    const timers: Array<() => void> = [];
    const kill = vi.fn();
    const window: Record<string, any> = {};
    runInNewContext(read("agent-launcher.cjs"), { window, Promise, JSON, setTimeout: (fn: () => void) => timers.push(fn) });
    const api = window.MCPAgentLauncher.create({
      version: "9.9.9",
      env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming", ...env },
      require: (name: string) => ({
        path,
        os: { platform: () => platform, homedir: () => home },
        child_process: { spawn, spawnSync },
        process: { kill },
        fs: {
          statSync: (file: string) => { if (!files.has(file)) throw new Error("ENOENT"); return { isFile: () => true }; },
          readFileSync: (file: string) => { if (!files.has(file)) throw new Error("ENOENT"); return files.get(file); },
          readdirSync: () => { throw new Error("ENOENT"); },
        },
      } as Record<string, unknown>)[name],
    });
    return { api, entry, files, spawn, spawnSync, timers, kill, path };
  }

  it("runs only the matching installed server, without wider inherited authority", () => {
    const { api, entry } = launcher({ version: "9.9.9" }, { PREMIERE_MCP_CAPABILITIES: "inspect,edit,unsafe-script" });
    const launch = api.mcpLaunch("/private/bridge", "essential");
    expect([...launch.args]).toEqual([entry]);
    expect({ ...launch.env }).toEqual({
      PREMIERE_TEMP_DIR: "/private/bridge", PREMIERE_MCP_CAPABILITIES: "inspect,edit", PREMIERE_MCP_TOOL_PACKS: "essential",
    });
    // "full" is explicit, so an inherited tool pack cannot replace the choice.
    expect(api.mcpLaunch("/private/bridge", "full").env.PREMIERE_MCP_TOOL_PACKS).toBe("full");
  });

  it.each([
    ["a missing server", undefined],
    ["a different version", { version: "9.9.8" }],
    ["a different package", { name: "other", version: "9.9.9" }],
  ])("refuses %s instead of downloading one", (_label, installed) => {
    const { api, spawn } = launcher(installed);
    expect(() => api.mcpLaunch("/private/bridge", "full")).toThrow("npm install -g premiere-pro-mcp@9.9.9");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("ignores relative PATH entries", () => {
    const { api, files, path } = launcher(undefined, { PATH: "bin" });
    files.set(path.join("bin", platform === "win32" ? "claude.exe" : "claude"), "");
    expect(api.exeFor("ClaudeAccount")).toBeNull();
  });

  it("stops the whole process tree", () => {
    const { api, spawn, spawnSync, timers, kill } = launcher(undefined, { SystemRoot: "D:\\Win", PREMIERE_MCP_CAPABILITIES: "unsafe-script" });
    const child = api.spawnAgent("/bin/claude", ["-p"], "/work", { EXTRA: "1" });
    expect(spawn).toHaveBeenCalledWith("/bin/claude", ["-p"], expect.objectContaining({
      cwd: "/work", detached: platform !== "win32",
      env: expect.objectContaining({ EXTRA: "1", PREMIERE_MCP_CAPABILITIES: "inspect,edit" }),
    }));
    api.killTree(undefined);
    api.killTree({});
    expect(spawnSync).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();

    api.killTree(child);
    if (platform === "win32") {
      expect(spawnSync).toHaveBeenCalledWith("D:\\Win\\System32\\taskkill.exe", ["/pid", "42", "/T", "/F"], expect.anything());
      expect(child.kill).not.toHaveBeenCalled();
      spawnSync.mockReturnValueOnce({ status: 1 });
      api.killTree(child);
      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    } else {
      expect(kill).toHaveBeenLastCalledWith(-42, "SIGTERM");
      timers.splice(0).forEach((fn) => fn());
      expect(kill).toHaveBeenLastCalledWith(-42, "SIGKILL");
      // Before the panel unloads there is no time for a second step.
      kill.mockClear();
      api.killTree(child, true);
      expect(kill.mock.calls).toEqual([[-42, "SIGKILL"]]);
      expect(timers).toEqual([]);
    }
  });

  it("refuses to open a sign-in window for a path the shell could misread", async () => {
    const folder = platform === "win32" ? "C:\\100%PATH%" : "/Users/u/a\nb";
    const { api, files, path, spawn } = launcher(undefined, { PATH: folder });
    files.set(path.join(folder, platform === "win32" ? "claude.exe" : "claude"), "");
    expect(api.exeFor("ClaudeAccount")).toContain(folder);
    await expect(api.signIn("ClaudeAccount")).rejects.toThrow("special characters");
    expect(spawn).not.toHaveBeenCalled();
    expect(api.exeFor("GrokAccount")).toBeNull();
  });
});

describe("CEP bridge Stop", () => {
  const source = read("main.js");
  const between = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

  function engine(dir: string, headless: boolean) {
    const processed = vi.fn();
    const element = () => ({ value: dir, disabled: false, focus() {} });
    const elements: Record<string, ReturnType<typeof element>> = {};
    const statuses: string[] = [];
    const state: Record<string, any> = {
      fs: require("fs"), path: require("path"), tempDir: dir, IS_HEADLESS_ENGINE: headless,
      bridgeRunning: false, pollInterval: null, POLL_MS: 200, commandInFlight: false,
      document: { getElementById: (id: string) => (elements[id] ??= element()) },
      ensureDir: (value: string) => value,
      deleteFile: (file: string) => rmSync(file, { force: true }),
      writeFile: (file: string, text: string) => { writeFileSync(file, text); return true; },
      listCommandFiles: () => ["cmd_a.jsx"], processOneCommand: processed,
      setStatus: (_state: string, text: string) => statuses.push(text),
      log() {}, refreshConnectionCenter() {}, startBridgeHeartbeat() {}, stopBridgeHeartbeat() {}, writeBridgeHeartbeat() {},
      setInterval: () => 1, clearInterval() {},
    };
    runInNewContext([
      between("var BRIDGE_STOPPED_FILE", "function headlessEngineIsLive("),
      between("function processCommands()", "// Both the visible panel"),
      between("var activeBridgeDir", "function saveTempDir("),
    ].join("\n"), state);
    return { run: (code: string) => runInNewContext(code, state), processed, statuses };
  }

  it("holds for both engines and panel reloads until an explicit Start", () => {
    const dir = tempRoot();
    const visible = engine(dir, false);
    const headless = engine(dir, true);
    visible.run("startBridge(true)");
    headless.run("startBridge(true); processCommands()");
    expect(headless.processed).toHaveBeenCalledTimes(1);

    visible.run("stopBridge(); processCommands()");
    headless.run("processCommands()");
    expect(visible.processed).not.toHaveBeenCalled();
    expect(headless.processed).toHaveBeenCalledTimes(1);

    // A reloaded panel and a restarted engine both auto-start.
    const reloaded = engine(dir, false);
    reloaded.run("startBridge(true)");
    expect(reloaded.run("bridgeRunning")).toBe(false);
    expect(reloaded.statuses).toContain("Stopped");
    const restarted = engine(dir, true);
    restarted.run("startBridge(true); processCommands()");
    expect(restarted.processed).not.toHaveBeenCalled();

    reloaded.run("startBridge()");
    expect(reloaded.run("bridgeRunning")).toBe(true);
    restarted.run("processCommands()");
    expect(restarted.processed).toHaveBeenCalledTimes(1);
  });

  it("keeps one poll timer when Start is selected before the automatic start", () => {
    const panel = engine(tempRoot(), false);
    panel.run("var made = 0; setInterval = function () { made++; return made; };");
    panel.run("startBridge(); startBridge(true); startBridge()");
    expect(panel.run("made")).toBe(1);
  });

  it("keeps an abandoned folder stopped after a switch, until it is started again", () => {
    const first = tempRoot();
    const second = tempRoot();
    const visible = engine(first, false);
    const headless = engine(first, true);
    visible.run("startBridge(true)");
    headless.run("startBridge(true)");
    // Save updates both the field Start reads and the current folder.
    const save = (dir: string) => visible.run(`document.getElementById("tempDir").value = tempDir = ${JSON.stringify(dir)}`);
    save(second);
    visible.run("stopBridge()");
    headless.run("processCommands()");
    expect(headless.processed).not.toHaveBeenCalled();
    const reloaded = engine(second, false);
    reloaded.run("startBridge(true)");
    expect(reloaded.run("bridgeRunning")).toBe(false);
    visible.run("startBridge()");
    expect(visible.run("bridgeRunning")).toBe(true);
    headless.run("processCommands()");
    expect(headless.processed).not.toHaveBeenCalled();
    visible.run("stopBridge()");
    headless.run("processCommands()");
    expect(headless.processed).not.toHaveBeenCalled();

    save(first);
    visible.run("startBridge()");
    headless.run("processCommands()");
    expect(headless.processed).toHaveBeenCalledTimes(1);
  });

  it("has no automatic restart, folder fallback or registry lookup", () => {
    for (const removed of ["BRIDGE_WATCHDOG_MS", "pickBridgeDirectory", "registryBridgeDirectory"]) {
      expect(source).not.toContain(removed);
    }
  });
});

describe("CEP panel shell", () => {
  const html = read("index.html");
  const ids = [...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);

  function shell(options: { stored?: Record<string, string>; storageFails?: boolean; missing?: string[]; headless?: boolean } = {}) {
    const stored = new Map(Object.entries(options.stored ?? {}));
    const elements: Record<string, any> = {};
    const document: any = { activeElement: null, listeners: {} as Record<string, (e: any) => void> };
    const make = (id: string) => {
      const classes = new Set<string>();
      const element: any = {
        id, hidden: false, checked: false, disabled: false, textContent: "", attributes: {} as Record<string, string>,
        classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), contains: (c: string) => classes.has(c) },
        setAttribute(name: string, value: string) { element.attributes[name] = value; },
        focus() { document.activeElement = element; },
        click() { element.clicks = (element.clicks ?? 0) + 1; element.onclick?.(); },
      };
      return element;
    };
    for (const id of ids) if (!options.missing?.includes(id)) elements[id] = make(id);
    elements.tour.hidden = true;
    const chatOnly = [make("chat-only")];
    const scripts: any[] = [];
    Object.assign(document, {
      getElementById: (id: string) => elements[id] ?? null,
      querySelectorAll: (selector: string) => selector === "[data-chat-only]"
        ? chatOnly
        : Object.values(elements).filter((element: any) => element.classList.contains("tour-target")),
      createElement: () => ({}),
      body: { appendChild: (script: any) => scripts.push(script) },
      addEventListener: (type: string, fn: (e: any) => void) => { document.listeners[type] = fn; },
    });
    const timers: Array<() => void> = [];
    const reload = vi.fn();
    const window: any = { location: { reload } };
    const context: any = {
      window, document, IS_HEADLESS_ENGINE: options.headless ?? false, bridgeRunning: false,
      setTimeout: (fn: () => void) => timers.push(fn),
      localStorage: {
        getItem: (key: string) => { if (options.storageFails) throw new Error("denied"); return stored.get(key) ?? null; },
        setItem: (key: string, value: string) => { if (options.storageFails) throw new Error("denied"); stored.set(key, value); },
        removeItem: (key: string) => stored.delete(key),
      },
    };
    context.startBridge = vi.fn(() => { context.bridgeRunning = true; });
    context.stopBridge = vi.fn(() => { context.bridgeRunning = false; });
    runInNewContext(read("panel-shell.js"), context);
    return { context, elements, chatOnly, scripts, timers, stored, reload, window, document, flush: () => timers.splice(0).forEach((fn) => fn()) };
  }

  it("loads only the shell after the bridge and keeps every bridge control visible", () => {
    const sources = [...html.matchAll(/<script src="([^"]+)"/g)].map((match) => match[1]);
    expect(sources.slice(-2)).toEqual(["main.js", "panel-shell.js"]);
    expect(sources.some((source) => /agent-|chat-ui/.test(source))).toBe(false);
    expect(html).not.toContain("bridgeInternals");
    expect(html).toMatch(/id="chatView" hidden/);
    for (const id of ["statusDot", "statusText", "statusDetail", "cmdCount", "tempDir", "btnSave", "btnStart", "btnStop", "quickBridge",
      "log", "updateTitle", "btnUpdate", "chatToggle", "tourReplay"]) expect(ids).toContain(id);
  });

  it("does nothing in the headless engine", () => {
    expect(shell({ headless: true }).window.MCPPanelShell).toBeUndefined();
  });

  it("keeps the chat unloaded until the user turns it on, and unloads it when turned off", () => {
    const panel = shell();
    expect(panel.scripts).toEqual([]);
    expect(panel.chatOnly[0].hidden).toBe(true);
    panel.elements.chatToggle.checked = true;
    panel.elements.chatToggle.onchange();
    for (let i = 0; i < 3; i++) panel.scripts[i].onload();
    expect(panel.scripts.map((script) => script.src)).toEqual(["agent-launcher.cjs", "agent-host.cjs", "chat-ui.js"]);
    expect(panel.chatOnly[0].hidden).toBe(false);

    const shutdown = vi.fn();
    panel.window.MCPAgentHost = { shutdown };
    panel.elements.chatToggle.checked = false;
    panel.elements.chatToggle.onchange();
    expect(shutdown).toHaveBeenCalledOnce();
    expect(panel.reload).toHaveBeenCalledOnce();
    expect(panel.stored.has("mcp_agent_chat_enabled")).toBe(false);
  });

  it("turns the chat back off when a script fails to load or the choice cannot be saved", () => {
    const broken = shell({ stored: { mcp_agent_chat_enabled: "1" } });
    broken.scripts[0].onerror();
    expect(broken.elements.chatToggle.checked).toBe(false);
    expect(broken.stored.has("mcp_agent_chat_enabled")).toBe(false);

    const unsaved = shell({ storageFails: true });
    unsaved.elements.chatToggle.checked = true;
    unsaved.elements.chatToggle.onchange();
    expect(unsaved.elements.chatToggle.checked).toBe(false);
    expect(unsaved.scripts).toEqual([]);
  });

  it("starts and stops the bridge from the header", () => {
    const panel = shell();
    expect(panel.elements.quickBridge.textContent).toBe("Start");
    panel.elements.quickBridge.onclick();
    expect(panel.elements.quickBridge.textContent).toBe("Stop");
    expect(panel.elements.quickBridge.attributes["aria-label"]).toBe("Stop the Premiere bridge");
    panel.elements.quickBridge.onclick();
    expect(panel.context.stopBridge).toHaveBeenCalledOnce();
  });

  it("shows the tour once per version, with back, finish, focus return and replay", () => {
    const panel = shell({ stored: { mcp_panel_tour_seen: "older" } });
    panel.elements.btnStart.focus();
    panel.flush();
    const { tour, tourNext, tourBack, tourProgress, tourReplay, tourSkip } = panel.elements;
    expect(tour.hidden).toBe(false);
    expect(tourProgress.textContent).toBe("Step 1 of 3");
    expect(tourBack.disabled).toBe(true);
    expect(panel.document.activeElement).toBe(tourNext);
    tourNext.onclick();
    expect(tourProgress.textContent).toBe("Step 2 of 3");
    tourBack.onclick();
    expect(tourProgress.textContent).toBe("Step 1 of 3");
    tourNext.onclick();
    tourNext.onclick();
    expect(tourNext.textContent).toBe("Done");
    tourNext.onclick();
    expect(tour.hidden).toBe(true);
    expect(panel.document.activeElement).toBe(panel.elements.btnStart);
    expect(panel.stored.get("mcp_panel_tour_seen")).toBe("agent-chat-1");
    // The tour only explains controls; it never uses them.
    expect(panel.context.startBridge).not.toHaveBeenCalled();
    expect(panel.scripts).toEqual([]);

    tourReplay.onclick();
    expect(tour.hidden).toBe(false);
    tourSkip.onclick();
    expect(tour.hidden).toBe(true);

    const returning = shell({ stored: { mcp_panel_tour_seen: "agent-chat-1" } });
    expect(returning.timers).toEqual([]);
  });

  it("closes with Escape, skips a missing control, and works without storage", () => {
    const panel = shell({ missing: ["bridgeSection"], storageFails: true });
    panel.flush();
    expect(panel.elements.tourProgress.textContent).toBe("Step 1 of 2");
    const preventDefault = vi.fn();
    panel.document.listeners.keydown({ key: "Escape", preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(panel.elements.tour.hidden).toBe(true);
  });

  it("keeps the tour inside a narrow panel and adds no motion", () => {
    const rule = /#tour \{([^}]*)\}/.exec(read("styles.css"))![1];
    expect(rule).toContain("right: 12px");
    expect(rule).toContain("left: 12px");
    expect(rule).toContain("max-height");
    expect(rule).not.toMatch(/animation|transition/);
  });
});
