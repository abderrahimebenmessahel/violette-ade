#!/usr/bin/env node
/**
 * `violette-mcp` — MCP over stdio adapter for the Violette ADE Automation API.
 *
 * stdout carries MCP JSON-RPC frames only. Diagnostics and typed errors go to
 * stderr. The capability token is read from the state directory's automation
 * area by the canonical Automation API client; there is no `--token` option.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { automationError } from "@violette/automation-api";
import {
  ADAPTER_HELP,
  ADAPTER_VERSION,
  AdapterUsageError,
  parseAdapterArgv,
} from "./config.ts";
import { createVioletteAdeMcpServer } from "./server.ts";

function stderrJson(error: { code: string; message: string; retryable: boolean }): string {
  return `${JSON.stringify({ error }, undefined, 2)}\n`;
}

export async function runMcpStdio(
  argv: readonly string[],
  io: {
    stdout(text: string): void;
    stderr(text: string): void;
    env?: NodeJS.ProcessEnv;
  },
): Promise<number> {
  let parsed: ReturnType<typeof parseAdapterArgv>;
  try {
    parsed = parseAdapterArgv(argv, io.env ?? process.env);
  } catch (error) {
    const message =
      error instanceof AdapterUsageError ? error.message : "invalid adapter arguments";
    io.stderr(stderrJson(automationError("INVALID_PARAMS", message, false)));
    return 2;
  }
  if (parsed.action === "help") {
    io.stdout(`${ADAPTER_HELP}\n`);
    return 0;
  }
  if (parsed.action === "version") {
    io.stdout(`${JSON.stringify(ADAPTER_VERSION)}\n`);
    return 0;
  }
  const server = createVioletteAdeMcpServer({
    profile: parsed.profile,
    stateDir: parsed.stateDir,
  });
  const transport = new StdioServerTransport();
  try {
    await server.connect(transport);
  } catch {
    io.stderr(stderrJson(automationError("INTERNAL_ERROR", "violette-mcp failed to start", false)));
    return 1;
  }
  await new Promise<void>(resolve => {
    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      resolve();
    };
    process.stdin.once("end", finish);
    process.stdin.once("close", finish);
    process.once("SIGINT", finish);
    process.once("SIGTERM", finish);
  });
  await server.close().catch(() => undefined);
  return 0;
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  void runMcpStdio(process.argv.slice(2), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  })
    .then(code => {
      process.exitCode = code;
    })
    .catch(() => {
      process.stderr.write(
        stderrJson(automationError("INTERNAL_ERROR", "violette-mcp failed", false)),
      );
      process.exitCode = 1;
    });
}
