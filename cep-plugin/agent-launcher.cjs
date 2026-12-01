/* MCP for Adobe Premiere Pro - platform launcher for the optional agent chat.
 *
 * Everything that depends on the operating system is here, so it can be checked
 * on Windows and macOS separately from the chat: finding the AI command-line
 * tools and the MCP server, opening a sign-in window, and stopping a process.
 * It installs and downloads nothing. */
(function () {
  "use strict";

  if (typeof IS_HEADLESS_ENGINE !== "undefined" && IS_HEADLESS_ENGINE) return;

  var LABELS = { ClaudeAccount: "Claude", ChatGPTAccount: "ChatGPT" };
  var INSTALL_PAGES = {
    ClaudeAccount: "https://code.claude.com/docs/en/setup",
    ChatGPTAccount: "https://github.com/openai/codex",
  };
  // The chat approves Premiere tools by itself, so the server it starts gets less
  // authority than the default: no export, filesystem or unsafe scripting. This
  // also overrides any wider PREMIERE_MCP_CAPABILITIES value Premiere inherited.
  var SERVER_CAPABILITIES = "inspect,edit";

  function create(options) {
    var fs = options.require("fs");
    var path = options.require("path");
    var os = options.require("os");
    var childProcess = options.require("child_process");
    var env = options.env || {};
    var isWindows = os.platform() === "win32";
    var home = os.homedir();
    var npmGlobal = isWindows ? path.join(env.APPDATA || path.join(home, "AppData", "Roaming"), "npm") : "";

    function existing(file) {
      try { return file && fs.statSync(file).isFile() ? file : null; } catch (e) { return null; }
    }

    function findOnPath(name) {
      var fileName = isWindows && !/\.exe$/i.test(name) ? name + ".exe" : name;
      var dirs = String(env.PATH || env.Path || "").split(path.delimiter);
      for (var i = 0; i < dirs.length; i++) {
        var dir = dirs[i].trim();
        // A relative PATH entry would depend on the working folder.
        var found = dir && path.isAbsolute(dir) && existing(path.join(dir, fileName));
        if (found) return found;
      }
      return null;
    }

    function findFile(dir, fileName, mustContain, depth) {
      if (depth > 8) return null;
      var entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return null; }
      for (var i = 0; i < entries.length; i++) {
        var full = path.join(dir, entries[i].name);
        if (entries[i].isFile() && entries[i].name.toLowerCase() === fileName && full.indexOf(mustContain) !== -1) return full;
      }
      for (var k = 0; k < entries.length; k++) {
        var found = entries[k].isDirectory() ? findFile(path.join(dir, entries[k].name), fileName, mustContain, depth + 1) : null;
        if (found) return found;
      }
      return null;
    }

    function exeFor(backend) {
      if (backend === "ClaudeAccount") {
        return findOnPath("claude") ||
          existing(path.join(home, ".local", "bin", isWindows ? "claude.exe" : "claude")) ||
          (isWindows ? existing(path.join(npmGlobal, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe")) : null);
      }
      if (backend === "ChatGPTAccount") {
        // npm installs a cmd shim on Windows; the native binary gets arguments unchanged.
        var native = isWindows
          ? findFile(path.join(npmGlobal, "node_modules", "@openai", "codex"), "codex.exe", path.sep + "bin" + path.sep, 0)
          : null;
        return native || findOnPath("codex");
      }
      return null;
    }

    function openConsole(title, exe, args) {
      // cmd.exe expands % even inside quotes, and a line break would end the
      // AppleScript string, so refuse such a path instead of quoting it.
      if (isWindows ? /[\r\n"%&|^<>!]/.test(exe) : /[\r\n]/.test(exe)) {
        return Promise.reject(new Error("Sign-in can't be opened from this folder because its path has special characters. Sign in from a terminal, then press Refresh."));
      }
      return new Promise(function (resolve, reject) {
        var child;
        if (isWindows) {
          var line = '/d /s /c "title ' + title + ' & "' + exe + '" ' + args + ' & timeout /t 4"';
          child = childProcess.spawn("cmd.exe", [line], { detached: true, windowsHide: false, windowsVerbatimArguments: true, stdio: "ignore" });
        } else {
          var command = "'" + exe.replace(/'/g, "'\\''") + "' " + args;
          var quoted = command.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          child = childProcess.spawn("osascript", ["-e", 'tell application "Terminal" to do script "' + quoted + '"'], { stdio: "ignore" });
        }
        child.on("error", reject);
        child.on("exit", function () { resolve(); });
      });
    }

    function signIn(backend) {
      var exe = exeFor(backend);
      if (!exe) return Promise.reject(new Error(LABELS[backend] + " sign-in isn't available on this computer."));
      var args = { ClaudeAccount: "auth login", ChatGPTAccount: "login" }[backend];
      var wait = openConsole("Sign in to " + LABELS[backend], exe, args);
      // Terminal on macOS returns at once; give the browser login time before re-checking.
      return isWindows ? wait : wait.then(function () { return new Promise(function (done) { setTimeout(done, 30000); }); });
    }

    function nodeExe() {
      return findOnPath("node") ||
        existing(isWindows ? "C:\\Program Files\\nodejs\\node.exe" : "/usr/local/bin/node") ||
        (isWindows ? null : existing("/opt/homebrew/bin/node"));
    }

    /** The globally installed server, only when its version matches this panel. */
    function installedServer() {
      var roots = isWindows
        ? [path.join(npmGlobal, "node_modules")]
        : ["/usr/local/lib/node_modules", "/opt/homebrew/lib/node_modules"];
      var found = [];
      for (var i = 0; i < roots.length; i++) {
        var packageDir = path.join(roots[i], "premiere-pro-mcp");
        var entry = existing(path.join(packageDir, "dist", "index.js"));
        if (!entry) continue;
        var metadata = null;
        try { metadata = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8")); } catch (e) {}
        if (!metadata || metadata.name !== "premiere-pro-mcp") continue;
        if (metadata.version === options.version) return entry;
        found.push(String(metadata.version));
      }
      throw new Error("The chat needs premiere-pro-mcp " + options.version + " installed, the same version as this panel" +
        (found.length ? " (found " + found.join(", ") + ")" : "") +
        ". In a terminal, run: npm install -g premiere-pro-mcp@" + options.version);
    }

    /** How the AI tools start the MCP server. Never falls back to a download. */
    function mcpLaunch(bridgeDir, toolPack) {
      var node = nodeExe();
      if (!node) throw new Error("Node.js wasn't found, so the Premiere MCP server can't start. Install Node.js 20.19 or later, then restart Premiere Pro.");
      if (!bridgeDir) throw new Error("The Premiere bridge folder isn't set.");
      return {
        command: node,
        args: [installedServer()],
        env: {
          PREMIERE_TEMP_DIR: bridgeDir,
          PREMIERE_MCP_CAPABILITIES: SERVER_CAPABILITIES,
          PREMIERE_MCP_TOOL_PACKS: toolPack || "full",
        },
      };
    }

    /**
     * Stops the tool and everything it started, including the MCP server.
     * force: the panel is about to unload, so no later step can run.
     */
    function killTree(child, force) {
      if (!child || !child.pid) return;
      if (isWindows) {
        // Wait for taskkill, so a reload cannot get ahead of it. Use its full
        // path so a PATH entry cannot replace it.
        var taskkill = path.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "taskkill.exe");
        var result = null;
        try {
          result = childProcess.spawnSync(taskkill, ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5000 });
        } catch (e) {}
        if (!result || result.error || result.status !== 0) endChild(child);
        return;
      }
      // spawnAgent starts a new process group on macOS, so signal the group.
      signalGroup(child, force ? "SIGKILL" : "SIGTERM");
      if (!force) {
        setTimeout(function () {
          if (child.exitCode === null && child.signalCode === null) signalGroup(child, "SIGKILL");
        }, 2000);
      }
    }

    function signalGroup(child, signal) {
      try { options.require("process").kill(-child.pid, signal); } catch (e) { endChild(child); }
    }

    function endChild(child) {
      try { child.kill("SIGKILL"); } catch (e) {}
    }

    function spawnAgent(exe, args, cwd, extraEnv) {
      return childProcess.spawn(exe, args, {
        cwd: cwd,
        windowsHide: true,
        detached: !isWindows,
        // Also limit the CLI's own environment, in case it passes that on.
        env: Object.assign({}, env, extraEnv || {}, { PREMIERE_MCP_CAPABILITIES: SERVER_CAPABILITIES }),
      });
    }

    return {
      exeFor: exeFor,
      signIn: signIn,
      installPage: function (backend) { return INSTALL_PAGES[backend]; },
      mcpLaunch: mcpLaunch,
      spawnAgent: spawnAgent,
      killTree: killTree,
    };
  }

  window.MCPAgentLauncher = { create: create, SERVER_CAPABILITIES: SERVER_CAPABILITIES };
})();
