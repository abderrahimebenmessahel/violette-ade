/**
 * Adapter CLI arguments and state-directory discovery.
 *
 * This mirrors `violette-automation` CLI discovery: `--state-dir`,
 * `--user-data-dir`, `VIOLETTE_STATE_DIR`, the packaged app's default Electron
 * userData automation area, then `~/.violette/ade`. The capability token is
 * read from the state directory's automation area by the canonical client.
 * There is deliberately no `--token` option and no token environment variable.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  type AutomationProfile,
} from "@violette/automation-api";

/** Matches the Automation API state layout (`<stateDir>/automation/capability-token`). */
const AUTOMATION_DIRECTORY = "automation";
const AUTOMATION_TOKEN_FILENAME = "capability-token";

export type AdapterProfile = AutomationProfile;

export class AdapterUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdapterUsageError";
  }
}

export type AdapterCliResult =
  | { action: "help" }
  | { action: "version" }
  | { action: "serve"; profile: AdapterProfile; stateDir: string };

const PROFILES: readonly AdapterProfile[] = ["read-only", "e2e"];

export const ADAPTER_HELP = [
  "violette-mcp — Violette ADE Automation API MCP stdio adapter",
  "",
  "Usage:",
  "  violette-mcp [--profile read-only|e2e] [--state-dir <dir> | --user-data-dir <dir>]",
  "",
  "Profiles:",
  "  read-only  (default) expose read-only diagnostics tools only",
  "  e2e        additionally expose gated control tools; requires both this flag",
  "             and a connected app running the E2E automation profile",
  "",
  "State directory discovery (same as violette-automation):",
  "  --state-dir <dir>      Backend state directory",
  "  --user-data-dir <dir>  Electron user data directory (state dir is <dir>/violette)",
  "  VIOLETTE_STATE_DIR      Environment fallback",
  "  Otherwise the packaged app userData automation area with a capability token",
  "  is selected, then ~/.violette/ade.",
  "",
  "Security:",
  "  The capability token is read from <stateDir>/automation/capability-token.",
  "  --token is not accepted. No TCP endpoint or network listener is used.",
  "  stdout carries MCP protocol frames only; errors go to stderr.",
  "",
  "Options:",
  "  --help, -h             Show this help",
  "  --version              Print adapter and Automation API versions as JSON",
].join("\n");

export const ADAPTER_VERSION = {
  name: "violette-mcp",
  version: "0.2.0",
  automationApiVersion: "1.1",
} as const;

interface RawArgs {
  profile: string | undefined;
  stateDir: string | undefined;
  userDataDir: string | undefined;
  help: boolean;
  version: boolean;
}

function assignOnce(
  current: string | undefined,
  value: string,
  flag: string,
): string {
  if (current !== undefined) {
    throw new AdapterUsageError(`option ${flag} may only be given once`);
  }
  return value;
}

function parseRawArgs(argv: readonly string[]): RawArgs {
  const raw: RawArgs = {
    profile: undefined,
    stateDir: undefined,
    userDataDir: undefined,
    help: false,
    version: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === undefined) continue;
    if (token === "-h" || token === "--help") {
      raw.help = true;
      continue;
    }
    if (token === "--version") {
      raw.version = true;
      continue;
    }
    if (!token.startsWith("-") || token === "-") {
      throw new AdapterUsageError("unexpected positional argument");
    }
    if (!token.startsWith("--")) {
      throw new AdapterUsageError(`unknown option: ${token}`);
    }
    const body = token.slice(2);
    const equals = body.indexOf("=");
    const name = equals >= 0 ? body.slice(0, equals) : body;
    const inlineValue = equals >= 0 ? body.slice(equals + 1) : null;
    if (name === "token") {
      throw new AdapterUsageError(
        "the automation token is read from the local state directory automation area; --token is not accepted",
      );
    }
    if (name !== "profile" && name !== "state-dir" && name !== "user-data-dir") {
      throw new AdapterUsageError(`unknown option: --${name}`);
    }
    let value: string | undefined;
    if (inlineValue !== null) {
      value = inlineValue;
    } else {
      const next = argv[index + 1];
      if (next === undefined) throw new AdapterUsageError(`option --${name} requires a value`);
      value = next;
      index += 1;
    }
    if (value === undefined || value.length === 0) {
      throw new AdapterUsageError(`option --${name} requires a value`);
    }
    if (name === "profile") {
      raw.profile = assignOnce(raw.profile, value, "--profile");
    } else if (name === "state-dir") {
      raw.stateDir = assignOnce(raw.stateDir, value, "--state-dir");
    } else {
      raw.userDataDir = assignOnce(raw.userDataDir, value, "--user-data-dir");
    }
  }
  return raw;
}

export function resolveStateDir(
  raw: { stateDir?: string | undefined; userDataDir?: string | undefined },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (raw.stateDir !== undefined && raw.userDataDir !== undefined) {
    throw new AdapterUsageError("use either --state-dir or --user-data-dir, not both");
  }
  if (raw.stateDir !== undefined) {
    return path.resolve(raw.stateDir);
  }
  if (raw.userDataDir !== undefined) {
    return path.join(path.resolve(raw.userDataDir), "violette");
  }
  const fromEnv = env["VIOLETTE_STATE_DIR"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) {
    return path.resolve(fromEnv);
  }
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
    if (
      fs.existsSync(
        path.join(candidate, AUTOMATION_DIRECTORY, AUTOMATION_TOKEN_FILENAME),
      )
    ) {
      return candidate;
    }
  }
  return path.join(os.homedir(), ".violette", "ade");
}

export function parseAdapterArgv(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): AdapterCliResult {
  const raw = parseRawArgs(argv);
  if (raw.help) return { action: "help" };
  if (raw.version) return { action: "version" };
  let profile: AdapterProfile = "read-only";
  if (raw.profile !== undefined) {
    if (!PROFILES.includes(raw.profile as AdapterProfile)) {
      throw new AdapterUsageError("--profile must be read-only or e2e");
    }
    profile = raw.profile as AdapterProfile;
  }
  const stateDir = resolveStateDir(
    {
      stateDir: raw.stateDir,
      userDataDir: raw.userDataDir,
    },
    env,
  );
  return { action: "serve", profile, stateDir };
}
