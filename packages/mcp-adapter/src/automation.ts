/**
 * Automation API connection helpers for the MCP adapter.
 *
 * Every tool call opens a canonical `AutomationClient` connection over the
 * local state-directory-derived named pipe (Unix socket fallback on non-
 * Windows), authenticates with the capability token file, performs one
 * operation, and closes. The adapter never reads the token itself, never opens
 * a TCP connection, and never constructs unsanitized results or errors.
 */
import {
  AutomationClient,
  AutomationClientError,
  automationError,
  type AutomationError,
} from "@violette/automation-api";

export interface AutomationConnectionOptions {
  stateDir: string;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface ConnectionTimeoutOverrides {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export function abortedAutomationError(): AutomationError {
  return automationError("ABORTED", "automation request was aborted", false);
}

function abortedClientError(): AutomationClientError {
  return new AutomationClientError(abortedAutomationError());
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw abortedClientError();
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  onAbort?: () => void,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => undefined);
    try {
      onAbort?.();
    } catch {
      // Best effort cleanup when the request was already cancelled.
    }
    return Promise.reject(abortedClientError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbortListener = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbortListener);
      promise.catch(() => undefined);
      try {
        onAbort?.();
      } catch {
        // Best effort cleanup; the abort error still wins.
      }
      reject(abortedClientError());
    };
    signal.addEventListener("abort", onAbortListener, { once: true });
    promise.then(
      value => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbortListener);
        resolve(value);
      },
      error => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbortListener);
        reject(error);
      },
    );
  });
}

export async function connectWithAbort(
  options: AutomationConnectionOptions,
  signal: AbortSignal,
  overrides: ConnectionTimeoutOverrides = {},
): Promise<AutomationClient> {
  throwIfAborted(signal);
  const connectTimeoutMs = overrides.connectTimeoutMs ?? options.connectTimeoutMs;
  const requestTimeoutMs = overrides.requestTimeoutMs ?? options.requestTimeoutMs;
  const connecting = AutomationClient.connect({
    stateDir: options.stateDir,
    ...(connectTimeoutMs === undefined ? {} : { connectTimeoutMs }),
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  });
  try {
    return await raceWithAbort(connecting, signal);
  } catch (error) {
    if (error instanceof AutomationClientError && error.code === "ABORTED") {
      // The connect may still resolve after cancellation; close that socket so
      // an aborted tools/call never leaks a live connection.
      connecting.then(
        client => client.close(),
        () => undefined,
      );
    }
    throw error;
  }
}

export async function withAutomationClient<T>(
  options: AutomationConnectionOptions,
  signal: AbortSignal,
  run: (client: AutomationClient) => Promise<T>,
  overrides: ConnectionTimeoutOverrides = {},
): Promise<T> {
  const client = await connectWithAbort(options, signal, overrides);
  try {
    return await raceWithAbort(
      Promise.resolve().then(() => run(client)),
      signal,
      () => client.close(),
    );
  } finally {
    client.close();
  }
}

/**
 * Convert an error to the stable Automation API error shape. A server refusal
 * delivered through the client is returned unchanged (code, message, and
 * retryable exactly as the Automation API provided them). Unexpected local
 * failures never leak arbitrary messages, arguments, or secrets.
 */
export function toAutomationError(error: unknown): AutomationError {
  if (error instanceof AutomationClientError) {
    return error.toJSON();
  }
  if (error instanceof Error && error.name === "AutomationPathError") {
    return automationError("AUTOMATION_UNAVAILABLE", "automation state directory is invalid", false);
  }
  return automationError("INTERNAL_ERROR", "automation request failed", false);
}
