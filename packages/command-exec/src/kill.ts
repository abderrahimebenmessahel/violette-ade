import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { win32 as pathWin32 } from "node:path";
import { COMMAND_KILL_GRACE_MAX_MS } from "@violette/contracts";
import { resolveSystemRootFromEnv } from "./shell.ts";
import type {
  CommandDiagnosticSink,
  WindowsJobObjectHandle,
} from "./types.ts";

/** POSIX SIGTERM -> SIGKILL grace (ADR-0006 §4.3). */
export const COMMAND_POSIX_TERM_GRACE_MS = 1_500;
const POLL_INTERVAL_MS = 20;

export interface KillCommandTreeContext {
  pid: number;
  platform: NodeJS.Platform;
  hostEnv: NodeJS.ProcessEnv;
  /** True once the spawned shell process exit has been observed. */
  isShellExited: () => boolean;
  /** Optional Windows Job Object handle resolution (host adapter). */
  getJobObject?: () => Promise<WindowsJobObjectHandle | null>;
  diagnose?: CommandDiagnosticSink;
  /** Total kill+reap grace; defaults to COMMAND_KILL_GRACE_MAX_MS (5 s). */
  graceMs?: number;
}

export interface KillCommandTreeResult {
  /** True only when the shell exit was observed and the tree kill completed. */
  confirmed: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitUntil(
  deadline: number,
  predicate: () => boolean,
): Promise<boolean> {
  if (predicate()) return true;
  while (performance.now() < deadline) {
    const remaining = deadline - performance.now();
    await delay(Math.max(1, Math.min(POLL_INTERVAL_MS, remaining)));
    if (predicate()) return true;
  }
  return predicate();
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

async function promiseWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  return await new Promise<T | null>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, Math.max(1, timeoutMs));
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

function resolveTaskkillPath(hostEnv: NodeJS.ProcessEnv): string {
  const root = resolveSystemRootFromEnv(hostEnv) ?? resolveSystemRootFromEnv(process.env);
  if (root !== null && pathWin32.isAbsolute(root)) {
    const candidate = pathWin32.join(root, "System32", "taskkill.exe");
    if (!/[\s"\u0000-\u001f\u007f]/.test(candidate)) return candidate;
  }
  return "taskkill";
}

function runUtilityWithTimeout(
  file: string,
  args: string[],
  timeoutMs: number,
): Promise<{ code: number | null }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(file, args, {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill();
      } catch {
        // best effort
      }
      resolve({ code: null });
    }, Math.max(1, timeoutMs));
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code });
    });
  });
}

async function killWindows(
  context: KillCommandTreeContext,
  deadline: number,
  graceMs: number,
): Promise<KillCommandTreeResult> {
  let jobObject: WindowsJobObjectHandle | null = null;
  if (context.getJobObject !== undefined) {
    try {
      const timeout = Math.min(250, Math.max(1, deadline - performance.now()));
      jobObject = await promiseWithTimeout(context.getJobObject(), timeout);
    } catch {
      jobObject = null;
    }
  }

  if (jobObject !== null) {
    context.diagnose?.({ kind: "windows_kill_mechanism", mechanism: "job_object" });
    let closed = false;
    try {
      closed = await jobObject.closeAndKill();
    } catch {
      closed = false;
    }
    if (closed) {
      const exited = await waitUntil(deadline, context.isShellExited);
      if (exited) return { confirmed: true };
      context.diagnose?.({
        kind: "windows_job_object_failed",
        detail: "exit_not_observed_after_close",
      });
    } else {
      context.diagnose?.({
        kind: "windows_job_object_failed",
        detail: "close_or_kill_failed",
      });
    }
  }

  const usedJobObject = jobObject !== null;
  context.diagnose?.({
    kind: "windows_kill_mechanism",
    mechanism: "taskkill_fallback",
    detail: usedJobObject ? "job_object_failed" : "no_job_object_adapter",
  });

  const taskkillPath = resolveTaskkillPath(context.hostEnv);
  const remaining = deadline - performance.now();
  if (remaining > 0) {
    try {
      const result = await runUtilityWithTimeout(
        taskkillPath,
        ["/PID", String(context.pid), "/T", "/F"],
        Math.min(remaining, graceMs),
      );
      if (result.code !== 0) {
        context.diagnose?.({
          kind: "windows_taskkill_failed",
          detail: `exit_${result.code === null ? "null" : String(result.code)}`,
        });
      }
    } catch (error) {
      context.diagnose?.({
        kind: "windows_taskkill_failed",
        detail: errnoCode(error) ?? "spawn_error",
      });
    }
  }
  const exited = await waitUntil(deadline, context.isShellExited);
  if (!exited) {
    context.diagnose?.({ kind: "kill_grace_exceeded", detail: "windows_taskkill" });
  }
  return { confirmed: exited };
}

type GroupSignalResult = "sent" | "gone" | "failed";

function signalPosixGroup(pid: number, signal: NodeJS.Signals): GroupSignalResult {
  try {
    process.kill(-pid, signal);
    return "sent";
  } catch (error) {
    if (errnoCode(error) === "ESRCH") return "gone";
    return "failed";
  }
}

function posixGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    // ESRCH means the whole process group is gone; EPERM still means it exists.
    return errnoCode(error) !== "ESRCH";
  }
}

async function killPosix(
  context: KillCommandTreeContext,
  deadline: number,
  graceMs: number,
): Promise<KillCommandTreeResult> {
  const done = (): boolean =>
    context.isShellExited() && !posixGroupAlive(context.pid);

  const termWait = Math.min(COMMAND_POSIX_TERM_GRACE_MS, graceMs);
  const termDeadline = Math.min(deadline, performance.now() + termWait);
  signalPosixGroup(context.pid, "SIGTERM");
  if (await waitUntil(termDeadline, done)) return { confirmed: true };

  context.diagnose?.({
    kind: "posix_sigkill_escalation",
    detail: "sigterm_grace_elapsed",
  });
  signalPosixGroup(context.pid, "SIGKILL");
  const confirmed = await waitUntil(deadline, done);
  if (!confirmed) {
    context.diagnose?.({ kind: "posix_kill_failed", detail: "sigkill_not_confirmed" });
  }
  return { confirmed };
}

/**
 * Terminate the whole command tree and confirm the shell exit within the
 * bounded kill grace (<= 5 s). The first termination trigger (timeout/cancel)
 * chooses the outcome; this function only performs the kill and confirms it.
 *
 * - Windows: Job Object when the host supplies an adapter, otherwise the
 *   ADR-specified `taskkill /PID <pid> /T /F` fallback (recorded in
 *   diagnostics only).
 * - POSIX: SIGTERM to the process group, up to 1.5 s, then SIGKILL to the
 *   group, reaping until the shell exit is observed and the group is gone.
 */
export async function killCommandTree(
  context: KillCommandTreeContext,
): Promise<KillCommandTreeResult> {
  const graceMs =
    context.graceMs !== undefined
      ? Math.max(1, Math.min(context.graceMs, COMMAND_KILL_GRACE_MAX_MS))
      : COMMAND_KILL_GRACE_MAX_MS;
  const deadline = performance.now() + graceMs;
  if (context.platform === "win32") {
    return killWindows(context, deadline, graceMs);
  }
  return killPosix(context, deadline, graceMs);
}

/**
 * POSIX normal-exit cleanup: kill any remaining process-group members so a
 * finished shell cannot leave background daemons behind. Best effort; ESRCH
 * is ignored.
 */
export function cleanupPosixGroupAfterExit(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // group already gone or not signalable
  }
}
