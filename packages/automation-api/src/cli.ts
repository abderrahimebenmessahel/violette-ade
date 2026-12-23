#!/usr/bin/env node
/**
 * `violette-automation` CLI.
 *
 * stdout is machine-readable JSON for every data command; stderr carries only
 * sanitized error JSON. The CLI reads the capability token from the local
 * userData automation area itself. There is deliberately no `--token` option:
 * the token never enters argv, logs, or output.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AutomationClient,
  AutomationClientError,
  type AutomationEvent,
} from "./index.ts";
import {
  AUTOMATION_API_VERSION,
  automationError,
  isRecord,
  type AutomationError,
} from "./protocol.ts";
import { redactText, sanitizeError } from "./sanitize.ts";

export const AUTOMATION_CLI_EXIT = {
  OK: 0,
  USAGE: 2,
  UNAVAILABLE: 3,
  AUTH: 4,
  ERROR: 5,
  TIMEOUT: 6,
} as const;

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env?: NodeJS.ProcessEnv;
}

interface ParsedArgs {
  positionals: string[];
  values: Map<string, string[]>;
  flags: Set<string>;
}

class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "content",
  "help",
  "version",
]);

const VALUE_FLAGS = new Set([
  "state-dir",
  "user-data-dir",
  "after",
  "limit",
  "run",
  "type",
  "timeout",
  "event-limit",
  "objective",
  "message",
  "reason",
  "tool-call-id",
  "proposal-hash",
  "decision",
  "resolution",
  "decision-id",
  "note",
  "name",
  "trigger",
]);

function parseArgv(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (!token.startsWith("-") || token === "-") {
      positionals.push(token);
      continue;
    }
    if (token === "-h") {
      flags.add("help");
      continue;
    }
    if (!token.startsWith("--")) {
      throw new CliUsageError(`unknown option: ${token}`);
    }
    const body = token.slice(2);
    const equals = body.indexOf("=");
    const name = equals >= 0 ? body.slice(0, equals) : body;
    const inlineValue = equals >= 0 ? body.slice(equals + 1) : null;
    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== null) throw new CliUsageError(`option --${name} takes no value`);
      flags.add(name);
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      if (name === "token") {
        throw new CliUsageError(
          "the automation token is read from the local userData automation area; --token is not accepted",
        );
      }
      throw new CliUsageError(`unknown option: --${name}`);
    }
    let value: string | undefined;
    if (inlineValue !== null) {
      value = inlineValue;
    } else {
      const next = argv[index + 1];
      if (next === undefined) throw new CliUsageError(`option --${name} requires a value`);
      value = next;
      index += 1;
    }
    if (value === undefined) throw new CliUsageError(`option --${name} requires a value`);
    const list = values.get(name) ?? [];
    list.push(value);
    values.set(name, list);
  }
  return { positionals, values, flags };
}

function singleValue(args: ParsedArgs, name: string): string | undefined {
  const list = args.values.get(name);
  if (list === undefined) return undefined;
  if (list.length > 1) throw new CliUsageError(`option --${name} may only be given once`);
  return list[0];
}

function requiredValue(args: ParsedArgs, name: string): string {
  const value = singleValue(args, name);
  if (value === undefined || value.length === 0) {
    throw new CliUsageError(`option --${name} is required`);
  }
  return value;
}

function integerOption(
  args: ParsedArgs,
  name: string,
  fallback: number | undefined,
  minimum: number,
): number | undefined {
  const raw = singleValue(args, name);
  if (raw === undefined) return fallback;
  if (!/^-?\d+$/.test(raw)) throw new CliUsageError(`option --${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new CliUsageError(`option --${name} must be >= ${minimum}`);
  }
  return value;
}

function stateDirFromArgs(args: ParsedArgs, env: NodeJS.ProcessEnv): string {
  const stateDir = singleValue(args, "state-dir");
  const userDataDir = singleValue(args, "user-data-dir");
  if (stateDir !== undefined && userDataDir !== undefined) {
    throw new CliUsageError("use either --state-dir or --user-data-dir, not both");
  }
  if (stateDir !== undefined) {
    if (stateDir.length === 0) throw new CliUsageError("--state-dir is empty");
    return path.resolve(stateDir);
  }
  if (userDataDir !== undefined) {
    if (userDataDir.length === 0) throw new CliUsageError("--user-data-dir is empty");
    return path.join(path.resolve(userDataDir), "violette");
  }
  const fromEnv = env["VIOLETTE_STATE_DIR"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return path.resolve(fromEnv);
  // Convenience discovery for the packaged app's default Electron userData
  // location. Only a state directory that already holds a capability token is
  // selected; the token itself is read later by the client, never here.
  const candidates: string[] = [];
  if (
    process.platform === "win32" &&
    typeof env["APPDATA"] === "string" &&
    env["APPDATA"].length > 0
  ) {
    candidates.push(
      path.join(env["APPDATA"], "Violette ADE", "violette"),
      path.join(env["APPDATA"], "violette-ade", "violette"),
    );
  }
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, "automation", "capability-token"))) {
      return candidate;
    }
  }
  return path.join(os.homedir(), ".violette", "ade");
}

function usageText(): string {
  return [
    "violette-automation <command> [options]",
    "",
    "Read-only diagnostics:",
    "  status            Get runtime/backend/sidecar status and PIDs",
    "  provider          Get sanitized provider status (no SecretRef/credentials)",
    "  task              Get sanitized task snapshot",
    "  run <runId>       Get sanitized run detail (--event-limit <n>)",
    "  events            List durable events (--after <seq> --limit <n> --run <id> --type <t>)",
    "  errors            Get recent sanitized errors (--limit <n>)",
    "  wait-event        Wait for an event (--type <t> --run <id> --after <seq> --timeout <ms>)",
    "  review <toolId>   Get review metadata; --content authorizes bounded safe content",
    "  processes         Get runtime/backend/sidecar PIDs",
    "",
    "E2E control (only in the designated E2E build/profile):",
    "  start-task        --message <text> [--objective <text>]",
    "  cancel-run        [--reason <text>]",
    "  decide-tool       --tool-call-id <id> --proposal-hash <hash> --decision approve|deny [--reason <text>]",
    "  execute-tool      --tool-call-id <id> --proposal-hash <hash>",
    "  reconcile-tool    --tool-call-id <id> --resolution applied|not_applied --decision-id <id> [--note <text>]",
    "  restart-sidecar   Restart the real sidecar through the product backend",
    "  restart-backend   Restart the Theia backend through the supervisor",
    "  arm-fault         --name <name> [--trigger after-response|next-command]",
    "",
    "Global options:",
    "  --state-dir <dir>      Backend state directory (default: VIOLETTE_STATE_DIR, the packaged app userData automation area, or ~/.violette/ade)",
    "  --user-data-dir <dir>  Electron user data directory (state dir is <dir>/violette)",
    "  --json                 JSON output (data commands always emit JSON)",
    "  --help                 Show this help",
    "  --version              Print the automation API version",
  ].join("\n");
}

function exitCodeForError(error: AutomationError): number {
  switch (error.code) {
    case "AUTH_REQUIRED":
    case "AUTH_FAILED":
      return AUTOMATION_CLI_EXIT.AUTH;
    case "AUTOMATION_DISABLED":
    case "AUTOMATION_UNAVAILABLE":
    case "CONNECTION_FAILED":
      return AUTOMATION_CLI_EXIT.UNAVAILABLE;
    case "TIMEOUT":
    case "ABORTED":
      return AUTOMATION_CLI_EXIT.TIMEOUT;
    default:
      return AUTOMATION_CLI_EXIT.ERROR;
  }
}

function stderrJson(error: AutomationError): string {
  return `${JSON.stringify({ error }, undefined, 2)}\n`;
}

function stdoutJson(value: unknown): string {
  return `${JSON.stringify(value, undefined, 2)}\n`;
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let args: ParsedArgs;
  try {
    args = parseArgv(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(stderrJson(automationError("INVALID_PARAMS", redactText(message, [], 512))));
    return AUTOMATION_CLI_EXIT.USAGE;
  }
  if (args.flags.has("help") || args.positionals[0] === "help") {
    io.stdout(`${usageText()}\n`);
    return AUTOMATION_CLI_EXIT.OK;
  }
  if (args.flags.has("version")) {
    io.stdout(stdoutJson({ apiVersion: AUTOMATION_API_VERSION }));
    return AUTOMATION_CLI_EXIT.OK;
  }
  const command = args.positionals[0];
  if (command === undefined) {
    io.stderr(stderrJson(automationError("INVALID_PARAMS", "a command is required; use --help")));
    return AUTOMATION_CLI_EXIT.USAGE;
  }
  const env = io.env ?? process.env;
  let client: AutomationClient | null = null;
  try {
    // Validate command arguments before connecting so usage errors never
    // depend on a running application or token state.
    const execute = prepareCommand(command, args);
    const stateDir = stateDirFromArgs(args, env);
    client = await AutomationClient.connect({ stateDir });
    const result = await execute(client);
    io.stdout(stdoutJson(result));
    return AUTOMATION_CLI_EXIT.OK;
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(stderrJson(automationError("INVALID_PARAMS", redactText(error.message, [], 512))));
      return AUTOMATION_CLI_EXIT.USAGE;
    }
    if (error instanceof AutomationClientError) {
      const wire = error.toJSON();
      io.stderr(stderrJson(wire));
      return exitCodeForError(wire);
    }
    const wire = sanitizeError(error, []);
    io.stderr(stderrJson(wire));
    return exitCodeForError(wire);
  } finally {
    client?.close();
  }
}

function prepareCommand(
  command: string,
  args: ParsedArgs,
): (client: AutomationClient) => Promise<unknown> {
  const extras = args.positionals.slice(1);
  switch (command) {
    case "status":
      requireNoExtras(extras);
      return async client => client.getStatus();
    case "provider":
      requireNoExtras(extras);
      return async client => client.getProviderStatus();
    case "task":
      requireNoExtras(extras);
      return async client => client.getTask();
    case "processes":
      requireNoExtras(extras);
      return async client => client.getRuntimeProcesses();
    case "run": {
      const runId = extras[0] ?? requiredValue(args, "run");
      requireMaxExtras(extras, 1);
      const eventLimit = integerOption(args, "event-limit", undefined, 1);
      return async client => client.getRun(runId, eventLimit === undefined ? {} : { eventLimit });
    }
    case "events": {
      requireNoExtras(extras);
      const afterSeq = integerOption(args, "after", -1, -1);
      const limit = integerOption(args, "limit", undefined, 1);
      const runId = singleValue(args, "run");
      const types = args.values.get("type");
      return async client =>
        client.listEvents({
          ...(afterSeq === undefined ? {} : { afterSeq }),
          ...(limit === undefined ? {} : { limit }),
          ...(runId === undefined ? {} : { runId }),
          ...(types === undefined || types.length === 0 ? {} : { types }),
        });
    }
    case "errors": {
      requireNoExtras(extras);
      const limit = integerOption(args, "limit", undefined, 1);
      return async client => client.getRecentErrors(limit === undefined ? {} : { limit });
    }
    case "wait-event": {
      requireNoExtras(extras);
      const types = args.values.get("type");
      const runId = singleValue(args, "run");
      const afterSeq = integerOption(args, "after", undefined, -1);
      const timeoutMs = integerOption(args, "timeout", 30_000, 0);
      const predicate = (event: AutomationEvent): boolean => {
        if (types !== undefined && types.length > 0 && !types.includes(event.type)) return false;
        if (runId !== undefined && event.runId !== runId) return false;
        return true;
      };
      return async client =>
        client.waitForEvent({
          predicate,
          ...(afterSeq === undefined ? {} : { afterSeq }),
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          ...(runId === undefined ? {} : { runId }),
          ...(types === undefined || types.length === 0 ? {} : { types }),
        });
    }
    case "review": {
      const toolCallId = extras[0] ?? requiredValue(args, "tool-call-id");
      requireMaxExtras(extras, 1);
      const includeContent = args.flags.has("content");
      return async client => client.getReview(toolCallId, { includeContent });
    }
    case "start-task": {
      requireNoExtras(extras);
      const message = requiredValue(args, "message");
      const objective = singleValue(args, "objective");
      return async client =>
        client.startTask({
          message,
          ...(objective === undefined ? {} : { objective }),
        });
    }
    case "cancel-run": {
      requireNoExtras(extras);
      const reason = singleValue(args, "reason");
      return async client => client.cancelRun({ reason: reason ?? null });
    }
    case "decide-tool": {
      requireNoExtras(extras);
      const toolCallId = requiredValue(args, "tool-call-id");
      const proposalHash = requiredValue(args, "proposal-hash");
      const decision = requiredValue(args, "decision");
      if (decision !== "approve" && decision !== "deny") {
        throw new CliUsageError("--decision must be approve or deny");
      }
      const reason = singleValue(args, "reason");
      return async client =>
        client.decideTool({
          toolCallId,
          proposalHash,
          decision,
          reason: reason ?? null,
        });
    }
    case "execute-tool": {
      requireNoExtras(extras);
      const toolCallId = requiredValue(args, "tool-call-id");
      const proposalHash = requiredValue(args, "proposal-hash");
      return async client => client.executeTool({ toolCallId, proposalHash });
    }
    case "reconcile-tool": {
      requireNoExtras(extras);
      const resolution = requiredValue(args, "resolution");
      if (resolution !== "applied" && resolution !== "not_applied") {
        throw new CliUsageError("--resolution must be applied or not_applied");
      }
      const toolCallId = requiredValue(args, "tool-call-id");
      const decisionId = requiredValue(args, "decision-id");
      const note = singleValue(args, "note");
      return async client =>
        client.reconcileTool({
          toolCallId,
          resolution,
          decisionId,
          note: note ?? null,
        });
    }
    case "restart-sidecar":
      requireNoExtras(extras);
      return async client => client.restartSidecar();
    case "restart-backend":
      requireNoExtras(extras);
      return async client => client.restartBackend();
    case "arm-fault": {
      requireNoExtras(extras);
      const name = requiredValue(args, "name");
      const trigger = singleValue(args, "trigger");
      if (trigger !== undefined && trigger !== "after-response" && trigger !== "next-command") {
        throw new CliUsageError("--trigger must be after-response or next-command");
      }
      return async client =>
        client.armNamedFault({
          name,
          ...(trigger === undefined ? {} : { trigger }),
        });
    }
    default:
      throw new CliUsageError(`unknown command: ${command}`);
  }
}

function requireNoExtras(extras: readonly string[]): void {
  if (extras.length > 0) throw new CliUsageError(`unexpected argument: ${extras[0]}`);
}

function requireMaxExtras(extras: readonly string[], max: number): void {
  if (extras.length > max) throw new CliUsageError(`unexpected argument: ${extras[max]}`);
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
  void runCli(process.argv.slice(2), {
    stdout: text => process.stdout.write(text),
    stderr: text => process.stderr.write(text),
  })
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      process.stderr.write(stderrJson(sanitizeError(error, [])));
      process.exitCode = AUTOMATION_CLI_EXIT.ERROR;
    });
}
