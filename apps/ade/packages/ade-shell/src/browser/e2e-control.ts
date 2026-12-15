/**
 * Packaged E2E control surface (`window.__novaadeE2E`).
 *
 * Installed only when BOTH are true:
 *   - the package was built with `E2E_BUILD === true` (`scripts/build-e2e.mjs`);
 *   - the backend reports `enabled` (E2E build + `NOVAADE_E2E=1`).
 *
 * A normal build compiles `E2E_BUILD` to `false`, so `installE2EControl` is a
 * no-op there and the window keeps no surface. The surface never appends an
 * event and never allocates a seq: every method delegates to the real runtime
 * through the backend RPC.
 */
import type { RpcProxy } from "@theia/core/lib/common/messaging/proxy-factory";
import { E2E_BUILD, E2E_CONTROL_SURFACE } from "../common/e2e-build";
import type {
  AdeBackendService,
  CommandOutcome,
  E2eInfo,
  E2eModelLoopResult,
  E2eRuntimeInfo,
  ReviewDocument,
  ShellState,
} from "../common/rpc";
import type { TheiaEditorAdapter, TheiaTerminalAdapter } from "./theia-adapters";

export interface E2eControlDependencies {
  service: RpcProxy<AdeBackendService>;
  terminals: TheiaTerminalAdapter;
  editor: TheiaEditorAdapter;
  /** Current projected state, for `ready()` only. */
  state(): ShellState | null;
}

interface InstalledE2eControl {
  ready(): Promise<{ ready: boolean }>;
  runtime(): Promise<E2eRuntimeInfo>;
  boot(): Promise<{ timeOrigin: number; at: number }>;
  startTask(message: string): Promise<{ runId: string }>;
  proposeWrite(
    filePath: string,
    content: string,
  ): Promise<{ toolCallId: string; proposalHash: string; state: string }>;
  decide(
    toolCallId: string,
    proposalHash: string,
    decision: "approve" | "deny",
  ): Promise<{ ok: boolean; error?: { code?: string } | null }>;
  /** The product approval path: decide + exactly one execute. */
  approve(
    toolCallId: string,
    proposalHash: string,
  ): Promise<{ ok: boolean; status?: string; error?: { code?: string } | null }>;
  /** decide + execute, surfacing the execute outcome separately. */
  decideAndExecute(
    toolCallId: string,
    proposalHash: string,
  ): Promise<{ ok: boolean; status?: string; error?: { code?: string } | null }>;
  execute(
    toolCallId: string,
    proposalHash: string,
  ): Promise<{ status: string; error?: { code?: string } | null }>;
  cancel(reason: string): Promise<{ ok: boolean; result?: unknown; error?: unknown }>;
  review(toolCallId: string): Promise<ReviewDocument>;
  events(): Promise<E2eRuntimeInfo["events"]>;
  canonHead(): Promise<{ seq: number; sha256: string; path: string }>;
  tools(): Promise<string[]>;
  openTerminal(): Promise<{ opened: boolean }>;
  terminalRun(command: string): Promise<{ output: string; exitCode: number }>;
  /** E2E-only composer/model/tool loop through the real A1–A4 composition. */
  runModelLoop(mode?: "full" | "provider-cancel"): Promise<E2eModelLoopResult>;
  /** Open the Monaco diff for a review document (used by the loop scenario). */
  openReview(toolCallId: string): Promise<{ opened: boolean }>;
}

/**
 * Ask the backend whether this is a designated E2E run and, if so, install the
 * surface. Returns the surface, or null when it was not installed.
 */
export async function installE2EControl(
  dependencies: E2eControlDependencies,
  target: Record<string, unknown> = globalThis as unknown as Record<string, unknown>,
): Promise<InstalledE2eControl | null> {
  if (!E2E_BUILD) return null;
  let info: E2eInfo | null = null;
  // The frontend may start before the backend RPC socket is open; retry
  // briefly instead of silently leaving the surface uninstalled.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      info = await dependencies.service.getE2eInfo();
      break;
    } catch {
      await delay(250);
    }
  }
  if (info === null || !info.enabled) return null;

  const surface: InstalledE2eControl = {
    async ready() {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        try {
          const state = await dependencies.service.getState();
          if (
            state.project !== null &&
            state.connection.status === "ready" &&
            state.connection.contractVersion === "2.0.0"
          ) {
            return { ready: true };
          }
        } catch {
          // The backend may still be starting.
        }
        await delay(200);
      }
      return { ready: false };
    },

    runtime() {
      return dependencies.service.getRuntimeInfo();
    },

    boot() {
      return Promise.resolve({ timeOrigin: performance.timeOrigin, at: Date.now() });
    },

    async startTask(message: string) {
      const outcome = await dependencies.service.startRun(message, message);
      const result = outcomeResult(outcome);
      const runId = typeof result["runId"] === "string" ? result["runId"] : "";
      return { runId };
    },

    async proposeWrite(filePath: string, content: string) {
      const outcome = await dependencies.service.proposeWrite(filePath, content);
      const result = outcomeResult(outcome);
      return {
        toolCallId: String(result["toolCallId"] ?? ""),
        proposalHash: String(result["proposalHash"] ?? ""),
        state: String(result["state"] ?? ""),
      };
    },

    async decide(
      toolCallId: string,
      proposalHash: string,
      decision: "approve" | "deny",
    ) {
      const outcome = await dependencies.service.decideToolOnly(
        toolCallId,
        proposalHash,
        decision,
        null,
      );
      return outcome.ok ? { ok: true } : { ok: false, error: outcome.error };
    },

    async approve(toolCallId: string, proposalHash: string) {
      // Exactly the UI path: one `command.tool.decide` and, on approval, one
      // `command.tool.execute`.
      return executeSummary(
        await dependencies.service.decideTool(toolCallId, proposalHash, "approve", null),
      );
    },

    async decideAndExecute(toolCallId: string, proposalHash: string) {
      return executeSummary(
        await dependencies.service.decideTool(toolCallId, proposalHash, "approve", null),
      );
    },

    async execute(toolCallId: string, proposalHash: string) {
      const outcome = await dependencies.service.executeTool(toolCallId, proposalHash);
      if (!outcome.ok) return { status: "failed", error: outcome.error };
      const result = outcomeResult(outcome);
      return { status: String(result["status"] ?? "succeeded"), error: null };
    },

    async cancel(reason: string) {
      const outcome = await dependencies.service.cancelRun(reason);
      return outcome.ok
        ? { ok: true, result: outcome.result }
        : { ok: false, error: outcome.error };
    },

    review(toolCallId: string) {
      return dependencies.service.getReview(toolCallId);
    },

    async events() {
      return (await dependencies.service.getRuntimeInfo()).events;
    },

    canonHead() {
      return dependencies.service.canonHead();
    },

    async tools() {
      return (await dependencies.service.getRuntimeInfo()).tools;
    },

    async openTerminal() {
      await dependencies.terminals.openTerminal();
      return { opened: true };
    },

    terminalRun(command: string) {
      return dependencies.terminals.runAndCapture(command);
    },

    runModelLoop(mode?: "full" | "provider-cancel") {
      return dependencies.service.runModelLoop(mode);
    },

    async openReview(toolCallId: string) {
      const document: ReviewDocument = await dependencies.service.getReview(toolCallId);
      const opened = await dependencies.editor.openReviewDiff(document);
      return { opened };
    },
  };

  target[E2E_CONTROL_SURFACE] = surface;
  return surface;
}

function outcomeResult(outcome: CommandOutcome): Record<string, unknown> {
  if (!outcome.ok) return { error: outcome.error };
  return typeof outcome.result === "object" && outcome.result !== null
    ? (outcome.result as Record<string, unknown>)
    : {};
}

function executeSummary(outcome: CommandOutcome): {
  ok: boolean;
  status?: string;
  error?: { code?: string } | null;
} {
  if (!outcome.ok) return { ok: false, error: outcome.error };
  const result = outcomeResult(outcome);
  return {
    ok: true,
    status: String(result["status"] ?? "succeeded"),
    error:
      typeof result["error"] === "object" && result["error"] !== null
        ? (result["error"] as { code?: string })
        : null,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
