/**
 * MCP server over the canonical Automation API.
 *
 * This is a thin interop layer: it exposes typed tools, validates arguments,
 * maps each tool to one existing Automation API method, and passes sanitized
 * results and typed errors through unchanged. It never imports RuntimeCore,
 * hosts a runtime, writes Canon, or bypasses the Automation API.
 */
import {
  Server,
} from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import {
  automationError,
  type AutomationError,
  type AutomationProfile,
} from "@violette/automation-api";
import {
  connectWithAbort,
  toAutomationError,
  withAutomationClient,
  type AutomationConnectionOptions,
} from "./automation.ts";
import { findTool, toolsForProfile, type ToolDefinition } from "./tools.ts";
import { ToolValidationError, validateToolArguments } from "./validate.ts";

export const MCP_SERVER_NAME = "violette-mcp";
export const MCP_SERVER_VERSION = "0.2.0";
export const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
export const LIST_PROBE_TIMEOUT_MS = 1_500;

export interface McpAdapterOptions {
  profile: AutomationProfile;
  stateDir: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  listProbeTimeoutMs?: number;
}

interface ServerProfileProbe {
  profile: AutomationProfile;
  methods: readonly string[];
}

function toMcpTool(definition: ToolDefinition): Tool {
  return {
    name: definition.name,
    title: definition.title,
    description: definition.description,
    inputSchema: definition.inputSchema as unknown as Tool["inputSchema"],
    annotations: definition.annotations,
  };
}

function successResult(result: unknown): CallToolResult {
  const structuredContent =
    typeof result === "object" && result !== null && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : { value: result ?? null };
  return {
    content: [{ type: "text", text: JSON.stringify(result ?? null) }],
    structuredContent,
    isError: false,
  };
}

function errorResult(error: AutomationError): CallToolResult {
  // Preserve the exact typed error shape from the Automation API. Do not add
  // request arguments, tokens, paths, or transport details.
  const payload = {
    error: {
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    },
  };
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: true,
  };
}

function safeToolName(name: string): string {
  return name.slice(0, 128).replace(/[\u0000-\u001f\u007f]/g, "?");
}

function connectionOptions(options: McpAdapterOptions): AutomationConnectionOptions {
  return {
    stateDir: options.stateDir,
    connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  };
}

async function probeServerProfile(
  options: McpAdapterOptions,
  signal: AbortSignal,
): Promise<ServerProfileProbe | null> {
  if (options.profile !== "e2e") return null;
  let client = null;
  try {
    client = await connectWithAbort(connectionOptions(options), signal, {
      connectTimeoutMs: options.listProbeTimeoutMs ?? LIST_PROBE_TIMEOUT_MS,
    });
    return { profile: client.profile, methods: [...client.methods] };
  } catch {
    // Unavailable/disabled app or missing token: tools/list stays read-only and
    // tool calls report the typed Automation API error.
    return null;
  } finally {
    client?.close();
  }
}

/**
 * Create an MCP server instance bound to one state directory and adapter
 * profile. Connect it to `StdioServerTransport` in the bin entry point or to a
 * test transport.
 */
export function createVioletteAdeMcpServer(options: McpAdapterOptions): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Violette ADE Automation API 1.1 adapter with task-scoped tools. Read-only diagnostics " +
        "by default, including violette_list_tasks. Task-scoped read tools accept an " +
        "optional taskId that defaults to the focused/default task reported by getStatus; " +
        "control tools require an explicit taskId. Control tools are exposed only when " +
        "both this adapter is launched with --profile e2e and the connected Violette ADE app " +
        "reports the E2E automation profile. Results are sanitized by the Automation API; " +
        "failures are typed { error: { code, message, retryable } } tool results.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
    const probe = await probeServerProfile(options, extra.signal);
    return {
      tools: toolsForProfile(options.profile, probe).map(toMcpTool),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const toolName = request.params.name;
    const definition = findTool(toolName);
    if (definition === undefined) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `Unknown tool: ${safeToolName(toolName)}`,
      );
    }
    if (definition.profile === "control" && options.profile !== "e2e") {
      return errorResult(
        automationError(
          "METHOD_FORBIDDEN",
          "automation control tools require the adapter --profile e2e and an E2E automation server",
          false,
        ),
      );
    }
    let params: Record<string, unknown>;
    try {
      params = validateToolArguments(definition.inputSchema, request.params.arguments);
    } catch (error) {
      if (error instanceof ToolValidationError) {
        return errorResult(automationError("INVALID_PARAMS", error.message, false));
      }
      return errorResult(automationError("INVALID_PARAMS", "tool arguments are invalid", false));
    }
    try {
      const result = await withAutomationClient(
        connectionOptions(options),
        extra.signal,
        client => definition.invoke(client, params, extra.signal),
      );
      return successResult(result);
    } catch (error) {
      return errorResult(toAutomationError(error));
    }
  });

  return server;
}
