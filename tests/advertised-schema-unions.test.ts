import { describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createServer } from "../src/server.js";
import { UxpWebSocketBridge } from "../src/bridge/uxp-websocket-bridge.js";

// Anthropic rejects a tool whose input schema has a top-level union, and Claude
// Code sends every registered tool, so one such schema fails each request (#1030).
describe("advertised tool schemas", () => {
  it.each([
    ["full", false], ["full", true], ["compact", false], ["compact", true],
  ] as const)("have no top-level union (%s profile, UXP configured: %s)", async (schemaProfile, withUxp) => {
    const uxpBridge = withUxp ? new UxpWebSocketBridge({ token: "advertised-schema-test-token", port: 0 }) : undefined;
    const server = createServer({}, { schemaProfile, toolPacks: "full", uxpBridge });
    const client = new Client({ name: "schema-union-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      const names: string[] = [];
      const offenders: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : undefined);
        for (const tool of page.tools) {
          names.push(tool.name);
          for (const union of ["anyOf", "oneOf", "allOf"]) if (union in tool.inputSchema) offenders.push(`${tool.name}.${union}`);
        }
        cursor = page.nextCursor;
      } while (cursor);
      expect(offenders).toEqual([]);
      expect(names).toContain("set_source_in_out");
      expect(names.includes("inspect_unique_identity_uxp") || !withUxp || names.some((name) => name.endsWith("_uxp"))).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  }, 120000);
});
