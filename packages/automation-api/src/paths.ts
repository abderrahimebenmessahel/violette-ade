/**
 * Local-only automation endpoint and capability-token paths.
 *
 * Windows uses a named pipe whose name is derived from the application's
 * userData state directory. No TCP listener or default network port is ever
 * opened. The capability token lives in `<stateDir>/automation/capability-token`
 * with owner-only permissions and is never written to argv, logs or endpoint
 * metadata.
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  AUTOMATION_API_VERSION,
  AUTOMATION_DIRECTORY,
  AUTOMATION_ENDPOINT_FILENAME,
  AUTOMATION_TOKEN_BYTES,
  AUTOMATION_TOKEN_FILENAME,
  AUTOMATION_TOKEN_PATTERN,
  AUTOMATION_TRANSPORT_KIND,
  type AutomationEndpointRecord,
} from "./protocol.ts";

export class AutomationPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AutomationPathError";
  }
}

export interface AutomationPaths {
  stateDir: string;
  automationDir: string;
  tokenFile: string;
  endpointFile: string;
  endpoint: string;
  /** Stable local IPC identity derived from the userData state directory. */
  identity: string;
}

export function defaultAutomationStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env["VIOLETTE_STATE_DIR"];
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return path.join(os.homedir(), ".violette", "ade");
}

export function resolveAutomationPaths(stateDirInput?: string): AutomationPaths {
  const raw = stateDirInput ?? defaultAutomationStateDir();
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new AutomationPathError("automation state directory is empty");
  }
  if (!path.isAbsolute(raw)) {
    throw new AutomationPathError(`automation state directory must be absolute: ${raw}`);
  }
  const stateDir = path.resolve(raw);
  const identity = automationIdentity(stateDir);
  const endpoint = automationEndpointForIdentity(identity);
  const automationDir = path.join(stateDir, AUTOMATION_DIRECTORY);
  return {
    stateDir,
    automationDir,
    tokenFile: path.join(automationDir, AUTOMATION_TOKEN_FILENAME),
    endpointFile: path.join(automationDir, AUTOMATION_ENDPOINT_FILENAME),
    endpoint,
    identity,
  };
}

function normalizeStateDir(stateDir: string): string {
  const resolved = path.resolve(stateDir);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function automationIdentity(stateDir: string): string {
  const normalized = normalizeStateDir(stateDir);
  return createHash("sha256")
    .update(`${AUTOMATION_TRANSPORT_KIND}\u0000${normalized}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function automationEndpointForIdentity(identity: string): string {
  const name = `violette-automation-${identity}`;
  if (process.platform === "win32") return `\\\\.\\pipe\\${name}`;
  return path.join(os.tmpdir(), `${name}.sock`);
}

/** Significant path prefix helper for tests; never a network address. */
export function isLocalAutomationEndpoint(endpoint: string): boolean {
  if (process.platform === "win32") return endpoint.startsWith("\\\\.\\pipe\\");
  return endpoint.startsWith("/") || endpoint.startsWith(os.tmpdir());
}

export type TokenFileRead =
  | { status: "ok"; token: string }
  | { status: "missing" }
  | { status: "invalid" };

export function readCapabilityTokenFile(tokenFile: string): TokenFileRead {
  let content: string;
  try {
    content = fs.readFileSync(tokenFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { status: "missing" };
    return { status: "invalid" };
  }
  const token = content.trim();
  if (!AUTOMATION_TOKEN_PATTERN.test(token)) return { status: "invalid" };
  return { status: "ok", token };
}

/**
 * Server-side token load/create. A missing or malformed token file yields a
 * fresh high-entropy token; the file is owner-only. Nothing about the token is
 * ever logged or returned to a client.
 */
export function ensureCapabilityToken(paths: AutomationPaths): string {
  fs.mkdirSync(paths.automationDir, { recursive: true, mode: 0o700 });
  const existing = readCapabilityTokenFile(paths.tokenFile);
  if (existing.status === "ok") {
    restrictFileMode(paths.tokenFile);
    return existing.token;
  }
  const token = randomBytes(AUTOMATION_TOKEN_BYTES).toString("base64url");
  if (!AUTOMATION_TOKEN_PATTERN.test(token)) {
    throw new Error("capability token generation produced an unexpected length");
  }
  const temp = `${paths.tokenFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, token, { encoding: "utf8", mode: 0o600 });
  restrictFileMode(temp);
  fs.renameSync(temp, paths.tokenFile);
  restrictFileMode(paths.tokenFile);
  return token;
}

export function writeEndpointRecord(
  paths: AutomationPaths,
  record: Omit<AutomationEndpointRecord, "apiVersion" | "transport" | "endpoint" | "stateDir">,
): void {
  fs.mkdirSync(paths.automationDir, { recursive: true, mode: 0o700 });
  const full: AutomationEndpointRecord = {
    apiVersion: AUTOMATION_API_VERSION,
    transport: AUTOMATION_TRANSPORT_KIND,
    endpoint: paths.endpoint,
    stateDir: paths.stateDir,
    ...record,
  };
  const temp = `${paths.endpointFile}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(full, undefined, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(temp, paths.endpointFile);
}

export function removeEndpointRecord(paths: AutomationPaths, pid: number): void {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.endpointFile, "utf8")) as {
      pid?: unknown;
    };
    if (typeof raw.pid === "number" && raw.pid !== pid) return;
  } catch {
    // Absent/corrupt endpoint metadata is removed only when we own the path.
  }
  try {
    fs.rmSync(paths.endpointFile, { force: true });
  } catch {
    // A stale endpoint hint is not an error.
  }
}

export function readEndpointRecord(paths: AutomationPaths): AutomationEndpointRecord | null {
  try {
    const raw = JSON.parse(fs.readFileSync(paths.endpointFile, "utf8")) as Partial<
      AutomationEndpointRecord
    >;
    if (
      raw.apiVersion !== AUTOMATION_API_VERSION ||
      raw.transport !== AUTOMATION_TRANSPORT_KIND ||
      typeof raw.endpoint !== "string" ||
      typeof raw.pid !== "number" ||
      (raw.profile !== "read-only" && raw.profile !== "e2e")
    ) {
      return null;
    }
    return raw as AutomationEndpointRecord;
  } catch {
    return null;
  }
}

function restrictFileMode(file: string): void {
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Windows does not implement POSIX mode bits; the userData ACL applies.
  }
}
