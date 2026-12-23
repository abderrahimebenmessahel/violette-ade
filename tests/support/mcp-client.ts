/**
 * Small MCP stdio test client helpers built on the official SDK so protocol
 * tests exercise real initialize/tools/list/tools/call over child-process
 * stdio, not an in-process shortcut.
 */
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export const repoRoot = path.resolve(process.cwd());
export const mcpAdapterBinPath = path.join(
  repoRoot,
  "packages",
  "mcp-adapter",
  "dist",
  "bin.js",
);

export interface AdapterArgOptions {
  profile?: "read-only" | "e2e";
  stateDir?: string;
  userDataDir?: string;
  extra?: readonly string[];
}

export function adapterArgs(options: AdapterArgOptions = {}): string[] {
  const args: string[] = [];
  if (options.profile !== undefined) args.push("--profile", options.profile);
  if (options.stateDir !== undefined) args.push("--state-dir", options.stateDir);
  if (options.userDataDir !== undefined) args.push("--user-data-dir", options.userDataDir);
  args.push(...(options.extra ?? []));
  return args;
}

export interface SpawnedMcpAdapter {
  client: Client;
  transport: StdioClientTransport;
  args: string[];
  stderrText(): string;
  close(): Promise<void>;
}

export async function connectMcpAdapter(
  args: readonly string[],
  env: Record<string, string> = {},
): Promise<SpawnedMcpAdapter> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpAdapterBinPath, ...args],
    env,
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr?.on("data", chunk => {
    stderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
  });
  const client = new Client({ name: "violette-mcp-test-client", version: "0.1.0" });
  await client.connect(transport);
  return {
    client,
    transport,
    args: [...args],
    stderrText: () => stderr,
    close: async () => {
      await client.close().catch(() => undefined);
    },
  };
}

export interface TypedToolError {
  code: string;
  message: string;
  retryable: boolean;
}

export interface ToolCallResultShape {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export function toolStructured<T = Record<string, unknown>>(result: unknown): T {
  const shape = result as ToolCallResultShape;
  return shape.structuredContent as T;
}

export function toolError(result: unknown): TypedToolError {
  const shape = result as ToolCallResultShape;
  const error = shape.structuredContent?.["error"];
  if (typeof error !== "object" || error === null) {
    throw new Error("tool result does not contain a typed structured error");
  }
  const record = error as Record<string, unknown>;
  return {
    code: String(record["code"]),
    message: String(record["message"]),
    retryable: record["retryable"] === true,
  };
}

export function toolText(result: unknown): string {
  const shape = result as ToolCallResultShape;
  const content = shape.content ?? [];
  return content
    .filter((item): item is { type: string; text: string } => item.type === "text" && typeof item.text === "string")
    .map(item => item.text)
    .join("\n");
}

export function serializedToolOutput(result: unknown): string {
  const shape = result as ToolCallResultShape;
  return JSON.stringify({
    content: shape.content,
    structuredContent: shape.structuredContent,
    isError: shape.isError === true,
  });
}
