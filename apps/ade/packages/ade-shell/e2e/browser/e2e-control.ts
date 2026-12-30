/**
 * Packaged E2E control surface (`window.__violetteE2E`).
 *
 * Installed only when BOTH are true:
 *   - the package was built with `E2E_BUILD === true` (`scripts/build-e2e.mjs`);
 *   - the backend reports `enabled` (E2E build + `VIOLETTE_E2E=1`).
 *
 * A normal build compiles `E2E_BUILD` to `false`, so `installE2EControl` is a
 * no-op there and the window keeps no surface. The surface never appends an
 * event and never allocates a seq: every method delegates to the real runtime
 * through the backend RPC.
 *
 * The composer-driven product-loop helpers drive the actual rendered composer
 * and approval/review controls. There is no in-process runtime or model loop
 * in the shell backend; every model-driven durable row is written by the
 * sidecar process.
 */
import type { RpcProxy } from "@theia/core/lib/common/messaging/proxy-factory";
import { E2E_BUILD, E2E_CONTROL_SURFACE } from "../common/e2e-build";
import type {
  AdeBackendService,
  CommandOutcome,
  E2eInfo,
  E2eModelLoopResult,
  E2eRuntimeEvent,
  E2eRuntimeInfo,
  ReviewDocument,
  ShellState,
} from "../common/rpc";
import type {
  AdeMultiTaskService,
  MultiTaskShellState,
  TaskSummaryView,
} from "../common/tasks";
import { isMultiTaskShellState } from "../common/task-view-model";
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
  /** Click the rendered approval button (the actual UI path). */
  approveViaUi(toolCallId: string): Promise<{ clicked: boolean }>;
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
  /** Drive the actual UI composer → sidecar provider/tool loop. */
  runModelLoop(mode?: "full" | "provider-cancel"): Promise<E2eModelLoopResult>;
  /** Open the Monaco diff for a review document. */
  openReview(toolCallId: string): Promise<{ opened: boolean }>;
  /** Rendered composer/provider gate state (product UI evidence). */
  composerState(): Promise<{
    providerStatus: string;
    composerEnabled: boolean;
    sendEnabled: boolean;
    notConfiguredNotice: string | null;
  }>;
  /** Multi-task E2E hooks (present only in the designated E2E build). */
  mtState(): Promise<MultiTaskShellState>;
  mtListTasks(): Promise<TaskSummaryView[]>;
  mtCreateTask(title: string): Promise<TaskSummaryView>;
  mtCreateTaskViaUi(title: string): Promise<{
    created: boolean;
    progress: string;
    taskId?: string;
    error?: string;
  }>;
  mtSelectTaskViaUi(taskId: string): Promise<{ selected: boolean }>;
  mtClick(testId: string): Promise<{ clicked: boolean }>;
  mtText(testId: string): string;
  mtHas(testId: string): boolean;
  mtToggleArchived(): Promise<{ clicked: boolean }>;
  mtOpenMergeConfirm(): Promise<{ opened: boolean }>;
  mtConfirmMerge(): Promise<{ kind: string }>;
  /** E2E-only command approval scenario hooks (designated E2E build only). */
  proposeCommand(input: {
    taskId?: string;
    command: string;
    cwd?: string | null;
    timeoutMs?: number | null;
  }): Promise<{ toolCallId: string; proposalHash: string; state: string }>;
  mtProposeCommand(
    taskId: string,
    command: string,
    cwd?: string | null,
    timeoutMs?: number | null,
  ): Promise<{ toolCallId: string; proposalHash: string; state: string }>;
  mtCommandApprovalCard(
    taskId: string,
    toolCallId: string,
  ): Promise<{
    present: boolean;
    integrity: string;
    commandText: string;
    riskNotice: string;
    approveDisabled: boolean;
    denyDisabled: boolean;
    disabledReason: string;
  }>;
  mtCommandText(taskId: string, toolCallId: string): Promise<string>;
  mtApproveCommandViaUi(taskId: string, toolCallId: string): Promise<{ clicked: boolean }>;
  mtDenyCommandViaUi(taskId: string, toolCallId: string): Promise<{ clicked: boolean }>;
  mtCommandTranscript(
    taskId: string,
    toolCallId: string,
  ): Promise<{
    present: boolean;
    phase: string;
    status: string;
    termination: string;
    exitCode: string;
    duration: string;
    badges: string[];
    stdout: string;
    stderr: string;
    live: string | null;
    reconciliation: string | null;
    reconciledResolution: string | null;
  }>;
  mtReconcileCommandViaUi(
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note?: string | null,
  ): Promise<{ clicked: boolean }>;
}

const FULL_PROMPT = "Update review-target.txt from its current content";
const CANCEL_PROMPT = "[cancel-provider-turn] stream until cancelled";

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

  const multiService = dependencies.service as unknown as AdeMultiTaskService;
  const readMultiState = async (): Promise<MultiTaskShellState> => {
    const state = await multiService.getState();
    if (!isMultiTaskShellState(state)) {
      throw new Error("This backend does not expose the multi-task shell state.");
    }
    return state;
  };

  const clickTestId = async (testId: string): Promise<void> => {
    const button = await waitFor(
      () => {
        const candidate = document.querySelector<HTMLButtonElement>(
          `[data-testid="${testId}"]`,
        );
        return candidate !== null && !candidate.disabled ? candidate : null;
      },
      15_000,
    );
    button.click();
  };

  const surface: InstalledE2eControl = {
    async ready() {
      const deadline = Date.now() + 60_000;
      while (Date.now() < deadline) {
        try {
          const state = await dependencies.service.getState();
          if (isMultiTaskShellState(state)) {
            // Multi-task state is served only after the supervisor restore
            // settled, so a tasks-shaped response means the backend is ready.
            return { ready: true };
          }
          if (
            state.project !== null &&
            state.connection.status === "ready" &&
            (state.connection.contractVersion === "2.0.0" ||
              state.connection.contractVersion === "2.1.0")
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
      const state = await dependencies.service.getState();
      if (state.connection.provider.configured) {
        const before = new Set((await dependencies.service.getRuntimeInfo()).events.map(event => event.eventId));
        await submitComposer(message);
        const started = await waitForNewRun(dependencies.service, before, message);
        return { runId: started };
      }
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

    async approveViaUi(toolCallId: string) {
      const button = await waitFor(() => {
        const candidate = document.querySelector<HTMLButtonElement>(
          `[data-testid="approve-${toolCallId}"]`,
        );
        if (candidate === null || candidate.disabled) return null;
        return candidate;
      }, 30_000);
      button.click();
      return { clicked: true };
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

    async runModelLoop(mode: "full" | "provider-cancel" = "full") {
      return runComposerLoop(dependencies, mode);
    },

    async openReview(toolCallId: string) {
      const document: ReviewDocument = await dependencies.service.getReview(toolCallId);
      const opened = await dependencies.editor.openReviewDiff(document);
      return { opened };
    },

    async composerState() {
      const notice = document.querySelector('[data-testid="provider-not-configured"]');
      const composer = document.querySelector<HTMLTextAreaElement>(
        '[data-testid="composer"]',
      );
      const send = document.querySelector<HTMLButtonElement>('[data-testid="send-run"]');
      return {
        providerStatus:
          document.querySelector('[data-testid="provider-status"]')?.textContent ?? "",
        composerEnabled: composer !== null && !composer.disabled,
        sendEnabled: send !== null && !send.disabled,
        notConfiguredNotice: notice?.textContent ?? null,
      };
    },

    async mtState() {
      return readMultiState();
    },

    async mtListTasks() {
      return multiService.listTasks();
    },

    async mtCreateTask(title: string) {
      return multiService.createTask({ title });
    },

    async mtCreateTaskViaUi(title: string) {
      await clickTestId("new-task-button");
      const input = await waitFor(
        () => document.querySelector<HTMLInputElement>('[data-testid="create-title-input"]'),
        10_000,
      );
      setInputValue(input, title);
      const submit = await waitFor(() => {
        const button = document.querySelector<HTMLButtonElement>('[data-testid="create-submit"]');
        return button !== null && !button.disabled ? button : null;
      }, 10_000);
      submit.click();
      const progress = await waitFor(() => {
        const element = document.querySelector<HTMLElement>('[data-testid="create-progress"]');
        if (element === null) return null;
        const kind = element.getAttribute("data-progress") ?? "";
        if (kind === "ready" || kind === "failed") {
          return { kind, text: element.textContent ?? "" };
        }
        return null;
      }, 90_000);
      if (progress.kind === "failed") {
        return { created: false, progress: progress.kind, error: progress.text };
      }
      const state = await readMultiState();
      const task = state.tasks.find(
        item => item.record.title === title && item.record.state === "active",
      );
      return { created: task !== undefined, progress: progress.kind, taskId: task?.record.taskId };
    },

    async mtSelectTaskViaUi(taskId: string) {
      const item = await waitFor(
        () => {
          const direct = document.querySelector<HTMLElement>(
            `[data-testid="task-item-${taskId}"]`,
          );
          if (direct !== null) return direct;
          const toggle = document.querySelector<HTMLButtonElement>(
            '[data-testid="archived-toggle"]',
          );
          if (toggle !== null && toggle.getAttribute("data-expanded") !== "true") {
            toggle.click();
          }
          return null;
        },
        15_000,
      );
      item.click();
      await waitFor(() => {
        const selected = document.querySelector<HTMLElement>(
          `[data-testid="task-item-${taskId}"]`,
        );
        return selected?.getAttribute("data-selected") === "true" ? true : null;
      }, 20_000);
      return { selected: true };
    },

    async mtClick(testId: string) {
      await clickTestId(testId);
      return { clicked: true };
    },

    mtText(testId: string): string {
      return document.querySelector(`[data-testid="${testId}"]`)?.textContent ?? "";
    },

    mtHas(testId: string): boolean {
      return document.querySelector(`[data-testid="${testId}"]`) !== null;
    },

    async mtToggleArchived() {
      await clickTestId("archived-toggle");
      return { clicked: true };
    },

    async mtOpenMergeConfirm() {
      await clickTestId("merge-open-confirm");
      await waitFor(
        () => document.querySelector('[data-testid="merge-confirm-dialog"]') ?? null,
        10_000,
      );
      return { opened: true };
    },

    async mtConfirmMerge() {
      await clickTestId("merge-confirm-submit");
      const outcome = await waitFor(
        () => document.querySelector<HTMLElement>('[data-testid="merge-outcome"]'),
        30_000,
      );
      return { kind: outcome.getAttribute("data-kind") ?? "" };
    },

    async proposeCommand(input) {
      const propose = dependencies.service.proposeCommand;
      if (typeof propose !== "function") {
        throw new Error("This backend does not expose the E2E command proposal hook.");
      }
      const outcome = await propose.call(dependencies.service, input);
      const result = outcomeResult(outcome);
      return {
        toolCallId: String(result["toolCallId"] ?? ""),
        proposalHash: String(result["proposalHash"] ?? ""),
        state: String(result["state"] ?? ""),
      };
    },

    async mtProposeCommand(taskId, command, cwd, timeoutMs) {
      return surface.proposeCommand({
        taskId,
        command,
        cwd: cwd ?? null,
        timeoutMs: timeoutMs ?? null,
      });
    },

    async mtCommandApprovalCard(taskId, toolCallId) {
      const card = await waitFor(() => {
        const element = document.querySelector<HTMLElement>(
          `[data-testid="mt-approval-${taskId}-${toolCallId}"][data-tool-name="command"]`,
        );
        if (element === null) return null;
        if (element.querySelector('[data-testid^="mt-command-loading-"]') !== null) return null;
        return element;
      }, 30_000);
      const command = card.querySelector<HTMLElement>(
        `[data-testid="mt-command-text-${taskId}-${toolCallId}"]`,
      );
      const risk = card.querySelector<HTMLElement>(
        `[data-testid="mt-command-risk-notice-${taskId}-${toolCallId}"]`,
      );
      const approve = card.querySelector<HTMLButtonElement>(
        `[data-testid="mt-approve-${taskId}-${toolCallId}"]`,
      );
      const deny = card.querySelector<HTMLButtonElement>(
        `[data-testid="mt-deny-${taskId}-${toolCallId}"]`,
      );
      const disabled = card.querySelector<HTMLElement>('[data-testid="approval-disabled-reason"]');
      return {
        present: true,
        integrity: card.getAttribute("data-proposal-integrity") ?? "",
        commandText: command?.textContent ?? "",
        riskNotice: risk?.textContent ?? "",
        approveDisabled: approve === null || approve.disabled,
        denyDisabled: deny === null || deny.disabled,
        disabledReason: disabled?.textContent ?? "",
      };
    },

    async mtCommandText(taskId, toolCallId) {
      const element = await waitFor(
        () =>
          document.querySelector<HTMLElement>(
            `[data-testid="mt-command-text-${taskId}-${toolCallId}"]`,
          ),
        30_000,
      );
      return element.textContent ?? "";
    },

    async mtApproveCommandViaUi(taskId, toolCallId) {
      await clickTestId(`mt-approve-${taskId}-${toolCallId}`);
      return { clicked: true };
    },

    async mtDenyCommandViaUi(taskId, toolCallId) {
      await clickTestId(`mt-deny-${taskId}-${toolCallId}`);
      return { clicked: true };
    },

    async mtCommandTranscript(taskId, toolCallId) {
      const card = await waitFor(
        () =>
          document.querySelector<HTMLElement>(`[data-testid="mt-command-${taskId}-${toolCallId}"]`),
        30_000,
      );
      const text = (testId: string): string =>
        card.querySelector<HTMLElement>(`[data-testid="${testId}"]`)?.textContent ?? "";
      const badges = Array.from(card.querySelectorAll<HTMLElement>("[data-badge]"))
        .map(element => element.getAttribute("data-badge") ?? "")
        .filter(value => value.length > 0);
      const live = card.querySelector<HTMLElement>(
        `[data-testid="mt-command-live-${taskId}-${toolCallId}"]`,
      );
      const reconcile = card.querySelector<HTMLElement>(
        `[data-testid="mt-command-reconcile-${taskId}-${toolCallId}"]`,
      );
      const resolutionAttribute = reconcile?.getAttribute("data-resolution") ?? null;
      return {
        present: true,
        phase: card.getAttribute("data-phase") ?? "",
        status: text(`mt-command-status-${taskId}-${toolCallId}`),
        termination: card.getAttribute("data-termination") ?? "",
        exitCode: card.getAttribute("data-exit-code") ?? "",
        duration: text(`mt-command-duration-${taskId}-${toolCallId}`),
        badges,
        stdout: text(`mt-command-stdout-${taskId}-${toolCallId}`),
        stderr: text(`mt-command-stderr-${taskId}-${toolCallId}`),
        live: live?.textContent ?? null,
        reconciliation: reconcile?.textContent ?? null,
        // The pending panel renders data-resolution="pending"; the view-model
        // resolved state is null until the user records a decision.
        reconciledResolution:
          resolutionAttribute === null || resolutionAttribute === "pending"
            ? null
            : resolutionAttribute,
      };
    },

    async mtReconcileCommandViaUi(taskId, toolCallId, resolution, note) {
      const markId =
        resolution === "applied"
          ? `mt-command-mark-applied-${taskId}-${toolCallId}`
          : `mt-command-mark-not-applied-${taskId}-${toolCallId}`;
      await clickTestId(markId);
      const confirm = await waitFor(
        () => {
          const button = document.querySelector<HTMLButtonElement>(
            `[data-testid="mt-command-reconcile-confirm-${taskId}-${toolCallId}"]`,
          );
          return button !== null && !button.disabled ? button : null;
        },
        15_000,
      );
      if (typeof note === "string" && note.length > 0) {
        const input = document.querySelector<HTMLInputElement>(
          `[data-testid="mt-command-reconcile-note-${taskId}-${toolCallId}"]`,
        );
        if (input !== null) setInputValue(input, note);
      }
      confirm.click();
      return { clicked: true };
    },
  };

  target[E2E_CONTROL_SURFACE] = surface;
  return surface;
}

async function runComposerLoop(
  dependencies: E2eControlDependencies,
  mode: "full" | "provider-cancel",
): Promise<E2eModelLoopResult> {
  const existing = (await dependencies.service.getRuntimeInfo()).events;
  const before = new Set(existing.map(event => event.eventId));
  const prompt = mode === "provider-cancel" ? CANCEL_PROMPT : FULL_PROMPT;
  await submitComposer(prompt);
  const runId = await waitForNewRun(dependencies.service, before, prompt);
  const streamTexts = new Set<string>();
  const collectStreams = (): void => {
    const elements = document.querySelectorAll('[data-testid="streaming"]');
    elements.forEach(element => {
      const text = (element.textContent ?? "").trim();
      if (text.length > 0) streamTexts.add(text);
    });
  };

  if (mode === "provider-cancel") {
    await waitFor(async () => {
      collectStreams();
      const info = await dependencies.service.getRuntimeInfo();
      const started = info.events.some(
        event => event.runId === runId && event.type === "provider.started",
      );
      if (!started) return null;
      const streamingElement = document.querySelector('[data-testid="streaming"]');
      if (streamingElement === null && streamTexts.size === 0) return null;
      return true;
    }, 30_000);
    const cancelButton = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-testid="cancel-run"]');
      if (button === null || button.disabled) return null;
      return button;
    }, 15_000);
    cancelButton.click();
    const finalInfo = await waitFor(async () => {
      collectStreams();
      const info = await dependencies.service.getRuntimeInfo();
      if (!info.events.some(event => event.runId === runId && event.type === "run.cancelled")) {
        return null;
      }
      return info;
    }, 60_000);
    const canon = await dependencies.service.canonHead();
    const state = await dependencies.service.getState();
    const providerInfo = state.connection.provider;
    return {
      mode: "composer-sidecar",
      runId,
      status: "cancelled",
      completedRun: false,
      readToolCallId: "",
      writeToolCallId: "",
      proposalHash: "",
      mutationApplied: false,
      targetPath: "",
      beforeText: "",
      afterText: "",
      diffText: "",
      diffSource: "none",
      baseContentHash: "",
      postContentHash: "",
      directorySync: "not_applicable",
      verification: "",
      preImageRef: null,
      reviewOpened: false,
      events: finalInfo.events.map(event => ({
        seq: event.seq,
        eventId: event.eventId,
        type: event.type,
        runId: event.runId,
        writerPid: event.writerPid,
        payload: event.payload,
      })),
      canonPath: canon.path,
      canonSha256: canon.sha256,
      provider: {
        providerId: providerInfo.providerId ?? "",
        model: providerInfo.model ?? "",
        transport: providerInfo.transport ?? "fake",
      },
      streaming: { observed: streamTexts.size > 0, texts: [...streamTexts] },
      writerPids: writerAttribution(finalInfo, runId),
      notes: ["composer submitted the cancel-mode prompt; cancel button clicked while the provider turn was in flight"],
    };
  }

  const observed = await waitFor(async () => {
    collectStreams();
    const latest = await dependencies.service.getRuntimeInfo();
    const events = latest.events.filter(event => event.runId === runId);
    const readProposal = events.find(
      event =>
        event.type === "tool.proposed" && event.payload?.["toolName"] === "read",
    );
    if (readProposal === undefined) return null;
    const readToolCallId = String(readProposal.payload?.["toolCallId"] ?? "");
    const readFinished = events.find(
      event =>
        event.type === "tool.finished" && event.payload?.["toolCallId"] === readToolCallId,
    );
    const readProjection = events.find(
      event =>
        event.type === "tool.result_projected" &&
        event.payload?.["toolCallId"] === readToolCallId,
    );
    const writeProposal = events.find(
      event =>
        event.type === "tool.proposed" &&
        (event.payload?.["toolName"] === "write" || event.payload?.["toolName"] === "edit"),
    );
    if (
      readFinished === undefined ||
      readProjection === undefined ||
      writeProposal === undefined
    ) {
      return null;
    }
    const writeToolCallId = String(writeProposal.payload?.["toolCallId"] ?? "");
    const proposalHash = String(writeProposal.payload?.["proposalHash"] ?? "");
    if (writeToolCallId.length === 0 || proposalHash.length === 0) return null;
    return { readToolCallId, readProjection, writeToolCallId, proposalHash, latest };
  }, 90_000);

  const approveButton = await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(
      `[data-testid="approve-${observed.writeToolCallId}"]`,
    );
    if (button === null || button.disabled) return null;
    return button;
  }, 30_000);
  approveButton.click();

  const finalInfo = await waitFor(async () => {
    collectStreams();
    const latest = await dependencies.service.getRuntimeInfo();
    const events = latest.events.filter(event => event.runId === runId);
    const finished = events.some(
      event =>
        (event.type === "tool.finished" || event.type === "tool.failed") &&
        event.payload?.["toolCallId"] === observed.writeToolCallId,
    );
    const completed = events.some(event => event.type === "run.completed");
    if (!finished || !completed) return null;
    return latest;
  }, 90_000);

  let reviewOpened = false;
  const reviewButton = await waitFor(() => {
    const button = document.querySelector<HTMLButtonElement>(
      `[data-testid="review-${observed.writeToolCallId}"]`,
    );
    if (button === null) return null;
    return button;
  }, 30_000).catch(() => null);
  if (reviewButton !== null) {
    reviewButton.click();
    const diffVisible = await waitFor(() => {
      return (
        document.querySelector(
          '.monaco-diff-editor, .monaco-editor.diff, .theia-editor-diff, .diff-editor',
        ) ?? null
      );
    }, 15_000).catch(() => null);
    reviewOpened = diffVisible !== null;
  }

  const review = await dependencies.service.getReview(observed.writeToolCallId);
  if (!reviewOpened) {
    reviewOpened = await dependencies.editor.openReviewDiff(review);
  }
  const canon = await dependencies.service.canonHead();
  const state = await dependencies.service.getState();
  const providerInfo = state.connection.provider;
  const events = finalInfo.events;
  const runEvents = events.filter(event => event.runId === runId);
  const finishedRows = runEvents.filter(
    event =>
      event.type === "tool.finished" &&
      event.payload?.["toolCallId"] === observed.writeToolCallId,
  );
  const readProjectionPayload = observed.readProjection.payload ?? {};
  const notes = [
    `composer submitted prompt through the UI composer; run ${runId}`,
    `read tool ${observed.readToolCallId} result projected (${String(readProjectionPayload["projectionBytes"] ?? "?")} bytes, truncated=${String(readProjectionPayload["truncated"] ?? "?")}); the bounded result reached the model before the write proposal`,
    `write proposal ${observed.writeToolCallId} approved through the rendered approval button; UI decide+execute path`,
    reviewOpened
      ? "Monaco diff opened from A4 review data"
      : "review document loaded; Monaco diff not observed",
  ];
  return {
    mode: "composer-sidecar",
    runId,
    status: "completed",
    completedRun: true,
    readToolCallId: observed.readToolCallId,
    writeToolCallId: observed.writeToolCallId,
    proposalHash: observed.proposalHash,
    mutationApplied: finishedRows.length === 1,
    targetPath: review.targetPath,
    beforeText: review.before.text ?? "",
    afterText: review.after.text ?? "",
    diffText: review.diff?.text ?? "",
    diffSource: review.diff?.source ?? "none",
    baseContentHash: review.baseContentHash ?? "",
    postContentHash: review.postContentHash ?? "",
    directorySync: review.directorySync ?? "not_applicable",
    verification: review.verification ?? "",
    preImageRef: review.preImageRef ?? null,
    reviewOpened,
    events: events.map(event => ({
      seq: event.seq,
      eventId: event.eventId,
      type: event.type,
      runId: event.runId,
      writerPid: event.writerPid,
      payload: event.payload,
    })),
    canonPath: canon.path,
    canonSha256: canon.sha256,
    provider: {
      providerId: providerInfo.providerId ?? "",
      model: providerInfo.model ?? "",
      transport: providerInfo.transport ?? "fake",
    },
    streaming: { observed: streamTexts.size > 0, texts: [...streamTexts] },
    writerPids: writerAttribution(finalInfo, runId),
    notes,
  };
}

function writerAttribution(
  info: E2eRuntimeInfo,
  runId: string,
): E2eModelLoopResult["writerPids"] {
  const modelTypes = new Set([
    "run.started",
    "user.message",
    "provider.started",
    "provider.message_completed",
    "tool.proposed",
    "tool.approval_requested",
    "tool.approved",
    "tool.started",
    "tool.finished",
    "tool.result_projected",
    "run.completed",
  ]);
  const modelRows = info.events.filter(
    event => event.runId === runId && modelTypes.has(event.type),
  );
  const sidecarPid = info.sidecarPid;
  return {
    sidecarPid,
    backendPid: info.backendPid,
    modelRowsBySidecar:
      modelRows.length > 0 &&
      sidecarPid !== null &&
      modelRows.every(event => event.writerPid === sidecarPid),
    backendWroteAnyModelRow: modelRows.some(event => event.writerPid === info.backendPid),
  };
}

async function submitComposer(message: string): Promise<void> {
  const textarea = await waitFor(() => {
    const element = document.querySelector<HTMLTextAreaElement>('[data-testid="composer"]');
    if (element === null || element.disabled) return null;
    return element;
  }, 30_000);
  const descriptor = Object.getOwnPropertyDescriptor(
    HTMLTextAreaElement.prototype,
    "value",
  );
  if (descriptor?.set === undefined) {
    throw new Error("the composer textarea cannot be driven");
  }
  descriptor.set.call(textarea, message);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  const button = await waitFor(() => {
    const candidate = document.querySelector<HTMLButtonElement>('[data-testid="send-run"]');
    if (candidate === null || candidate.disabled) return null;
    return candidate;
  }, 15_000);
  button.click();
}

async function waitForNewRun(
  service: RpcProxy<AdeBackendService>,
  before: ReadonlySet<string>,
  message: string,
): Promise<string> {
  const started = await waitFor(async () => {
    const info = await service.getRuntimeInfo();
    for (let index = info.events.length - 1; index >= 0; index -= 1) {
      const event = info.events[index];
      if (event === undefined || before.has(event.eventId)) continue;
      if (event.type !== "run.started") continue;
      const objective = String(event.payload?.["objective"] ?? "");
      if (objective === message && typeof event.runId === "string") return event.runId;
    }
    return null;
  }, 30_000);
  return started;
}

async function waitFor<T>(probe: () => T | null | Promise<T | null>, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const value = await probe();
      if (value !== null) return value;
    } catch {
      // The backend may still be starting or busy; retry until the deadline.
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs} ms waiting for the UI`);
    }
    await delay(50);
  }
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

function setInputValue(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype =
    input instanceof HTMLInputElement
      ? HTMLInputElement.prototype
      : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, "value")?.set;
  if (setter !== undefined) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
