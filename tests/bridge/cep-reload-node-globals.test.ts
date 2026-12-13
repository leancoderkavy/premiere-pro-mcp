import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

const premiere = readFileSync(new URL("../../cep-plugin/main.js", import.meta.url), "utf8");
const afterEffects = readFileSync(new URL("../../after-effects-cep-plugin/main.js", import.meta.url), "utf8");

function FakeBuffer() {}
FakeBuffer.from = () => FakeBuffer;

function loadPremiereInit(cepNode: { require?: (name: string) => unknown; Buffer?: unknown }) {
  const start = premiere.indexOf("function nodeCep()");
  const end = premiere.indexOf("function defaultBridgeDirectory()");
  let runtime: Record<string, unknown> | undefined;
  runInNewContext(premiere.slice(start, end), {
    cep_node: cepNode,
    window: {},
    MCPBridgeDirectorySecurity: {
      createBridgeDirectorySecurity: (value: Record<string, unknown>) => {
        runtime = value;
        return { ok: true };
      },
    },
  });
  return runtime;
}

describe("CEP Node globals after an in-panel reload (#1041)", () => {
  it("does not pass the window Buffer global into bridge-directory security", () => {
    expect(premiere).not.toMatch(/Buffer:\s*Buffer\s*,/);
    expect(afterEffects).not.toMatch(/Buffer:\s*Buffer\s*,/);
    expect(premiere).toContain("Buffer: nodeBuffer()");
    expect(afterEffects).toContain("Buffer: nodeBuffer()");
  });

  it("creates bridge-directory security from cep_node.require when Buffer and require are gone", () => {
    const runtime = loadPremiereInit({
      require: (name) => name === "buffer" ? { Buffer: FakeBuffer } : { platform: () => "win32" },
      Buffer: FakeBuffer,
    });
    expect(runtime?.Buffer).toBe(FakeBuffer);
  });

  it("falls back to cep_node.Buffer when require('buffer') is missing", () => {
    const runtime = loadPremiereInit({
      require: (name) => {
        if (name === "buffer") throw new Error("buffer module unavailable");
        return { platform: () => "win32" };
      },
      Buffer: FakeBuffer,
    });
    expect(runtime?.Buffer).toBe(FakeBuffer);
  });
});
