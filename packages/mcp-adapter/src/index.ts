/**
 * @violette/mcp-adapter public entry point.
 *
 * Thin MCP stdio adapter over `@violette/automation-api`. This package is a
 * developer/automation surface; it is not shipped inside the Violette ADE desktop
 * application.
 */
export {
  ADAPTER_HELP,
  ADAPTER_VERSION,
  AdapterUsageError,
  parseAdapterArgv,
  resolveStateDir,
  type AdapterCliResult,
  type AdapterProfile,
} from "./config.ts";
export {
  CONTROL_TOOL_NAMES,
  READ_ONLY_TOOL_NAMES,
  TOOL_DEFINITIONS,
  findTool,
  toolsForProfile,
  type ToolAnnotations,
  type ToolDefinition,
} from "./tools.ts";
export { ToolValidationError, validateToolArguments, type JsonSchema } from "./validate.ts";
export {
  abortedAutomationError,
  connectWithAbort,
  toAutomationError,
  withAutomationClient,
  type AutomationConnectionOptions,
} from "./automation.ts";
export {
  DEFAULT_CONNECT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  LIST_PROBE_TIMEOUT_MS,
  MCP_SERVER_NAME,
  MCP_SERVER_VERSION,
  createVioletteAdeMcpServer,
  type McpAdapterOptions,
} from "./server.ts";
