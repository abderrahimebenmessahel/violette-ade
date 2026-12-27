import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import {
  COMMAND_KILL_GRACE_MAX_MS,
  violetteError,
  type CommandResultSummary,
  type NormalizedCommandToolArguments,
} from "@violette/contracts";
import { CommandStreamCapture, persistStreamSummary } from "./capture.ts";
import {
  preflightCommandExecution,
  revalidateCommandWorkingDirectory,
} from "./cwd.ts";
import { buildChildEnvironment } from "./env.ts";
import {
  cleanupPosixGroupAfterExit,
  killCommandTree,
} from "./kill.ts";
import { CommandProgressEmitter } from "./progress.ts";
import {
  buildPosixShArgv,
  buildWindowsCmdArgv,
  CommandShellError,
  isShellAvailable,
  resolveSystemRootFromEnv,
  shellNameForPlatform,
  type CommandShellName,
} from "./shell.ts";
import type {
  CommandDiagnosticSink,
  CommandExecutionOutcome,
  CommandExecutionRequest,
  CommandExecutorOptions,
  CommandExecutorPort,
  WindowsJobObjectFactory,
  WindowsJobObjectHandle,
} from "./types.ts";

function nowMs(): number {
  return performance.now();
}

function elapsedMs(startedAt: number): number {
  return Math.max(0, Math.round(nowMs() - startedAt));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

type ExitCause = "exited" | "timed_out" | "cancelled";

type RawRunResult =
  | {
      kind: "spawn_failed";
      durationMs: number;
      stdout: CommandStreamCapture;
      stderr: CommandStreamCapture;
    }
  | {
      kind: "cancelled_before_spawn";
      stdout: CommandStreamCapture;
      stderr: CommandStreamCapture;
    }
  | {
      kind: "exit";
      cause: ExitCause;
      exitCode: number | null;
      signal: string | null;
      durationMs: number;
      stdout: CommandStreamCapture;
      stderr: CommandStreamCapture;
    }
  | { kind: "kill_failed" };

interface OutcomeContext {
  request: CommandExecutionRequest;
  arguments: NormalizedCommandToolArguments;
  shell: CommandShellName;
  targetPath: string;
  diagnostics: CommandDiagnosticSink | undefined;
}

function buildOutcome(
  context: OutcomeContext,
  fields: Pick<
    CommandExecutionOutcome,
    | "status"
    | "command"
    | "error"
    | "sideEffectPossible"
    | "stage"
    | "outcomeUnknownReason"
  >,
): CommandExecutionOutcome {
  return {
    scope: context.request.scope,
    targetPath: context.targetPath,
    ...fields,
  };
}

async function finalizeOutcome(
  context: OutcomeContext,
  raw: RawRunResult,
): Promise<CommandExecutionOutcome> {
  if (raw.kind === "kill_failed") {
    return buildOutcome(context, {
      status: "outcome_unknown",
      command: null,
      error: null,
      sideEffectPossible: true,
      stage: null,
      outcomeUnknownReason: "kill_failed",
    });
  }

  const [stdoutFinished, stderrFinished] = await Promise.all([
    persistStreamSummary(raw.stdout, context.request.blobs),
    persistStreamSummary(raw.stderr, context.request.blobs),
  ]);
  const persistenceFailed =
    stdoutFinished.persistenceFailed || stderrFinished.persistenceFailed;
  if (persistenceFailed) {
    context.diagnostics?.({
      kind: "output_blob_persistence_failed",
      detail: "stream_prefix_put_failed",
    });
  }

  const termination: CommandResultSummary["termination"] =
    raw.kind === "spawn_failed"
      ? "spawn_failed"
      : raw.kind === "cancelled_before_spawn"
        ? "cancelled"
        : raw.cause;

  const durationMs =
    raw.kind === "cancelled_before_spawn" ? 0 : raw.durationMs;

  // exitCode is an integer only when termination === "exited".
  const exitCode =
    raw.kind === "exit" && raw.cause === "exited" ? raw.exitCode : null;
  const signal = raw.kind === "exit" ? raw.signal : null;

  const summary: CommandResultSummary = {
    cwd: context.arguments.cwd,
    timeoutMs: context.arguments.timeoutMs,
    shell: context.shell,
    exitCode,
    signal,
    durationMs,
    timeout: termination === "timed_out",
    termination,
    stdout: stdoutFinished.summary,
    stderr: stderrFinished.summary,
  };

  if (raw.kind === "spawn_failed") {
    return buildOutcome(context, {
      status: "failed",
      command: summary,
      error: violetteError(
        "COMMAND_SPAWN_FAILED",
        "command shell could not be started",
      ),
      sideEffectPossible: false,
      stage: "pre_start",
      outcomeUnknownReason: null,
    });
  }

  if (raw.kind === "cancelled_before_spawn") {
    return buildOutcome(context, {
      status: "failed",
      command: summary,
      error: violetteError("COMMAND_CANCELLED", "command was cancelled before start"),
      sideEffectPossible: false,
      stage: "pre_start",
      outcomeUnknownReason: null,
    });
  }

  if (persistenceFailed) {
    // Never report success (or any terminal claim) without stored output.
    return buildOutcome(context, {
      status: "failed",
      command: summary,
      error: violetteError(
        "INTERNAL_ERROR",
        "command output could not be persisted",
      ),
      sideEffectPossible: true,
      stage: "post_start",
      outcomeUnknownReason: null,
    });
  }

  if (raw.cause === "exited") {
    return buildOutcome(context, {
      status: "finished",
      command: summary,
      error: null,
      sideEffectPossible: true,
      stage: null,
      outcomeUnknownReason: null,
    });
  }

  if (raw.cause === "timed_out") {
    return buildOutcome(context, {
      status: "failed",
      command: summary,
      error: violetteError(
        "COMMAND_TIMEOUT",
        `command timed out after ${context.arguments.timeoutMs}ms`,
      ),
      sideEffectPossible: true,
      stage: "post_start",
      outcomeUnknownReason: null,
    });
  }

  return buildOutcome(context, {
    status: "failed",
    command: summary,
    error: violetteError("COMMAND_CANCELLED", "command was cancelled"),
    sideEffectPossible: true,
    stage: "post_start",
    outcomeUnknownReason: null,
  });
}

interface RunSpawnedParams {
  child: ChildProcess;
  request: CommandExecutionRequest;
  platform: NodeJS.Platform;
  hostEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  spawnStartedAt: number;
  diagnostics: CommandDiagnosticSink | undefined;
  windowsJobObjectFactory: WindowsJobObjectFactory | undefined;
}

function runSpawnedChild(params: RunSpawnedParams): Promise<RawRunResult> {
  const {
    child,
    request,
    platform,
    hostEnv,
    timeoutMs,
    spawnStartedAt,
    diagnostics,
    windowsJobObjectFactory,
  } = params;

  const stdoutCapture = new CommandStreamCapture();
  const stderrCapture = new CommandStreamCapture();
  const progress = new CommandProgressEmitter({
    onProgress: request.onProgress,
  });

  const stdout = child.stdout;
  const stderr = child.stderr;

  return new Promise<RawRunResult>((resolve, reject) => {
    let settled = false;
    let exitObserved = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    let cause: ExitCause | null = null;
    let durationAtExit: number | null = null;
    let killPending = false;
    let exitSettling = false;
    let timer: NodeJS.Timeout | null = null;

    let stdoutClosed = false;
    let stderrClosed = false;
    let closeResolve: (() => void) | null = null;
    const closePromise = new Promise<void>((resolveClose) => {
      closeResolve = resolveClose;
    });

    let jobObjectPromise: Promise<WindowsJobObjectHandle | null> =
      Promise.resolve(null);
    if (
      platform === "win32" &&
      windowsJobObjectFactory !== undefined &&
      typeof child.pid === "number"
    ) {
      const pid = child.pid;
      jobObjectPromise = Promise.resolve()
        .then(() => windowsJobObjectFactory(pid))
        .catch(() => null);
    }

    const elapsed = (): number => elapsedMs(spawnStartedAt);

    function markClosed(which: "stdout" | "stderr" | "both"): void {
      if (which === "stdout" || which === "both") stdoutClosed = true;
      if (which === "stderr" || which === "both") stderrClosed = true;
      if (stdoutClosed && stderrClosed) {
        closeResolve?.();
        closeResolve = null;
      }
    }

    function disposePipes(): void {
      try {
        stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        stderr?.destroy();
      } catch {
        // ignore
      }
    }

    function clearTimersAndSignal(): void {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      request.signal.removeEventListener("abort", onAbort);
    }

    function settleSpawnFailed(): void {
      if (settled) return;
      settled = true;
      clearTimersAndSignal();
      progress.dispose();
      disposePipes();
      resolve({
        kind: "spawn_failed",
        durationMs: elapsed(),
        stdout: stdoutCapture,
        stderr: stderrCapture,
      });
    }

    function settleKillFailed(): void {
      if (settled) return;
      settled = true;
      clearTimersAndSignal();
      progress.dispose();
      disposePipes();
      try {
        child.unref();
      } catch {
        // ignore
      }
      resolve({ kind: "kill_failed" });
    }

    function settleReject(error: unknown): void {
      if (settled) return;
      settled = true;
      clearTimersAndSignal();
      progress.dispose();
      disposePipes();
      try {
        child.unref();
      } catch {
        // ignore
      }
      reject(error);
    }

    function cleanupWindowsJobAfterExit(): void {
      if (platform !== "win32" || windowsJobObjectFactory === undefined) return;
      void jobObjectPromise
        .then((handle) => {
          if (handle === null) return false;
          return handle.closeAndKill().catch(() => false);
        })
        .catch(() => false);
    }

    async function drainStreams(): Promise<void> {
      if (!(stdoutClosed && stderrClosed)) {
        await Promise.race([closePromise, delay(600)]);
      }
      if (!(stdoutClosed && stderrClosed)) {
        disposePipes();
        await delay(10);
      }
      // Flush incremental UTF-8 decoders / remaining progress buffer.
      progress.end("stdout");
      progress.end("stderr");
    }

    async function settleExit(): Promise<void> {
      if (settled || exitSettling) return;
      exitSettling = true;
      await drainStreams();
      if (settled) return;
      try {
        if (request.hooks?.afterExitBeforeTerminal !== undefined) {
          await request.hooks.afterExitBeforeTerminal();
        }
      } catch (error) {
        settleReject(error);
        return;
      }
      if (settled) return;
      settled = true;
      clearTimersAndSignal();
      progress.dispose();
      resolve({
        kind: "exit",
        cause: cause ?? "exited",
        exitCode,
        signal: exitSignal,
        durationMs: durationAtExit ?? elapsed(),
        stdout: stdoutCapture,
        stderr: stderrCapture,
      });
    }

    function maybeFinalize(): void {
      if (settled || exitSettling || !exitObserved || killPending) return;
      void settleExit();
    }

    function triggerKill(trigger: "timed_out" | "cancelled"): void {
      if (settled || exitObserved || cause !== null || killPending) return;
      cause = trigger;
      killPending = true;
      void (async () => {
        try {
          if (request.hooks?.beforeKill !== undefined) {
            await request.hooks.beforeKill();
          }
        } catch (error) {
          settleReject(error);
          return;
        }
        if (settled) return;
        if (exitObserved) {
          // The process exited before any kill signal was sent; the natural
          // exit is the actual terminator.
          cause = "exited";
          killPending = false;
          maybeFinalize();
          return;
        }
        if (request.hooks?.failKill === true) {
          killPending = false;
          settleKillFailed();
          return;
        }
        const pid = child.pid;
        if (typeof pid !== "number") {
          killPending = false;
          settleSpawnFailed();
          return;
        }
        let confirmed = false;
        try {
          // The kill grace is bounded by an absolute deadline: for a timeout,
          // no more than timeoutMs + kill-grace-max from spawn.
          const graceMs =
            trigger === "timed_out"
              ? Math.max(
                  1,
                  timeoutMs +
                    COMMAND_KILL_GRACE_MAX_MS -
                    (nowMs() - spawnStartedAt),
                )
              : COMMAND_KILL_GRACE_MAX_MS;
          const result = await killCommandTree({
            pid,
            platform,
            hostEnv,
            isShellExited: () => exitObserved,
            getJobObject:
              platform === "win32" && windowsJobObjectFactory !== undefined
                ? () => jobObjectPromise
                : undefined,
            diagnose: diagnostics,
            graceMs,
          });
          confirmed = result.confirmed;
        } catch {
          confirmed = false;
        }
        killPending = false;
        if (settled) return;
        if (!confirmed || !exitObserved) {
          settleKillFailed();
          return;
        }
        maybeFinalize();
      })();
    }

    const onAbort = (): void => {
      triggerKill("cancelled");
    };

    if (stdout !== null && stdout !== undefined) {
      stdout.on("data", (chunk: Buffer | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stdoutCapture.append(bytes);
        progress.push("stdout", bytes);
      });
      stdout.once("end", () => progress.end("stdout"));
      stdout.once("close", () => markClosed("stdout"));
      stdout.once("error", () => markClosed("stdout"));
    }
    if (stderr !== null && stderr !== undefined) {
      stderr.on("data", (chunk: Buffer | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        stderrCapture.append(bytes);
        progress.push("stderr", bytes);
      });
      stderr.once("end", () => progress.end("stderr"));
      stderr.once("close", () => markClosed("stderr"));
      stderr.once("error", () => markClosed("stderr"));
    }

    child.once("error", () => {
      if (settled || exitObserved) return;
      if (typeof child.pid !== "number") {
        settleSpawnFailed();
      }
    });

    child.once("exit", (code, signal) => {
      if (settled || exitObserved) return;
      exitObserved = true;
      exitCode = code;
      exitSignal = signal;
      durationAtExit = elapsed();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      request.signal.removeEventListener("abort", onAbort);
      if (cause === null) cause = "exited";
      if (cause === "exited") {
        if (platform !== "win32" && typeof child.pid === "number") {
          cleanupPosixGroupAfterExit(child.pid);
        }
        cleanupWindowsJobAfterExit();
      }
      maybeFinalize();
    });

    child.once("close", () => {
      markClosed("both");
    });

    request.signal.addEventListener("abort", onAbort, { once: true });

    const remainingTimeout = Math.max(
      0,
      timeoutMs - (nowMs() - spawnStartedAt),
    );
    timer = setTimeout(() => {
      triggerKill("timed_out");
    }, remainingTimeout);

    if (request.signal.aborted) {
      triggerKill("cancelled");
    }
  });
}

async function spawnFailure(
  context: OutcomeContext,
  durationMs: number,
): Promise<CommandExecutionOutcome> {
  return await finalizeOutcome(context, {
    kind: "spawn_failed",
    durationMs,
    stdout: new CommandStreamCapture(),
    stderr: new CommandStreamCapture(),
  });
}

async function cancelledBeforeSpawn(
  context: OutcomeContext,
): Promise<CommandExecutionOutcome> {
  return await finalizeOutcome(context, {
    kind: "cancelled_before_spawn",
    stdout: new CommandStreamCapture(),
    stderr: new CommandStreamCapture(),
  });
}

async function executeCommand(
  request: CommandExecutionRequest,
  options: CommandExecutorOptions,
): Promise<CommandExecutionOutcome> {
  const platform = options.platform ?? process.platform;
  const hostEnv = options.hostEnv ?? process.env;
  const diagnostics = options.diagnostics;

  const rawCwd =
    typeof request.arguments === "object" && request.arguments !== null
      ? (request.arguments as { cwd?: unknown }).cwd
      : undefined;
  const provisionalTargetPath =
    typeof rawCwd === "string" && rawCwd.length > 0 ? rawCwd : ".";

  const preflight = await preflightCommandExecution({
    worktreeRoot: request.worktreeRoot,
    arguments: request.arguments,
    platform,
  });
  if (!preflight.ok) {
    const shell = shellNameForPlatform(platform);
    const fallbackArgs: NormalizedCommandToolArguments = {
      command: "",
      cwd: provisionalTargetPath,
      timeoutMs: 0,
    };
    return buildOutcome(
      {
        request,
        arguments: fallbackArgs,
        shell,
        targetPath: provisionalTargetPath,
        diagnostics,
      },
      {
        status: "failed",
        command: null,
        error: preflight.error,
        sideEffectPossible: false,
        stage: "preflight",
        outcomeUnknownReason: null,
      },
    );
  }

  const normalizedArgs = preflight.arguments;
  const shell = shellNameForPlatform(platform);
  const context: OutcomeContext = {
    request,
    arguments: normalizedArgs,
    shell,
    targetPath: preflight.targetPath,
    diagnostics,
  };

  if (request.signal.aborted) {
    return await cancelledBeforeSpawn(context);
  }

  if (request.hooks?.afterStarted !== undefined) {
    // Test-only boundary hook: a thrown error simulates a sidecar crash after
    // tool.started and propagates out of execute().
    await request.hooks.afterStarted();
  }

  if (request.signal.aborted) {
    return await cancelledBeforeSpawn(context);
  }

  const revalidated = await revalidateCommandWorkingDirectory({
    worktreeRoot: request.worktreeRoot,
    cwd: normalizedArgs.cwd,
    expectedRootReal: preflight.worktreeRootReal,
    expectedResolvedCwd: preflight.resolvedCwd,
    expectedRootIdentity: preflight.worktreeRootIdentity,
    expectedCwdIdentity: preflight.cwdIdentity,
    platform,
  });
  if (!revalidated.ok) {
    return buildOutcome(context, {
      status: "failed",
      command: null,
      error: revalidated.error,
      sideEffectPossible: false,
      stage: "pre_start",
      outcomeUnknownReason: null,
    });
  }

  if (request.signal.aborted) {
    return await cancelledBeforeSpawn(context);
  }

  let shellFile: string;
  let shellArgs: string[];
  try {
    if (platform === "win32") {
      const systemRoot = resolveSystemRootFromEnv(hostEnv);
      if (systemRoot === null) {
        throw new CommandShellError("SystemRoot is unavailable");
      }
      const argv = buildWindowsCmdArgv(normalizedArgs.command, systemRoot);
      shellFile = argv[0];
      shellArgs = argv[1];
    } else {
      const argv = buildPosixShArgv(normalizedArgs.command);
      shellFile = argv[0];
      shellArgs = argv[1];
    }
    if (!(await isShellAvailable(shellFile, platform))) {
      throw new CommandShellError("fixed shell is not available");
    }
  } catch {
    return await spawnFailure(context, 0);
  }

  if (request.signal.aborted) {
    return await cancelledBeforeSpawn(context);
  }

  const childEnv = buildChildEnvironment(platform, hostEnv);
  const spawnStartedAt = nowMs();
  let child: ChildProcess;
  try {
    child = spawn(shellFile, shellArgs, {
      cwd: preflight.resolvedCwd,
      env: childEnv,
      shell: false,
      windowsHide: true,
      ...(platform === "win32"
        ? { windowsVerbatimArguments: true }
        : { detached: true }),
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    return await spawnFailure(context, elapsedMs(spawnStartedAt));
  }

  const raw = await runSpawnedChild({
    child,
    request,
    platform,
    hostEnv,
    timeoutMs: normalizedArgs.timeoutMs,
    spawnStartedAt,
    diagnostics,
    windowsJobObjectFactory: options.windowsJobObjectFactory,
  });

  return await finalizeOutcome(context, raw);
}

/**
 * Default factory for the command executor port. The executor is stateless
 * and safe for concurrent commands; production leaves `hostEnv` as
 * `process.env`, installs no diagnostics, and supplies no Job Object adapter
 * (the Windows taskkill fallback is used).
 */
export function createCommandExecutor(
  options: CommandExecutorOptions = {},
): CommandExecutorPort {
  return {
    execute(request: CommandExecutionRequest): Promise<CommandExecutionOutcome> {
      return executeCommand(request, options);
    },
  };
}
