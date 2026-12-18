/**
 * Backend seam for the automation server core.
 *
 * The Theia backend adapter implements this interface by delegating to the
 * existing `AdeBackendServer` (and through it the real A3 sidecar). Test
 * harnesses may implement it too, but there is no in-process RuntimeCore
 * shortcut: this module never imports runtime or provider packages.
 */
import type {
  AutomationProfile,
  AutomationTaskLimits,
  AutomationTaskSummary,
} from "../protocol.ts";

export interface AutomationBackendSnapshot {
  project: unknown;
  connection: unknown;
  backend: unknown;
  task: unknown;
  e2e?: unknown;
  /** Optional sanitized provider batch metadata when the backend exposes it. */
  providerBatches?: unknown;
}

/** Task-aware backend seam for Automation API 1.1 (additive, optional). */
export interface AutomationTaskBackend {
  listTasks(): Promise<AutomationTaskSummary[]>;
  limits(): AutomationTaskLimits;
  createTask?(title: string): Promise<AutomationTaskSummary>;
  archiveTask?(taskId: string): Promise<AutomationTaskSummary>;
}

export interface AutomationReadBackend {
  /**
   * Synchronous snapshot so subscribe/replay and live delivery cannot gap.
   * `taskId` (1.1) selects a task; omitted means the focused/default task.
   */
  snapshot(taskId?: string): AutomationBackendSnapshot;
  providerSettings(): Promise<unknown>;
  getReview(toolCallId: string, taskId?: string): Promise<unknown>;
  /**
   * Live durable event observer. The optional `taskId` attributes events that
   * have no durable taskId on the envelope (runtime-scoped rows).
   */
  onDurableEvent(
    listener: (event: unknown, taskId?: string | null) => void,
  ): () => void;
  /** Present when the backend hosts task records. */
  tasks?: AutomationTaskBackend;
}

export interface AutomationHandlerContext {
  /** Run `callback` after the response frame has been written to the socket. */
  afterRespond(callback: () => void): void;
}

export type AutomationControlHandler = (
  params: Record<string, unknown>,
  context: AutomationHandlerContext,
) => unknown | Promise<unknown>;

export interface AutomationControlBinding {
  /**
   * Control method handlers. The dispatcher only registers these when the
   * profile is `e2e` and the surface was built with E2E control enabled.
   */
  methods: Record<string, AutomationControlHandler>;
}

export interface AutomationServerOptions {
  stateDir: string;
  profile: AutomationProfile;
  /** Build-time truth. `e2e` profile requires build.e2e AND a control binding. */
  build: { e2e: boolean };
  /** Stable marker for artifact inspection (read-only vs E2E surface). */
  adapter: string;
  backend: AutomationReadBackend;
  /** Present only when the caller passed both build-time and runtime gates. */
  control?: AutomationControlBinding | null;
  now?: () => number;
  /** Operational log sink; must never receive a token or request body. */
  log?: (line: string) => void;
}
