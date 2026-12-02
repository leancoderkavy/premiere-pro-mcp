import { buildToolScript, escapeForExtendScript } from "../bridge/script-builder.js";
import { sendCommand, sendPanelCommand, BridgeOptions } from "../bridge/file-bridge.js";

export function getWorkspaceTools(bridgeOptions: BridgeOptions) {
  return {
    get_workspaces: {
      description: "List all available workspace layouts in Premiere Pro",
      parameters: {},
      handler: async () => {
        const script = buildToolScript(`
          var workspaces = app.getWorkspaces();
          if (!workspaces) return __refuse("Could not retrieve workspaces");
          var list = [];
          for (var i = 0; i < workspaces.length; i++) {
            list.push(workspaces[i]);
          }
          return __result({ workspaces: list, count: list.length });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    set_workspace: {
      description: "Request a workspace layout. The documented API has no current-workspace getter; acceptance is committed_unverified and the visible layout must be checked in Premiere.",
      parameters: {
        type: "object" as const,
        properties: {
          name: {
            type: "string",
            description: "Name of the workspace to activate (use get_workspaces to see available options)",
          },
        },
        required: ["name"],
      },
      handler: async (args: { name: string }) => {
        if (typeof args.name !== "string" || !args.name.trim()) return { success: false, error: "name must be a non-empty workspace name." };
        const script = buildToolScript(`
          var result = app.setWorkspace("${escapeForExtendScript(args.name)}");
          if (result === false) return __error("Failed to set workspace: ${escapeForExtendScript(args.name)}", { set: false, verified: false, outcome: "failed" });
          return __result({ set: result === true ? true : null, workspace: "${escapeForExtendScript(args.name)}", requestedWorkspace: "${escapeForExtendScript(args.name)}", appliedWorkspace: null, verified: false, outcome: "committed_unverified", verification: "api-return", limitation: "The documented API has no current-workspace getter; check the visible layout in Premiere." });
        `);
        return sendCommand(script, bridgeOptions);
      },
    },

    list_extensions: {
      description: "List the CEP extension panels installed in Premiere Pro (id, name, window type, and the isActive flag CEP reports). isActive does not show whether a panel is open: in Premiere 26.3 it stayed false for open panels. Use an id with open_extension. CEP connector only.",
      parameters: {},
      handler: async () => sendPanelCommand({ action: "list_extensions" }, bridgeOptions),
    },

    open_extension: {
      description: "Open an installed CEP extension panel in Premiere Pro by its extension id (see list_extensions). CEP has no panel-visibility getter, so success is committed_unverified: check the panel in Premiere. Another extension cannot be closed from here. CEP connector only.",
      parameters: {
        type: "object" as const,
        properties: {
          extension_id: {
            type: "string",
            description: "Extension id from list_extensions, for example com.example.panel",
          },
          params: {
            type: "string",
            description: "Optional startup parameters passed to the extension; usually omitted",
          },
        },
        required: ["extension_id"],
      },
      handler: async (args: { extension_id: string; params?: string }) => {
        if (typeof args.extension_id !== "string" || !args.extension_id.trim()) {
          return { success: false, error: "extension_id must be a non-empty extension id (see list_extensions)." };
        }
        return sendPanelCommand({ action: "open_extension", extensionId: args.extension_id.trim(), params: typeof args.params === "string" ? args.params : "" }, bridgeOptions);
      },
    },

    list_extension_actions: {
      description: "List the actions that installed CEP extensions offer to agents in Premiere Pro (each product's actions with their input schemas, its skills, and with ping: true whether its panel answers). A product opts in by shipping mcp/actions.ppro.json in its extension bundle (Chroma product-automation contract v1). Run an action with call_extension_action. CEP connector only.",
      parameters: {
        type: "object" as const,
        properties: {
          ping: { type: "boolean", description: "Also ping each product's panel (about 1.5 s) and report ready, busy, not_ready, not_licensed or not_answering (closed panels are opened by call_extension_action)." },
          include_output_schemas: { type: "boolean", description: "Include each action's output schema (documentation only)." },
        },
      },
      handler: async (args: { ping?: boolean; include_output_schemas?: boolean } = {}) =>
        sendPanelCommand({ action: "list_extension_actions", ping: args.ping === true, includeSchemas: args.include_output_schemas === true }, bridgeOptions),
    },

    call_extension_action: {
      description: "Run one action of an installed CEP extension (see list_extension_actions), through the extension's own panel code, and return its result. Arguments are checked against the action's input schema first. A closed panel is opened and the request sent once more. Long actions keep the connector busy until they answer (up to the action's timeout). For a writing action the outcome is applied, no_op, not_applied or unknown; unknown means inspect Premiere before retrying. After panel_not_ready, retry with the same request_id: the product never runs one id twice. CEP connector only.",
      parameters: {
        type: "object" as const,
        properties: {
          product: { type: "string", description: "Product name from list_extension_actions, for example voxmark" },
          action: { type: "string", description: "Action name from list_extension_actions" },
          args: { type: "object", description: "The action's arguments, as its input_schema describes" },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 1800000, description: "Override the action's own timeout" },
          request_id: { type: "string", maxLength: 128, description: "Reuse the request_id of an earlier call that ended in panel_not_ready, so a late request is not run twice" },
        },
        required: ["product", "action"],
      },
      handler: async (args: { product: string; action: string; args?: Record<string, unknown>; timeout_ms?: number; request_id?: string }) => {
        if (typeof args.product !== "string" || !args.product.trim()) return { success: false, error: "product must be a product name from list_extension_actions." };
        if (typeof args.action !== "string" || !args.action.trim()) return { success: false, error: "action must be an action name from list_extension_actions." };
        if (args.args !== undefined && (args.args === null || typeof args.args !== "object" || Array.isArray(args.args))) return { success: false, error: "args must be an object." };
        if (args.timeout_ms !== undefined && !(Number.isInteger(args.timeout_ms) && args.timeout_ms >= 1000 && args.timeout_ms <= 1_800_000)) return { success: false, error: "timeout_ms must be an integer from 1000 to 1800000." };
        if (args.request_id !== undefined && (typeof args.request_id !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(args.request_id))) return { success: false, error: "request_id must be the request_id an earlier call returned." };
        const product = args.product.trim();
        const action = args.action.trim();
        // The action's timeout and whether it writes decide how long the bridge waits and how a
        // missing answer is reported, so read them first (a quick panel command).
        const listed = await sendPanelCommand({ action: "list_extension_actions" }, bridgeOptions);
        if (!listed.success) return listed;
        const products = ((listed.data as { products?: Array<{ product: string; actions: Array<{ name: string; writes: boolean; timeout_ms: number }> }> } | undefined)?.products) ?? [];
        const spec = products.find((p) => p.product === product)?.actions.find((a) => a.name === action);
        const actionTimeout = args.timeout_ms ?? spec?.timeout_ms ?? 120_000;
        // Ack 2 s + panel open up to 15 s + retry ack 2 s + the action + 10 s grace, plus slack.
        const timeoutMs = actionTimeout + 2_000 + 15_000 + 2_000 + 10_000 + 15_000;
        const writes = spec ? spec.writes === true : true;
        return sendPanelCommand(
          { action: "call_extension_action", product, actionName: action, args: args.args ?? {}, timeoutMs: args.timeout_ms, requestId: args.request_id },
          { ...bridgeOptions, timeoutMs, mutating: writes, mutationOnTimeout: writes },
        );
      },
    },
  };
}
