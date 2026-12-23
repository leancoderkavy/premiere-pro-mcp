import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { RequestBodyTooLargeError } from "../src/http-admission.js";

const currentVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
const nextVersion = `${Number(currentVersion.split(".")[0]) + 1}.0.0`;

const mocks = vi.hoisted(() => ({
  requestHandler: undefined as undefined | ((req: any, res: any) => Promise<void>),
  listen: vi.fn((_port: number, _host: string, callback: () => void) => callback()),
  closeHttp: vi.fn(),
  capture: vi.fn(),
  shutdown: vi.fn(async () => {}),
  cleanup: vi.fn(),
  stderrLine: vi.fn(),
  connect: vi.fn(async () => {}),
  serveStdio: vi.fn(),
  stdioServerTransport: vi.fn(),
  closeMcp: vi.fn(async () => {}),
  resolveToolSelection: vi.fn(() => ({ source: "default", selected: [], fullCatalog: true })),
  handleRequest: vi.fn(async (_req: any, res: any) => { res.statusCode = 204; }),
  closeTransport: vi.fn(async () => {}),
  uxpStart: vi.fn(async () => {}),
  uxpStop: vi.fn(async () => {}),
  execFileSync: vi.fn(),
  spawnSync: vi.fn(),
  fetchLatestNpmVersion: vi.fn(async () => "1.14.8"),
  fsExists: vi.fn(() => false),
  fsStat: vi.fn(() => ({ isDirectory: () => false, isFile: () => true })),
  fsReadFileSync: vi.fn(),
  readBoundedBody: vi.fn(async () => Buffer.from("{}")),
  oauthAuthenticate: vi.fn(async () => ({
    authenticated: true,
    principal: { subject: "user-1", scopes: ["premiere:mcp"], rateLimitKey: "opaque-user-key" },
  })),
}));

vi.mock("node:http", () => ({
  default: {
    createServer: vi.fn((handler: any) => {
      mocks.requestHandler = handler;
      return { listen: mocks.listen, close: mocks.closeHttp };
    }),
  },
}));
vi.mock("../src/server.js", () => ({
  SERVER_VERSION: "9.9.9-test",
  createServer: vi.fn(() => ({ connect: mocks.connect, close: mocks.closeMcp })),
  resolveToolSelection: mocks.resolveToolSelection,
}));
vi.mock("../src/fatal-stderr.js", () => ({ writeStderrLineSync: mocks.stderrLine }));
vi.mock("../src/bridge/file-bridge.js", () => ({
  cleanupTempDir: mocks.cleanup,
  cleanupTempDirAtStartup: mocks.cleanup,
  getTempDir: vi.fn(() => "C:\\temp\\premiere"),
}));
vi.mock("../src/telemetry.js", async (original) => {
  const actual = await original<typeof import("../src/telemetry.js")>();
  return { ...actual, getTelemetry: () => ({ enabled: true, capture: mocks.capture, shutdown: mocks.shutdown }) };
});
vi.mock("@modelcontextprotocol/server", () => ({
  createMcpHandler: vi.fn((factory: any) => ({
    factory,
    close: mocks.closeTransport,
  })),
}));
vi.mock("@modelcontextprotocol/node", () => ({
  toNodeHandler: vi.fn((handler: any) => async (req: any, res: any, body: unknown) => {
    handler.factory();
    await mocks.connect();
    res.on?.("close", () => {
      void mocks.closeMcp();
      void mocks.closeTransport();
    });
    await mocks.handleRequest(req, res, body);
  }),
}));
vi.mock("@modelcontextprotocol/server/stdio", () => ({
  serveStdio: (...args: any[]) => mocks.serveStdio(...args),
  StdioServerTransport: class {
    constructor() { mocks.stdioServerTransport(); }
    close = mocks.closeTransport;
  },
}));
vi.mock("../src/http-security.js", () => ({ applyHttpSecurityHeaders: vi.fn() }));
vi.mock("../src/http-admission.js", async (original) => {
  const actual = await original<typeof import("../src/http-admission.js")>();
  return { ...actual, readBoundedRequestBody: mocks.readBoundedBody };
});
vi.mock("../src/oauth-resource-server.js", () => ({
  OAuthResourceServer: class {
    authenticate = mocks.oauthAuthenticate;
    metadata() {
      return {
        resource: "https://premiere.example.com/mcp",
        authorization_servers: ["https://identity.example.com"],
        bearer_methods_supported: ["header"],
        scopes_supported: ["premiere:mcp"],
      };
    }
    challenge(error?: string) {
      return `Bearer resource_metadata="https://premiere.example.com/.well-known/oauth-protected-resource/mcp", scope="premiere:mcp"${error && error !== "missing_token" ? `, error="${error}"` : ""}`;
    }
  },
}));
vi.mock("../src/bridge/uxp-websocket-bridge.js", () => ({
  UxpWebSocketBridge: class {
    start = mocks.uxpStart;
    stop = mocks.uxpStop;
    address() { return { host: "127.0.0.1", port: 7788, path: "/premiere-uxp" }; }
  },
}));
vi.mock("../src/update.js", () => ({
  compareVersions: (left: string, right: string) => left.localeCompare(right),
  fetchLatestNpmVersion: mocks.fetchLatestNpmVersion,
}));
vi.mock("node:child_process", () => ({ execFileSync: mocks.execFileSync, spawnSync: mocks.spawnSync }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    default: {
      ...actual,
      existsSync: mocks.fsExists,
      statSync: mocks.fsStat,
      readFileSync: mocks.fsReadFileSync,
    },
  };
});

const originalArgv = process.argv;
const env = { ...process.env };
const originalSignalListeners = {
  SIGINT: new Set(process.listeners("SIGINT")),
  SIGTERM: new Set(process.listeners("SIGTERM")),
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.requestHandler = undefined;
  mocks.fetchLatestNpmVersion.mockResolvedValue("1.14.8");
  mocks.spawnSync.mockReturnValue({ status: 1, stdout: "" });
  mocks.fsExists.mockReturnValue(false);
  mocks.fsStat.mockReturnValue({ isDirectory: () => false, isFile: () => true });
  mocks.fsReadFileSync.mockReturnValue("<html><head><script>bootstrap()</script></head></html>");
  mocks.readBoundedBody.mockResolvedValue(Buffer.from("{}"));
  mocks.serveStdio.mockImplementation((factory: () => unknown) => {
    factory();
    void mocks.connect();
    return { close: mocks.closeMcp };
  });
  process.env = { ...env };
});
afterEach(() => {
  process.argv = originalArgv;
  process.env = { ...env };
  vi.restoreAllMocks();
  process.stdin.removeAllListeners("data");
  process.stdin.removeAllListeners("end");
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!originalSignalListeners[signal].has(listener)) process.removeListener(signal, listener);
    }
  }
});

function response() {
  const res: any = {
    statusCode: 200, headersSent: false, body: "", closeHandler: undefined,
    headers: {} as Record<string, string>,
    setHeader: vi.fn((name: string, value: string) => { res.headers[name.toLowerCase()] = value; }),
    getHeader: vi.fn((name: string) => res.headers[name.toLowerCase()]),
    writeHead: vi.fn((status: number) => { res.statusCode = status; res.headersSent = true; }),
    end: vi.fn((body = "") => { res.body = body; }),
    destroy: vi.fn(),
    on: vi.fn((name: string, handler: () => void) => { if (name === "close") res.closeHandler = handler; }),
    once: vi.fn((name: string, handler: () => void) => { if (name === "close") res.closeHandler = handler; }),
  };
  return res;
}

async function importCli(args: string[]) {
  process.argv = [process.execPath, "index.js", ...args];
  const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`EXIT:${code}`);
  }) as never);
  return { promise: import("../src/index.js"), exit };
}

describe("stdio CLI entry point", () => {
  it("prints help and exits successfully", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { promise, exit } = await importCli(["--help"]);
    await expect(promise).rejects.toThrow("EXIT:0");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Usage:"));
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("prints version and machine-readable doctor output", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let loaded = await importCli(["--version"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\d+\.\d+\.\d+$/));
    vi.resetModules();
    log.mockClear();
    loaded = await importCli(["--doctor", "--json"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({ schemaVersion: "premiere-pro-mcp.doctor.v1" });
  });

  it("prints human doctor and privacy-safe support bundle output", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let loaded = await importCli(["--doctor"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Premiere MCP local check"));
    vi.resetModules();
    log.mockClear();
    loaded = await importCli(["--support-bundle"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      schemaVersion: "premiere-pro-mcp.support-bundle.v1",
    });
  });

  it("prints a no-write doctor repair plan and applies no writes without the closure confirmation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let loaded = await importCli(["--doctor", "--plan-fixes"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      schemaVersion: "premiere-pro-mcp.doctor-repair-plan.v1",
    });

    vi.resetModules();
    log.mockClear();
    loaded = await importCli(["--doctor", "--apply-fixes"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(JSON.parse(String(log.mock.calls[0][0]))).toMatchObject({
      schemaVersion: "premiere-pro-mcp.doctor-repair-result.v1",
    });
    expect(JSON.parse(String(log.mock.calls[0][0])).applied).toBe(false);
  });

  it("checks for a newer release and updates a global npm installation", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mocks.fetchLatestNpmVersion.mockResolvedValueOnce(nextVersion);
    let loaded = await importCli(["--check-update"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`${currentVersion} → ${nextVersion}`));

    vi.resetModules();
    vi.clearAllMocks();
    log.mockClear();
    mocks.fetchLatestNpmVersion.mockResolvedValueOnce(nextVersion);
    mocks.spawnSync.mockReturnValue({ status: 0, stdout: `${dirname(process.cwd())}\n` });
    loaded = await importCli(["--update"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining(["install", "--global", "premiere-pro-mcp@latest"]),
      expect.objectContaining({ stdio: "inherit" }),
    );
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      process.execPath,
      expect.arrayContaining(["--install-cep"]),
      expect.objectContaining({ cwd: process.cwd() }),
    );
  });

  it("rejects conflicting update actions and leaves a current installation untouched", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    let loaded = await importCli(["--check-update", "--update"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("only one update action"));

    vi.resetModules();
    vi.clearAllMocks();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    mocks.fetchLatestNpmVersion.mockResolvedValueOnce(currentVersion);
    loaded = await importCli(["--update"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("is current"));
    expect(mocks.execFileSync).not.toHaveBeenCalled();
  });

  it("rejects CEP installation on unsupported platforms", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { promise, exit } = await importCli(["--install-cep"]);
    await expect(promise).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("supported only"));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("refuses an unknown PREMIERE_MCP_TOOL_LIST name before serving", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.resolveToolSelection.mockImplementationOnce(() => {
      throw new Error("PREMIERE_MCP_TOOL_LIST names 1 unknown tool(s): not_a_tool");
    });
    delete process.env.PREMIERE_UXP_TOKEN;
    const { promise, exit } = await importCli([]);
    // main() runs after the import resolves; a non-throwing exit mock keeps the
    // refusal from surfacing as an unhandled rejection in the test runner.
    exit.mockImplementation((() => undefined) as never);
    await promise;
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    // Written synchronously so the reason survives the immediate exit.
    expect(mocks.stderrLine).toHaveBeenCalledWith(expect.stringContaining("not_a_tool"));
    expect(mocks.stderrLine.mock.invocationCallOrder[0]).toBeLessThan(exit.mock.invocationCallOrder[0]);
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("not_a_tool"));
  });

  it("starts the stdio server with configured bridge options", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_TEMP_DIR = "C:\\custom-temp";
    process.env.PREMIERE_TIMEOUT_MS = "4321";
    delete process.env.PREMIERE_UXP_TOKEN;
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());
    expect(mocks.cleanup).toHaveBeenCalledWith({ tempDir: "C:\\custom-temp", timeoutMs: 4321 });
    expect(process.env.PREMIERE_MCP_TRANSPORT).toBe("stdio");
  });

  it("keeps stdio adapter errors out of operational logs", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    process.argv = [process.execPath, "index.js"];
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    const failure = new Error("Bearer private-token /Users/editor/private-project.mov");
    failure.name = "private-person@example.test";
    mocks.serveStdio.mock.calls[0][1].onerror(failure);
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/private-token|private-project|private-person/);
    expect(errorLog).toHaveBeenCalledWith("[premiere-pro-mcp] MCP stdio error:", "Error");
  });

  it("offers an explicit legacy stdio fallback for clients that cannot negotiate server/discover", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_MCP_PROTOCOL_MODE = "legacy";

    await import("../src/index.js");

    await vi.waitFor(() => expect(mocks.connect).toHaveBeenCalledOnce());
    expect(mocks.stdioServerTransport).toHaveBeenCalledOnce();
    expect(mocks.serveStdio).not.toHaveBeenCalled();
  });

  it("rejects an unknown MCP protocol mode before opening stdio", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_MCP_PROTOCOL_MODE = "unsupported";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await import("../src/index.js");

    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(mocks.serveStdio).not.toHaveBeenCalled();
    expect(mocks.stderrLine).toHaveBeenCalledWith(
      "[premiere-pro-mcp] Fatal error: PREMIERE_MCP_PROTOCOL_MODE must be either auto or legacy.",
    );
    expect(error).not.toHaveBeenCalled();
  });

  it("preserves the fixed bridge-mode validation message without logging its configured value", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_BRIDGE_MODE = "unsupported-private-value";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await import("../src/index.js");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
    expect(mocks.serveStdio).not.toHaveBeenCalled();
    expect(mocks.uxpStart).not.toHaveBeenCalled();
    expect(mocks.stderrLine).toHaveBeenCalledWith(
      "[premiere-pro-mcp] Fatal error: PREMIERE_BRIDGE_MODE must be either auto or cep.",
    );
    expect(JSON.stringify([error.mock.calls, mocks.stderrLine.mock.calls])).not.toContain("unsupported-private-value");
  });

  it("treats an unsubstituted Claude Desktop protocol-mode placeholder as auto", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_MCP_PROTOCOL_MODE = "${user_config.premiere_mcp_protocol_mode}";
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    expect(mocks.stdioServerTransport).not.toHaveBeenCalled();
  });

  it("forces CEP without starting a configured UXP listener", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_BRIDGE_MODE = "cep";
    process.env.PREMIERE_UXP_TOKEN = "a-secure-token-with-length";
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    const { createServer } = await import("../src/server.js");
    expect(createServer).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ bridgeMode: "cep", uxpBridge: undefined }));
    expect(mocks.uxpStart).not.toHaveBeenCalled();
  });

  it("starts the authenticated UXP bridge on the first real request and emits debug readiness details", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_UXP_TOKEN = "a-secure-token-with-length";
    process.env.PREMIERE_UXP_PORT = "7788";
    process.env.PREMIERE_MCP_DEBUG = "true";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    expect(mocks.uxpStart).not.toHaveBeenCalled();
    process.stdin.emit("data", '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    await vi.waitFor(() => expect(mocks.uxpStart).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("UXP bridge listening")));
  });

  it("leaves the UXP port unbound for a discover-only probe", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_UXP_TOKEN = "a-secure-token-with-length";
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    process.stdin.emit("data", '{"jsonrpc":"2.0","id":1,"method":"server/discover"}\n');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.uxpStart).not.toHaveBeenCalled();
  });

  it("keeps serving CEP tools and retries when another instance owns the UXP loopback port", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_UXP_TOKEN = "a-secure-token-with-length";
    mocks.uxpStart.mockRejectedValueOnce(Object.assign(new Error("address already in use"), { code: "EADDRINUSE" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    await import("../src/index.js");

    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    process.stdin.emit("data", '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining("hand the panel over")));
    expect(mocks.connect).toHaveBeenCalledOnce();
  });

  it("reports non-port UXP startup failures without taking the CEP tools down", async () => {
    process.argv = [process.execPath, "index.js"];
    process.env.PREMIERE_UXP_TOKEN = "a-secure-token-with-length";
    mocks.uxpStart.mockRejectedValueOnce(Object.assign(new Error("permission denied"), { code: "EACCES" }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);

    await import("../src/index.js");

    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    process.stdin.emit("data", '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(
      "[premiere-pro-mcp] UXP bridge failed to start:",
      "Error",
    ));
    expect(exit).not.toHaveBeenCalled();
  });

  it("reports a fatal stdio startup failure", async () => {
    process.argv = [process.execPath, "index.js"];
    mocks.serveStdio.mockImplementationOnce(() => { throw new Error("connect failed"); });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.stderrLine).toHaveBeenCalledWith(
      "[premiere-pro-mcp] Fatal error: Error",
    ));
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).not.toHaveBeenCalledWith("[premiere-pro-mcp] Fatal error:", "Error");
  });

  it("names a rejected bridge directory on stderr and still serves (#1010, #1034)", async () => {
    process.argv = [process.execPath, "index.js"];
    const reason = "Bridge path has a replaceable ancestor C:\\ (replacement_rights: S-1-5-11).";
    mocks.cleanup.mockReturnValueOnce(reason);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    await import("../src/index.js");
    await vi.waitFor(() => expect(mocks.serveStdio).toHaveBeenCalledOnce());
    expect(error).toHaveBeenCalledWith(expect.stringContaining(
      "[premiere-pro-mcp] Bridge directory check failed; CEP commands are refused until it is fixed (run verify_premiere_connection for details): ",
    ));
    expect(error).toHaveBeenCalledWith(expect.stringContaining(reason));
    expect(exit).not.toHaveBeenCalled();
  });

  it("runs and diagnoses the Windows CEP installer", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    let loaded = await importCli(["--install-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining(["-File"]),
      expect.objectContaining({ stdio: "inherit" }),
    );
    vi.resetModules();
    mocks.execFileSync.mockClear();
    log.mockClear();
    loaded = await importCli(["--diagnose-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync.mock.calls[0][1]).toContain("-Diagnose");
    vi.resetModules();
    mocks.execFileSync.mockClear();
    loaded = await importCli(["--uninstall-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync.mock.calls[0][1]).toEqual(expect.arrayContaining([
      expect.stringMatching(/uninstall-cep\.ps1$/),
    ]));
  });

  it("routes After Effects connector actions to the separate host target", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const loaded = await importCli(["--install-after-effects-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync.mock.calls[0][1]).toEqual(expect.arrayContaining([
      "-ConnectorHost",
      "AfterEffects",
    ]));
  });

  it("runs the macOS CEP diagnostic script", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const loaded = await importCli(["--diagnose-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "bash",
      [expect.stringMatching(/install-cep\.sh$/), "--diagnose"],
      expect.objectContaining({ stdio: "inherit" }),
    );
    expect(loaded.exit).toHaveBeenCalledWith(0);
  });

  it("runs the macOS After Effects diagnostic script with an isolated host flag", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(console, "log").mockImplementation(() => {});
    const loaded = await importCli(["--diagnose-after-effects-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "bash",
      [expect.stringMatching(/install-cep\.sh$/), "--diagnose", "--after-effects"],
      expect.objectContaining({ stdio: "inherit" }),
    );
  });

  it("runs the macOS CEP uninstaller and rejects conflicting CEP actions", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    vi.spyOn(console, "log").mockImplementation(() => {});
    let loaded = await importCli(["--uninstall-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:0");
    expect(mocks.execFileSync).toHaveBeenCalledWith(
      "bash",
      [expect.stringMatching(/uninstall-cep\.sh$/), "--user"],
      expect.objectContaining({ stdio: "inherit" }),
    );
    vi.resetModules();
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    loaded = await importCli(["--install-cep", "--uninstall-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("only one CEP action"));
  });

  it("reports a failed CEP installer command", async () => {
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    mocks.execFileSync.mockImplementationOnce(() => { throw new Error("installer failed"); });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const loaded = await importCli(["--install-cep"]);
    await expect(loaded.promise).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("installation failed"));
  });
});

describe("HTTP entry point", () => {
  async function loadHttp(auth = "strong-test-token") {
    process.env.MCP_AUTH_TOKEN = auth;
    delete process.env.ALLOW_UNAUTHENTICATED;
    process.env.NODE_ENV = "test";
    await import("../src/http-server.js");
    return mocks.requestHandler!;
  }

  async function loadOAuth() {
    delete process.env.MCP_AUTH_TOKEN;
    delete process.env.ALLOW_UNAUTHENTICATED;
    process.env.NODE_ENV = "production";
    process.env.MCP_OAUTH_ISSUER = "https://identity.example.com";
    process.env.MCP_OAUTH_AUDIENCE = "https://premiere.example.com/mcp";
    process.env.MCP_OAUTH_JWKS_URI = "https://identity.example.com/.well-known/jwks.json";
    process.env.MCP_PUBLIC_URL = "https://premiere.example.com";
    process.env.MCP_OAUTH_REQUIRED_SCOPES = "premiere:mcp";
    process.env.MCP_OAUTH_ALLOWED_SUBJECTS = "user-1";
    await import("../src/http-server.js");
    return mocks.requestHandler!;
  }

  it("can bind to loopback, serves health, and rejects missing bearer credentials", async () => {
    process.env.MCP_HTTP_HOST = "127.0.0.1";
    const handler = await loadHttp();
    expect(mocks.listen).toHaveBeenCalledWith(expect.any(Number), "127.0.0.1", expect.any(Function));
    const health = response();
    await handler({ method: "GET", url: "/health", headers: {} }, health);
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toMatchObject({ status: "ok" });

    const denied = response();
    await handler({ method: "POST", url: "/mcp", headers: {} }, denied);
    expect(denied.statusCode).toBe(401);
    expect(mocks.capture).toHaveBeenCalledWith("mcp_connection_attempt", expect.objectContaining({ outcome: "unauthorized" }));
  });

  it("rejects malformed and incorrect bearer credentials", async () => {
    const handler = await loadHttp();
    for (const authorization of ["Basic strong-test-token", "Bearer short", "Bearer xxxxxxxxxxxxxxxxx"]) {
      const denied = response();
      await handler({ method: "POST", url: "/mcp", headers: { authorization } }, denied);
      expect(denied.statusCode).toBe(401);
    }
  });

  it("publishes OAuth protected-resource metadata without authentication", async () => {
    const handler = await loadOAuth();
    const res = response();
    await handler({ method: "GET", url: "/.well-known/oauth-protected-resource/mcp", headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({
      resource: "https://premiere.example.com/mcp",
      authorization_servers: ["https://identity.example.com"],
    });
    expect(mocks.oauthAuthenticate).not.toHaveBeenCalled();
  });

  it("returns discoverable OAuth challenges and separates invalid token from insufficient scope", async () => {
    let handler = await loadOAuth();
    mocks.oauthAuthenticate.mockResolvedValueOnce({ authenticated: false, error: "invalid_token" });
    const invalid = response();
    await handler({ method: "POST", url: "/mcp", headers: {} }, invalid);
    expect(invalid.statusCode).toBe(401);
    expect(invalid.writeHead).toHaveBeenCalledWith(401, expect.objectContaining({
      "WWW-Authenticate": expect.stringContaining("/.well-known/oauth-protected-resource/mcp"),
      "Cache-Control": "no-store",
    }));

    vi.resetModules();
    handler = await loadOAuth();
    mocks.oauthAuthenticate.mockResolvedValueOnce({ authenticated: false, error: "insufficient_scope" });
    const insufficient = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer redacted" } }, insufficient);
    expect(insufficient.statusCode).toBe(403);
    expect(insufficient.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({
      "WWW-Authenticate": expect.stringContaining('error="insufficient_scope"'),
    }));
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });

  it("rate-limits before OAuth verification work", async () => {
    process.env.MCP_RATE_LIMIT_PER_MINUTE = "1";
    process.env.MCP_RATE_LIMIT_BURST = "1";
    const handler = await loadOAuth();
    const request = { method: "POST", url: "/mcp", headers: {}, socket: { remoteAddress: "203.0.113.9" } };
    const first = response();
    await handler(request, first);
    const second = response();
    await handler(request, second);
    expect(mocks.oauthAuthenticate).toHaveBeenCalledOnce();
    expect(second.statusCode).toBe(429);
  });

  it("allows an explicitly unauthenticated deployment", async () => {
    process.env.ALLOW_UNAUTHENTICATED = "1";
    delete process.env.MCP_AUTH_TOKEN;
    process.env.NODE_ENV = "test";
    await import("../src/http-server.js");
    const res = response();
    await mocks.requestHandler!({ method: "POST", url: "/mcp", headers: {} }, res);
    expect(mocks.handleRequest).toHaveBeenCalledOnce();
  });

  it("refuses to start without authentication or an explicit override", async () => {
    delete process.env.ALLOW_UNAUTHENTICATED;
    delete process.env.MCP_AUTH_TOKEN;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);
    await expect(import("../src/http-server.js")).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Refusing to start"), expect.stringContaining("MCP_AUTH_TOKEN"));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("refuses an unauthenticated production HTTP deployment", async () => {
    process.env.ALLOW_UNAUTHENTICATED = "1";
    delete process.env.MCP_AUTH_TOKEN;
    process.env.NODE_ENV = "production";
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`EXIT:${code}`);
    }) as never);
    await expect(import("../src/http-server.js")).rejects.toThrow("EXIT:1");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("Refusing to start"), expect.stringContaining("MCP_AUTH_TOKEN"));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("rejects non-exact MCP paths and unsupported methods before server construction", async () => {
    const handler = await loadHttp();
    const incorrectPath = response();
    await handler({ method: "POST", url: "/mcp-typo", headers: {} }, incorrectPath);
    expect(incorrectPath.statusCode).toBe(404);
    expect(mocks.connect).not.toHaveBeenCalled();

    const wrongMethod = response();
    await handler({ method: "PUT", url: "/mcp?client=test", headers: {} }, wrongMethod);
    expect(wrongMethod.statusCode).toBe(405);
    expect(wrongMethod.writeHead).toHaveBeenCalledWith(405, expect.objectContaining({ Allow: "GET, POST, DELETE" }));
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("rejects chunked over-limit and malformed POST bodies before transport construction", async () => {
    const handler = await loadHttp();
    mocks.readBoundedBody.mockRejectedValueOnce(new RequestBodyTooLargeError());
    const tooLarge = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, tooLarge);
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.writeHead).toHaveBeenCalledWith(413, expect.objectContaining({ Connection: "close" }));
    expect(mocks.connect).not.toHaveBeenCalled();

    mocks.readBoundedBody.mockResolvedValueOnce(Buffer.from("not-json"));
    const malformed = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, malformed);
    expect(malformed.statusCode).toBe(400);
    expect(JSON.parse(malformed.body)).toMatchObject({ jsonrpc: "2.0", error: { code: -32700 }, id: null });
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("handles authorized MCP requests and closes request resources", async () => {
    const handler = await loadHttp();
    const res = response();
    const req = {
      method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" },
    };
    await handler(req, res);
    expect(mocks.connect).toHaveBeenCalledOnce();
    expect(mocks.handleRequest).toHaveBeenCalledOnce();
    expect(mocks.capture).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ outcome: "succeeded", status_code: 204 }));
    res.closeHandler();
    expect(mocks.closeTransport).toHaveBeenCalled();
    expect(mocks.closeMcp).toHaveBeenCalled();
  });

  it("bounds DELETE request bodies before the MCP transport handles them", async () => {
    const handler = await loadHttp();
    const res = response();
    await handler({ method: "DELETE", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, res);
    expect(mocks.readBoundedBody).toHaveBeenCalledOnce();
    expect(mocks.handleRequest).toHaveBeenCalledOnce();
  });

  it("keeps request and adapter failures out of operational logs", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    const handler = await loadHttp();
    const sensitive = new Error("Bearer private-token /Users/editor/private-project.mov");
    sensitive.name = "private-person@example.test";
    const sdk = await import("@modelcontextprotocol/server");
    const node = await import("@modelcontextprotocol/node");
    (vi.mocked(sdk.createMcpHandler).mock.calls[0][1] as any).onerror(sensitive);
    (vi.mocked(node.toNodeHandler).mock.calls[0][1] as any).onerror(sensitive);
    mocks.handleRequest.mockRejectedValueOnce(sensitive);
    const res = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, res);
    expect(res.statusCode).toBe(500);
    expect(JSON.stringify(errorLog.mock.calls)).not.toMatch(/private-token|private-project|private-person/);
    expect(errorLog).toHaveBeenCalledWith("[premiere-pro-mcp] Request error:", "Error");
  });

  it("returns 500 when MCP request handling fails", async () => {
    const handler = await loadHttp();
    mocks.handleRequest.mockRejectedValueOnce(new TypeError("broken"));
    const res = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, res);
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body)).toEqual({ error: "Internal server error" });
    expect(mocks.capture).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ outcome: "failed", error_type: "TypeError" }));
  });

  it("records an MCP response status failure and preserves an already-started response", async () => {
    let handler = await loadHttp();
    mocks.handleRequest.mockImplementationOnce(async (_req, res) => { res.statusCode = 422; });
    const failedStatus = response();
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, failedStatus);
    expect(mocks.capture).toHaveBeenCalledWith("mcp_request", expect.objectContaining({
      outcome: "failed", method: "POST", status_code: 422,
    }));

    vi.resetModules();
    handler = await loadHttp();
    mocks.handleRequest.mockRejectedValueOnce("non-error failure");
    const started = response();
    started.headersSent = true;
    await handler({ method: "POST", url: "/mcp", headers: { authorization: "Bearer strong-test-token" } }, started);
    expect(started.writeHead).not.toHaveBeenCalled();
    expect(mocks.capture).toHaveBeenCalledWith("mcp_request", expect.objectContaining({ error_type: "UnknownError" }));
  });

  it("reports the running package version from the health endpoint", async () => {
    const handler = await loadHttp();
    const res = response();
    await handler({ method: "GET", url: "/health", headers: {} }, res);
    expect(JSON.parse(res.body)).toEqual({ status: "ok", service: "premiere-pro-mcp", version: "9.9.9-test" });
  });

  it("redirects website paths on public aliases to premiere-pro-mcp.com, preserving path and query", async () => {
    const handler = await loadHttp();
    for (const [url, host, expected] of [
      ["/", "premiere-pro-mcp.fly.dev", "https://premiere-pro-mcp.com/"],
      ["/docs/?utm_source=github&x=%2F", "premiere-pro-mcp.fly.dev", "https://premiere-pro-mcp.com/docs/?utm_source=github&x=%2F"],
      ["/llms.txt", "PREMIERE-PRO-MCP.FLY.DEV:443", "https://premiere-pro-mcp.com/llms.txt"],
      ["/changelog", "www.premiere-pro-mcp.com", "https://premiere-pro-mcp.com/changelog"],
      ["//untrusted.example/path?q=1", "premiere-pro-mcp.fly.dev", "https://premiere-pro-mcp.com/path?q=1"],
      ["http://untrusted.example/path", "premiere-pro-mcp.fly.dev", "https://premiere-pro-mcp.com/path"],
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const res = response();
        await handler({ method, url, headers: { host } }, res);
        expect(res.writeHead).toHaveBeenCalledWith(308, expect.objectContaining({ Location: expected }));
        expect(res.body).toBe("");
      }
    }
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("returns a small 404 for other hosts and never trusts forwarded host names", async () => {
    const handler = await loadHttp();
    for (const host of [
      undefined,
      "localhost:3000",
      "self-hosted.example",
      "premiere-pro-mcp.com",
      "www.premiere-pro-mcp.com.attacker.example",
      "premiere-pro-mcp.fly.dev.attacker.example",
    ]) {
      const res = response();
      await handler({ method: "GET", url: "/docs/", headers: { host, "x-forwarded-host": "premiere-pro-mcp.fly.dev" } }, res);
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body)).toEqual({ error: "Not found" });
      expect(res.writeHead).toHaveBeenCalledWith(404, expect.objectContaining({ "Cache-Control": "no-store" }));
    }

    const head = response();
    await handler({ method: "HEAD", url: "/missing", headers: { host: "localhost:3000" } }, head);
    expect(head.statusCode).toBe(404);
    expect(head.body).toBe("");
  });

  it("keeps MCP, health, and OAuth discovery outside website redirects on public aliases", async () => {
    const handler = await loadOAuth();
    for (const [url, status] of [
      ["/health", 200],
      ["/.well-known/oauth-protected-resource", 200],
      ["/.well-known/oauth-protected-resource/mcp", 200],
    ] as const) {
      const res = response();
      await handler({ method: "GET", url, headers: { host: "premiere-pro-mcp.fly.dev" } }, res);
      expect(res.statusCode).toBe(status);
    }

    mocks.oauthAuthenticate.mockResolvedValueOnce({ authenticated: false, error: "missing_token" });
    const mcp = response();
    await handler({ method: "GET", url: "/mcp", headers: { host: "premiere-pro-mcp.fly.dev" } }, mcp);
    expect(mcp.statusCode).toBe(401);
  });

  it("does not redirect non-GET requests to website paths", async () => {
    const handler = await loadHttp();
    const res = response();
    await handler({ method: "POST", url: "/api/landing-events", headers: { host: "premiere-pro-mcp.fly.dev" } }, res);
    expect(res.statusCode).toBe(404);
    expect(mocks.readBoundedBody).not.toHaveBeenCalled();
  });
});
