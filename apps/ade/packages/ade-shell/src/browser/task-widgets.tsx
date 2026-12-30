/**
 * Presentational multi-task widgets.
 *
 * These components import only React and shell/common types. They take view
 * models and callbacks as props, so widget tests can render them with
 * react-dom/server without Theia, Electron or a browser DOM. The wired shell
 * lives in `multi-task-widget.tsx`.
 */
import * as React from "react";
import { PreviewTabs } from "./preview/preview-widgets";
import { CommandApprovalCard, CommandTranscriptCard } from "./command-widgets";
import {
  parseContextAttachments,
  type ContextAttachment,
} from "../common/preview-attachment";
import type { EventEnvelope } from "../common/contracts";
import type {
  CommandApprovalCardView,
  CommandTranscriptView,
} from "../common/command-view-model";
import type {
  CreateTaskProgress,
  TaskNotification,
  ToolApprovalView,
} from "../common/tasks";
import type {
  AnomalyPanelView,
  ApprovalCardView,
  CreateTaskDialogView,
  MergeConfirmDialogView,
  MergeOutcomeView,
  MergePanelView,
  TaskBoundView,
  TaskConsoleView,
  TaskDetailView,
  TaskHeaderView,
  TaskSidebarItemView,
  TaskSidebarView,
  UnresolvedCardView,
} from "../common/task-view-model";

const colors = {
  background: "var(--theia-editor-background, #1e1e1e)",
  panel: "var(--theia-sideBar-background, #252526)",
  foreground: "var(--theia-foreground, #cccccc)",
  muted: "var(--theia-descriptionForeground, #9d9d9d)",
  border: "var(--theia-panel-border, #3c3c3c)",
  accent: "var(--theia-focusBorder, #007fd4)",
  button: "var(--theia-button-background, #0e639c)",
  buttonHover: "var(--theia-button-hoverBackground, #1177bb)",
  danger: "var(--theia-errorForeground, #f48771)",
  success: "var(--theia-testing-iconPassed, #73c991)",
  warning: "var(--theia-editorWarning-foreground, #cca700)",
};

const uiFont = "var(--theia-ui-font-family, sans-serif)";
const monoFont = "var(--theia-code-font-family, monospace)";

export function toneColor(tone: string): string {
  switch (tone) {
    case "active":
      return colors.warning;
    case "warning":
      return colors.warning;
    case "danger":
      return colors.danger;
    case "success":
      return colors.success;
    case "info":
      return colors.accent;
    default:
      return colors.muted;
  }
}

const Button: React.FC<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  testId?: string;
  title?: string;
}> = ({ label, onClick, disabled, primary, danger, testId, title }) => (
  <button
    type="button"
    data-testid={testId}
    title={title}
    onClick={onClick}
    disabled={disabled}
    style={{
      background: primary ? colors.button : "transparent",
      color: danger ? colors.danger : colors.foreground,
      border: `1px solid ${danger ? colors.danger : colors.border}`,
      borderRadius: 3,
      padding: "4px 9px",
      marginRight: 4,
      marginBottom: 4,
      cursor: disabled ? "not-allowed" : "pointer",
      opacity: disabled ? 0.45 : 1,
      whiteSpace: "nowrap",
      fontSize: 12,
      fontFamily: uiFont,
    }}
  >
    {label}
  </button>
);

// ---------------------------------------------------------------------------
// Sidebar
// ---------------------------------------------------------------------------

export interface TaskSidebarProps {
  view: TaskSidebarView;
  onSelectTask: (taskId: string) => void;
  onToggleArchived: () => void;
  onCreateTask: () => void;
  /** Browser-tab layout: keep the task list reachable in a short scroll area. */
  compact?: boolean;
}

const SidebarItem: React.FC<{
  item: TaskSidebarItemView;
  onSelectTask: (taskId: string) => void;
}> = ({ item, onSelectTask }) => (
  <button
    type="button"
    data-testid={`task-item-${item.taskId}`}
    data-badge={item.badge}
    data-unread={String(item.unread)}
    data-selected={String(item.isSelected)}
    data-read-only={String(item.readOnly)}
    onClick={() => onSelectTask(item.taskId)}
    style={{
      display: "block",
      width: "100%",
      textAlign: "left",
      background: item.isSelected ? "rgba(0, 127, 212, 0.18)" : "transparent",
      border: `1px solid ${item.isSelected ? colors.accent : colors.border}`,
      borderRadius: 3,
      padding: "5px 6px",
      marginBottom: 4,
      cursor: "pointer",
      color: colors.foreground,
      fontFamily: uiFont,
      opacity: item.readOnly ? 0.85 : 1,
    }}
  >
    <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
      {item.unread ? (
        <span
          data-testid={`unread-dot-${item.taskId}`}
          title="Unread"
          style={{
            display: "inline-block",
            width: 7,
            height: 7,
            borderRadius: "50%",
            background: colors.accent,
            flex: "none",
          }}
        />
      ) : null}
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontSize: 12,
          fontWeight: item.isSelected ? "bold" : "normal",
        }}
      >
        {item.displayTitle}
      </span>
      <span
        data-testid={`task-badge-${item.taskId}`}
        data-badge={item.badge}
        style={{
          fontSize: 9,
          color: toneColor(item.badgeTone),
          border: `1px solid ${toneColor(item.badgeTone)}`,
          borderRadius: 8,
          padding: "0 5px",
          whiteSpace: "nowrap",
          flex: "none",
        }}
      >
        {item.badgeLabel}
      </span>
    </div>
    <div
      style={{
        fontSize: 10,
        color: colors.muted,
        fontFamily: monoFont,
        marginTop: 2,
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      }}
      title={item.branchName}
    >
      {item.branchName}
    </div>
    <div style={{ fontSize: 9, color: colors.muted, marginTop: 1 }}>
      {item.lastActivityLabel}
      {item.backgroundRunning ? (
        <span data-testid={`background-running-${item.taskId}`} style={{ color: colors.warning, marginLeft: 6 }}>
          ● running in background
        </span>
      ) : null}
      {item.archived ? (
        <span data-testid={`archived-readonly-${item.taskId}`} style={{ marginLeft: 6 }}>
          read-only
        </span>
      ) : null}
    </div>
  </button>
);

export const TaskSidebar: React.FC<TaskSidebarProps> = ({
  view,
  onSelectTask,
  onToggleArchived,
  onCreateTask,
  compact,
}) => {
  const createDisabled = view.counters.activeLimitReached || view.counters.totalLimitReached;
  const createReason = view.counters.activeLimitReached
    ? `Active task limit reached (${view.counters.activeTasks}/${view.counters.limits.maxActiveTasks}).`
    : view.counters.totalLimitReached
      ? `Task limit reached (${view.counters.totalTasks}/${view.counters.limits.maxTotalTasks}).`
      : undefined;
  return (
    <div
      data-testid="task-sidebar"
      data-compact={compact ? "true" : undefined}
      style={{
        padding: compact ? "4px 8px" : "6px 8px",
        borderBottom: `1px solid ${colors.border}`,
        ...(compact
          ? {
              boxSizing: "border-box" as const,
              maxHeight: 92,
              overflowY: "auto" as const,
              flexShrink: 0,
            }
          : {}),
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: 12, fontWeight: "bold", flex: 1 }}>Tasks</span>
        <Button
          label="New task"
          primary
          testId="new-task-button"
          disabled={createDisabled}
          title={createReason}
          onClick={onCreateTask}
        />
      </div>
      <div
        data-testid="task-counters"
        data-live-limit-reached={String(view.counters.liveLimitReached)}
        style={{
          fontSize: 10,
          color: view.counters.liveLimitReached ? colors.warning : colors.muted,
          margin: "3px 0 6px",
          fontFamily: monoFont,
        }}
      >
        <span data-testid="counter-active">{`Active ${view.counters.activeTasks}/${view.counters.limits.maxActiveTasks}`}</span>
        {" · "}
        <span data-testid="counter-live">{`Live sidecars ${view.counters.liveSidecars}/${view.counters.limits.maxLiveSidecars}`}</span>
        {" · "}
        <span data-testid="counter-total">{`Total ${view.counters.totalTasks}/${view.counters.limits.maxTotalTasks}`}</span>
        {view.counters.liveLimitReached ? (
          <span data-testid="counter-live-limit" style={{ color: colors.warning }}> (live limit reached)</span>
        ) : null}
      </div>
      {view.emptyAll ? (
        <div data-testid="tasks-empty" style={{ fontSize: 11, color: colors.muted, padding: "4px 0" }}>
          No tasks yet. Create a task to get an isolated Git worktree, branch, storage, and sidecar.
        </div>
      ) : null}
      {view.emptyActive && !view.emptyAll ? (
        <div data-testid="tasks-empty-active" style={{ fontSize: 11, color: colors.muted, padding: "4px 0" }}>
          No active tasks. Archived tasks are kept read-only below.
        </div>
      ) : null}
      <div data-testid="active-task-list">
        {view.active.map(item => (
          <SidebarItem key={item.taskId} item={item} onSelectTask={onSelectTask} />
        ))}
      </div>
      {view.archivedCount > 0 ? (
        <div data-testid="archived-section" style={{ marginTop: 6, borderTop: `1px solid ${colors.border}`, paddingTop: 4 }}>
          <button
            type="button"
            data-testid="archived-toggle"
            data-expanded={String(view.archivedExpanded)}
            onClick={onToggleArchived}
            style={{
              background: "transparent",
              border: "none",
              color: colors.muted,
              cursor: "pointer",
              fontSize: 11,
              padding: 0,
            }}
          >
            {view.archivedExpanded ? "▾" : "▸"} Archived ({view.archivedCount})
          </button>
          {view.archivedExpanded ? (
            <div data-testid="archived-task-list" style={{ marginTop: 4 }}>
              <div style={{ fontSize: 9, color: colors.muted, marginBottom: 3 }}>
                Archived tasks are read-only. Files, branches, Canon, and blobs are kept.
              </div>
              {view.archived.map(item => (
                <SidebarItem key={item.taskId} item={item} onSelectTask={onSelectTask} />
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Create task dialog
// ---------------------------------------------------------------------------

export interface CreateTaskDialogProps {
  view: CreateTaskDialogView;
  onChangeTitle: (value: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

export const CreateTaskDialog: React.FC<CreateTaskDialogProps> = ({
  view,
  onChangeTitle,
  onSubmit,
  onCancel,
}) => {
  if (!view.open) return null;
  return (
    <div
      data-testid="create-task-dialog"
      role="dialog"
      aria-label="Create task"
      style={{
        border: `1px solid ${colors.accent}`,
        borderRadius: 4,
        padding: 10,
        margin: "6px 8px",
        background: colors.background,
      }}
    >
      <div style={{ fontSize: 12, fontWeight: "bold", marginBottom: 6 }}>Create task</div>
      <div style={{ fontSize: 10, color: colors.muted, marginBottom: 6 }}>
        Project branch:{" "}
        <span data-testid="create-project-branch" style={{ fontFamily: monoFont, color: colors.foreground }}>
          {view.projectBranch ?? "none"}
        </span>
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginBottom: 6 }}>
        Exact base commit:{" "}
        <span
          data-testid="create-base-commit"
          data-known={String(view.baseCommitKnown)}
          style={{ fontFamily: monoFont, color: view.baseCommitKnown ? colors.foreground : colors.danger, wordBreak: "break-all" }}
        >
          {view.baseCommitLabel}
        </span>
      </div>
      <label style={{ fontSize: 11, display: "block", marginBottom: 3 }}>Title</label>
      <input
        data-testid="create-title-input"
        value={view.title}
        onChange={event => onChangeTitle(event.target.value)}
        placeholder="Short task title"
        disabled={view.busy}
        style={{
          width: "100%",
          boxSizing: "border-box",
          background: colors.panel,
          color: colors.foreground,
          border: `1px solid ${view.titleError ? colors.danger : colors.border}`,
          borderRadius: 3,
          padding: "4px 6px",
          fontSize: 12,
        }}
      />
      <div data-testid="create-slug-note" style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
        {view.slugNote}
      </div>
      {view.titleError ? (
        <div data-testid="create-title-error" style={{ fontSize: 11, color: colors.danger, marginTop: 4 }}>
          {view.titleError}
        </div>
      ) : null}
      {view.progressLabel ? (
        <div
          data-testid="create-progress"
          data-progress={view.progress.kind}
          style={{
            fontSize: 11,
            marginTop: 6,
            color: view.progress.kind === "failed" ? colors.danger : view.progress.kind === "ready" ? colors.success : colors.warning,
          }}
        >
          {view.progressLabel}
        </div>
      ) : null}
      {view.progress.kind === "failed" ? (
        <div data-testid="create-failed-reason" style={{ fontSize: 10, color: colors.danger, marginTop: 3, wordBreak: "break-word" }}>
          {view.progress.reason}
        </div>
      ) : null}
      {view.error && view.progress.kind !== "failed" ? (
        <div data-testid="create-error" style={{ fontSize: 11, color: colors.danger, marginTop: 4 }}>
          {view.error}
        </div>
      ) : null}
      {!view.canSubmit && view.submitDisabledReason ? (
        <div data-testid="create-disabled-reason" style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
          {view.submitDisabledReason}
        </div>
      ) : null}
      <div style={{ marginTop: 8 }}>
        <Button
          label={view.busy ? "Creating…" : "Create task"}
          primary
          testId="create-submit"
          disabled={!view.canSubmit}
          title={view.submitDisabledReason ?? undefined}
          onClick={onSubmit}
        />
        <Button label="Cancel" testId="create-cancel" disabled={view.busy} onClick={onCancel} />
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

export interface TaskHeaderProps {
  header: TaskHeaderView;
  onPause: () => void;
  onResume: () => void;
  onArchive: () => void;
  onUnarchive: () => void;
  onMerge: () => void;
  onOpenTerminal: () => void;
  onCopyPath: () => void;
}

export const TaskHeader: React.FC<TaskHeaderProps> = ({
  header,
  onPause,
  onResume,
  onArchive,
  onUnarchive,
  onMerge,
  onOpenTerminal,
  onCopyPath,
}) => (
  <div data-testid="task-header" data-badge={header.badge} style={{ padding: "6px 10px", borderBottom: `1px solid ${colors.border}` }}>
    <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
      <span data-testid="task-header-title" style={{ fontSize: 13, fontWeight: "bold" }}>
        {header.displayTitle}
      </span>
      <span
        data-testid="task-header-badge"
        data-badge={header.badge}
        style={{ fontSize: 10, color: toneColor(header.badgeTone), border: `1px solid ${toneColor(header.badgeTone)}`, borderRadius: 8, padding: "0 6px" }}
      >
        {header.badgeLabel}
      </span>
      <span data-testid="task-header-state" style={{ fontSize: 10, color: colors.muted }}>
        {header.state}
      </span>
    </div>
    {header.archivedReadOnly ? (
      <div data-testid="archived-readonly-banner" style={{ fontSize: 10, color: colors.warning, marginTop: 3 }}>
        Archived task — read-only. Files and branches are kept; unarchive only after the worktree/branch preflight passes.
      </div>
    ) : null}
    <div style={{ fontSize: 10, fontFamily: monoFont, marginTop: 4, lineHeight: 1.45 }}>
      <div data-testid="task-header-branch">branch: {header.branchName}</div>
      <div data-testid="task-header-base-commit" style={{ wordBreak: "break-all" }}>base commit: {header.baseCommit}</div>
      <div data-testid="task-header-worktree-path" style={{ wordBreak: "break-all" }}>worktree: {header.worktreePath}</div>
      <div data-testid="task-header-current-run">
        current run:{" "}
        {header.currentRun === null
          ? "none"
          : `${header.currentRun.runId} (${header.currentRun.phase})`}
      </div>
    </div>
    <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 2 }}>
      <Button
        label="Pause"
        testId="task-action-pause"
        disabled={!header.actions.pause.enabled}
        title={header.actions.pause.reason ?? "Pause this idle task's sidecar"}
        onClick={onPause}
      />
      <Button
        label="Resume"
        testId="task-action-resume"
        disabled={!header.actions.resume.enabled}
        title={header.actions.resume.reason ?? "Resume / activate this task"}
        onClick={onResume}
      />
      <Button
        label="Archive"
        testId="task-action-archive"
        disabled={!header.actions.archive.enabled}
        title={header.actions.archive.reason ?? "Archive this task (keeps all files and branches)"}
        onClick={onArchive}
      />
      {header.state === "archived" ? (
        <Button
          label="Unarchive"
          testId="task-action-unarchive"
          disabled={!header.actions.unarchive.enabled}
          title={header.actions.unarchive.reason ?? "Unarchive this task"}
          onClick={onUnarchive}
        />
      ) : null}
      <Button
        label="Merge task branch"
        primary
        testId="task-action-merge"
        disabled={!header.actions.merge.enabled}
        title={header.actions.merge.reason ?? "Merge this task branch fast-forward only"}
        onClick={onMerge}
      />
      <Button
        label="Open terminal in worktree"
        testId="task-action-open-terminal"
        disabled={!header.actions.openTerminal.enabled}
        title={header.actions.openTerminal.reason ?? "Open the human terminal in this worktree"}
        onClick={onOpenTerminal}
      />
      <Button
        label="Copy worktree path"
        testId="copy-worktree-path"
        disabled={!header.actions.copyPath.enabled}
        title={header.actions.copyPath.reason ?? header.worktreePath}
        onClick={onCopyPath}
      />
    </div>
  </div>
);

// ---------------------------------------------------------------------------
// Anomaly / bound-full / merge / terminal panels
// ---------------------------------------------------------------------------

export interface AnomalyPanelProps {
  view: AnomalyPanelView;
  onCopyPath: () => void;
  onOpenTerminal: () => void;
}

export const AnomalyPanel: React.FC<AnomalyPanelProps> = ({
  view,
  onCopyPath,
  onOpenTerminal,
}) => {
  if (!view.visible) return null;
  return (
    <div
      data-testid="anomaly-panel"
      data-unavailable={String(view.unavailable)}
      style={{
        margin: "6px 0",
        padding: "6px 8px",
        border: `1px solid ${view.unavailable ? colors.danger : colors.warning}`,
        borderRadius: 4,
        background: colors.background,
      }}
    >
      <div style={{ fontSize: 11, fontWeight: "bold", color: view.unavailable ? colors.danger : colors.warning }}>
        {view.unavailable ? "Task unavailable" : "Task anomaly"}
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>{view.explanation}</div>
      {view.anomalies.map(anomaly => (
        <div key={anomaly.condition} data-testid={`anomaly-${anomaly.condition}`} style={{ marginTop: 4 }}>
          <div style={{ fontSize: 11, color: anomaly.severity === "error" ? colors.danger : colors.warning }}>
            {anomaly.title}
          </div>
          <div style={{ fontSize: 10, color: colors.muted }}>{anomaly.detail}</div>
        </div>
      ))}
      <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont, marginTop: 4, wordBreak: "break-all" }}>
        {view.worktreePath}
      </div>
      <div style={{ marginTop: 4 }}>
        <Button
          label="Copy worktree path"
          testId="anomaly-copy-path"
          disabled={!view.copyPathEnabled}
          onClick={onCopyPath}
        />
        <Button
          label="Open terminal in worktree"
          testId="anomaly-open-terminal"
          disabled={!view.terminalEnabled}
          onClick={onOpenTerminal}
        />
      </div>
    </div>
  );
};

export interface TaskBoundProps {
  view: TaskBoundView;
  onPauseTask?: (taskId: string) => void;
  pauseSupported?: boolean;
}

export const BoundFullBanner: React.FC<TaskBoundProps> = ({
  view,
  onPauseTask,
  pauseSupported,
}) => {
  if (!view.full) return null;
  return (
    <div
      data-testid="bound-full-banner"
      style={{
        margin: "4px 8px",
        padding: "6px 8px",
        border: `1px solid ${colors.warning}`,
        borderRadius: 4,
        color: colors.warning,
        fontSize: 11,
      }}
    >
      <div style={{ fontWeight: "bold" }}>Live sidecar limit reached ({view.liveSidecars}/{view.maxLiveSidecars})</div>
      <div style={{ fontSize: 10, color: colors.foreground, marginTop: 2 }}>{view.message}</div>
      {view.pausableIdleTasks.length > 0 ? (
        <div data-testid="pausable-idle-tasks" style={{ marginTop: 4 }}>
          <div style={{ fontSize: 10, color: colors.muted }}>Idle tasks that can be paused:</div>
          {view.pausableIdleTasks.map(task => (
            <div key={task.taskId} data-testid={`pausable-task-${task.taskId}`} style={{ display: "flex", alignItems: "center", gap: 4, marginTop: 2 }}>
              <span style={{ fontSize: 10 }}>{task.displayTitle}</span>
              {onPauseTask !== undefined && pauseSupported !== false ? (
                <Button
                  label="Pause"
                  testId={`pause-idle-${task.taskId}`}
                  onClick={() => onPauseTask(task.taskId)}
                />
              ) : (
                <span style={{ fontSize: 9, color: colors.muted }}>
                  Pause requires host support not present in this build.
                </span>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {view.busyTasks.length > 0 ? (
        <div data-testid="busy-live-tasks" style={{ marginTop: 3, fontSize: 10, color: colors.muted }}>
          Not idle (cannot be paused): {view.busyTasks.map(task => task.displayTitle).join(", ")}
        </div>
      ) : null}
    </div>
  );
};

export interface MergePanelProps {
  view: MergePanelView;
  onOpenConfirm: () => void;
  onOpenTerminal: () => void;
}

export const MergePanel: React.FC<MergePanelProps> = ({
  view,
  onOpenConfirm,
  onOpenTerminal,
}) => (
  <div
    data-testid="merge-panel"
    data-status={view.status}
    data-ready={String(view.ready)}
    style={{
      margin: "6px 0",
      padding: "6px 8px",
      border: `1px solid ${view.ready ? colors.success : view.status === "manual_merge_required" ? colors.warning : colors.border}`,
      borderRadius: 4,
      background: colors.background,
    }}
  >
    <div style={{ fontSize: 11, fontWeight: "bold" }}>
      Merge {view.taskBranch} into {view.baseBranch ?? "project base branch"}
    </div>
    {view.ready ? (
      <div data-testid="merge-ready" style={{ marginTop: 4 }}>
        <div style={{ fontSize: 10, color: colors.success }}>
          Ready for a fast-forward-only merge.
        </div>
        <div style={{ fontSize: 10, fontFamily: monoFont, wordBreak: "break-all", marginTop: 2 }}>
          <div data-testid="merge-base-head">base head: {view.baseHead}</div>
          <div data-testid="merge-task-head">task head: {view.taskHead}</div>
        </div>
        <div style={{ marginTop: 4 }}>
          <Button
            label="Merge task branch…"
            primary
            testId="merge-open-confirm"
            disabled={!view.canOpenConfirm}
            onClick={onOpenConfirm}
          />
        </div>
      </div>
    ) : (
      <div data-testid="merge-blockers" style={{ marginTop: 4 }}>
        {view.blockers.map(blocker => (
          <div key={blocker.reason} data-testid={`merge-blocker-${blocker.reason}`} style={{ marginTop: 3 }}>
            <div style={{ fontSize: 11, color: colors.danger }}>{blocker.title}</div>
            <div style={{ fontSize: 10, color: colors.muted }}>{blocker.explanation}</div>
            {blocker.detail ? <div style={{ fontSize: 10, color: colors.muted }}>{blocker.detail}</div> : null}
          </div>
        ))}
        {view.manualMergeExplanation ? (
          <div data-testid="manual-merge-explanation" style={{ fontSize: 10, color: colors.warning, marginTop: 4 }}>
            {view.manualMergeExplanation}
          </div>
        ) : null}
        {view.showTerminalEscape ? (
          <div style={{ marginTop: 4 }}>
            <Button
              label="Open terminal in worktree"
              testId="merge-terminal-escape"
              onClick={onOpenTerminal}
            />
          </div>
        ) : null}
      </div>
    )}
    <div data-testid="merge-notice" style={{ fontSize: 9, color: colors.muted, marginTop: 4 }}>
      {view.noForbiddenOperationsNotice}
    </div>
  </div>
);

export interface MergeConfirmDialogProps {
  view: MergeConfirmDialogView;
  onConfirm: () => void;
  onCancel: () => void;
}

export const MergeConfirmDialog: React.FC<MergeConfirmDialogProps> = ({
  view,
  onConfirm,
  onCancel,
}) => {
  if (!view.open) return null;
  return (
    <div
      data-testid="merge-confirm-dialog"
      role="dialog"
      aria-label="Confirm fast-forward merge"
      style={{
        border: `1px solid ${colors.accent}`,
        borderRadius: 4,
        padding: 10,
        margin: "6px 0",
        background: colors.background,
      }}
    >
      <div style={{ fontSize: 12, fontWeight: "bold" }}>Confirm fast-forward merge</div>
      <div data-testid="merge-confirm-target" style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
        {view.targetLine}
      </div>
      <div data-testid="merge-confirm-branches" style={{ fontSize: 10, fontFamily: monoFont, marginTop: 3 }}>
        base branch: {view.baseBranch} · task branch: {view.taskBranch} · task: {view.taskId}
      </div>
      <div style={{ marginTop: 5 }}>
        {view.headRows.map(row => (
          <div key={row.label} style={{ fontSize: 10, fontFamily: monoFont, wordBreak: "break-all", marginTop: 2 }}>
            <span style={{ color: colors.muted }}>{row.label}: </span>
            <span
              data-testid={
                row.label.startsWith("Project base head")
                  ? "merge-confirm-base-head"
                  : row.label.startsWith("Task head")
                    ? "merge-confirm-task-head"
                    : "merge-confirm-base-commit"
              }
            >
              {row.value}
            </span>
          </div>
        ))}
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 5 }}>{view.explanation}</div>
      <div style={{ fontSize: 9, color: colors.muted, marginTop: 3 }}>{view.noForbiddenOperationsNotice}</div>
      <div style={{ marginTop: 7 }}>
        <Button
          label={view.submitting ? "Merging…" : view.confirmLabel}
          primary
          testId="merge-confirm-submit"
          disabled={!view.canConfirm}
          onClick={onConfirm}
        />
        <Button label={view.cancelLabel} testId="merge-confirm-cancel" disabled={view.submitting} onClick={onCancel} />
      </div>
    </div>
  );
};

export interface MergeOutcomePanelProps {
  view: MergeOutcomeView;
  onOpenTerminal: () => void;
  onRefresh: () => void;
}

export const MergeOutcomePanel: React.FC<MergeOutcomePanelProps> = ({
  view,
  onOpenTerminal,
  onRefresh,
}) => (
  <div
    data-testid="merge-outcome"
    data-kind={view.kind}
    style={{
      margin: "6px 0",
      padding: "6px 8px",
      border: `1px solid ${view.kind === "fast_forwarded" || view.kind === "up_to_date" ? colors.success : view.kind === "manual_merge_required" ? colors.warning : colors.danger}`,
      borderRadius: 4,
    }}
  >
    <div style={{ fontSize: 11, fontWeight: "bold" }}>{view.title}</div>
    <div style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>{view.detail}</div>
    {view.mismatch ? (
      <div data-testid="merge-mismatch-heads" style={{ fontSize: 10, fontFamily: monoFont, wordBreak: "break-all", marginTop: 4 }}>
        <div>expected base: {view.mismatch.expectedBaseHead}</div>
        <div>actual base: {view.mismatch.actualBaseHead}</div>
        <div>expected task: {view.mismatch.expectedTaskHead}</div>
        <div>actual task: {view.mismatch.actualTaskHead}</div>
      </div>
    ) : null}
    {view.manualMerge ? (
      <div data-testid="merge-manual-heads" style={{ fontSize: 10, fontFamily: monoFont, wordBreak: "break-all", marginTop: 4 }}>
        <div>base head: {view.manualMerge.baseHead}</div>
        <div>task head: {view.manualMerge.taskHead}</div>
        <div>reason: {view.manualMerge.reason}</div>
      </div>
    ) : null}
    {view.showTerminalEscape ? (
      <div style={{ marginTop: 4 }}>
        <Button
          label="Open terminal in worktree"
          testId="merge-outcome-terminal"
          onClick={onOpenTerminal}
        />
      </div>
    ) : null}
    {view.canRetryAfterRefresh ? (
      <div style={{ marginTop: 4 }}>
        <Button label="Refresh task state" testId="merge-outcome-refresh" onClick={onRefresh} />
      </div>
    ) : null}
  </div>
);

// ---------------------------------------------------------------------------
// Approval / unresolved cards (task-scoped)
// ---------------------------------------------------------------------------

export interface ApprovalCardProps {
  approval: ApprovalCardView;
  taskId: string;
  onDecide: (approval: ApprovalCardView, decision: "approve" | "deny") => void;
}

export const MultiTaskApprovalCard: React.FC<ApprovalCardProps> = ({
  approval,
  taskId,
  onDecide,
}) => (
  <div
    data-testid={`mt-approval-${taskId}-${approval.toolCallId}`}
    data-task-id={approval.taskId}
    data-bound={String(approval.bound)}
    style={{
      border: `1px solid ${colors.warning}`,
      borderRadius: 4,
      padding: 8,
      margin: "8px 0",
      background: colors.panel,
    }}
  >
    <div style={{ fontSize: 12, fontWeight: "bold", color: colors.warning }}>
      Approval required — {approval.toolName} {approval.targetPath}
    </div>
    <div style={{ fontSize: 11, margin: "4px 0" }}>{approval.summary}</div>
    <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}>
      <div data-testid="approval-task-id">task: {approval.taskId}</div>
      <div data-testid="approval-tool-call-id">toolCallId: {approval.toolCallId}</div>
      <div data-testid="approval-proposal-hash">proposal: {approval.proposalHash}</div>
      <div data-testid="approval-base-hash">base: {approval.baseContentHash ?? "none"}</div>
    </div>
    <div style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
      Bound to this task, tool call, proposal hash, and base content hash. A changed proposal or base invalidates this card.
    </div>
    {approval.mismatchReason ? (
      <div data-testid="approval-mismatch" style={{ fontSize: 10, color: colors.danger, marginTop: 3 }}>
        {approval.mismatchReason}
      </div>
    ) : null}
    <div style={{ marginTop: 6 }}>
      <Button
        label="Approve"
        primary
        testId={`mt-approve-${taskId}-${approval.toolCallId}`}
        disabled={!approval.canDecide}
        title={approval.disabledReason ?? undefined}
        onClick={() => onDecide(approval, "approve")}
      />
      <Button
        label="Deny"
        danger
        testId={`mt-deny-${taskId}-${approval.toolCallId}`}
        disabled={!approval.canDecide}
        title={approval.disabledReason ?? undefined}
        onClick={() => onDecide(approval, "deny")}
      />
    </div>
  </div>
);

export interface UnresolvedCardProps {
  unresolved: UnresolvedCardView;
  taskId: string;
  onResolve: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
  onOpenReview: (taskId: string, toolCallId: string) => void;
}

export const MultiTaskUnresolvedCard: React.FC<UnresolvedCardProps> = ({
  unresolved,
  taskId,
  onResolve,
  onOpenReview,
}) => {
  const [note, setNote] = React.useState("");
  return (
    <div
      data-testid={`mt-unresolved-${taskId}-${unresolved.toolCallId}`}
      data-task-id={unresolved.taskId}
      style={{
        border: `1px solid ${colors.danger}`,
        background: "rgba(244, 135, 113, 0.08)",
        borderRadius: 4,
        padding: 8,
        margin: "8px 0",
      }}
    >
      <div style={{ fontSize: 12, fontWeight: "bold", color: colors.danger }}>
        Unresolved side effect — {unresolved.toolName ?? "tool"} {unresolved.targetPath}
      </div>
      <div style={{ fontSize: 11, margin: "4px 0" }}>
        The runtime durably started this mutation but has no terminal outcome ({unresolved.reason}). It does not know whether the write/edit reached the file.
      </div>
      <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}>
        <div>task: {unresolved.taskId}</div>
        <div>toolCallId: {unresolved.toolCallId} · run: {unresolved.runId}</div>
        <div>base: {unresolved.evidence.baseContentHash ?? "none"}</div>
        <div>planned post: {unresolved.evidence.plannedPostContentHash ?? "none"}</div>
        <div>observed: {unresolved.evidence.observedContentHash ?? "unreadable/missing"}</div>
        <div>pre-image ref: {unresolved.evidence.preImageRef ?? "none"}</div>
        <div>temp file present: {String(unresolved.evidence.tempPresent)}</div>
      </div>
      <div
        data-testid="mt-cancel-does-not-resolve"
        style={{ fontSize: 11, color: colors.warning, margin: "6px 0", fontWeight: "bold" }}
      >
        {unresolved.cancellationWording}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
        <input
          data-testid="mt-unresolved-note"
          value={note}
          onChange={event => setNote(event.target.value)}
          placeholder="Optional decision note"
          style={{
            flex: 1,
            minWidth: 140,
            background: colors.background,
            color: colors.foreground,
            border: `1px solid ${colors.border}`,
            padding: "3px 6px",
            fontSize: 11,
          }}
        />
        <Button
          label="I verified it was applied"
          testId={`mt-resolve-applied-${taskId}-${unresolved.toolCallId}`}
          disabled={!unresolved.canResolve}
          title={unresolved.disabledReason ?? undefined}
          onClick={() => onResolve(taskId, unresolved.toolCallId, "applied", note || null)}
        />
        <Button
          label="I verified it was not applied"
          danger
          testId={`mt-resolve-not-applied-${taskId}-${unresolved.toolCallId}`}
          disabled={!unresolved.canResolve}
          title={unresolved.disabledReason ?? undefined}
          onClick={() => onResolve(taskId, unresolved.toolCallId, "not_applied", note || null)}
        />
        <Button
          label="Review evidence"
          testId={`mt-review-${taskId}-${unresolved.toolCallId}`}
          disabled={!unresolved.canResolve}
          onClick={() => onOpenReview(taskId, unresolved.toolCallId)}
        />
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
        Reconciliation never re-executes the mutation. You are attesting which state the file is in; the runtime records a user decision with a decision id.
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// Task events (task-scoped only)
// ---------------------------------------------------------------------------

export interface PreviewContextChipProps {
  attachment: ContextAttachment;
}

/**
 * Transcript provenance chip for one validated context attachment. Shows only
 * allowlisted locator metadata/hashes/sizes; the optional page excerpt itself
 * is never rendered, only its presence/absence badge.
 */
export const PreviewContextChip: React.FC<PreviewContextChipProps> = ({ attachment }) => {
  const excerptPresent = attachment.excerpt !== undefined;
  const truncated =
    attachment.truncated.accessibleName ||
    attachment.truncated.visibleText ||
    attachment.truncated.snippet;
  return (
    <div
      data-testid={`preview-context-chip-${attachment.attachmentId}`}
      data-attachment-id={attachment.attachmentId}
      data-task-id={attachment.taskId}
      data-kind={attachment.kind}
      data-metadata-only={String(!excerptPresent)}
      style={{
        border: `1px solid ${colors.border}`,
        borderRadius: 3,
        padding: 4,
        margin: "3px 0",
        background: colors.panel,
      }}
    >
      <div
        style={{
          fontSize: 10,
          color: colors.foreground,
          fontFamily: monoFont,
          wordBreak: "break-all",
        }}
      >
        <span data-testid="preview-context-chip-selector">{attachment.selector}</span>
        {" · "}
        <span data-testid="preview-context-chip-url">{attachment.url}</span>
      </div>
      <div style={{ fontSize: 9, color: colors.muted }}>
        <span data-testid="preview-context-chip-strategy">
          {attachment.selectorStrategy}
        </span>
        {" · "}
        <span data-testid="preview-context-chip-tag-role">
          {attachment.tag}/role={attachment.role === null ? "none" : attachment.role}
        </span>
        {" · "}
        <span data-testid="preview-context-chip-captured-at">
          {attachment.capturedAt}
        </span>
      </div>
      <div data-testid="preview-context-chip-sizes" style={{ fontSize: 9, color: colors.muted }}>
        sizes: accessible name {attachment.sizes.accessibleNameBytes} B · visible text{" "}
        {attachment.sizes.visibleTextBytes} B · snippet {attachment.sizes.snippetBytes} B
      </div>
      <div
        data-testid="preview-context-chip-hashes"
        style={{ fontSize: 9, color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}
      >
        <div>accessibleNameSha256: {attachment.hashes.accessibleNameSha256}</div>
        <div>visibleTextSha256: {attachment.hashes.visibleTextSha256}</div>
        <div>snippetSha256: {attachment.hashes.snippetSha256}</div>
      </div>
      <div style={{ fontSize: 9, marginTop: 2 }}>
        {excerptPresent ? (
          <span
            data-testid="preview-context-chip-excerpt"
            data-excerpt="true"
            style={{ color: colors.success }}
          >
            excerpt attached
          </span>
        ) : (
          <span
            data-testid="preview-context-chip-metadata-only"
            data-excerpt="false"
            style={{ color: colors.muted }}
          >
            metadata only — excerpt not attached
          </span>
        )}
        {truncated ? (
          <span
            data-testid="preview-context-chip-truncated"
            style={{ color: colors.warning, marginLeft: 6 }}
          >
            truncated
          </span>
        ) : null}
        {attachment.redacted ? (
          <span
            data-testid="preview-context-chip-redacted"
            style={{ color: colors.warning, marginLeft: 6 }}
          >
            redacted
          </span>
        ) : null}
      </div>
    </div>
  );
};

export interface PreviewUserMessageProps {
  text: string;
  /** Envelope taskId; null means no block can be trusted provenance. */
  taskId: string | null;
}

/**
 * A user.message transcript row: valid context blocks are extracted into
 * metadata chips only when `attachment.taskId === taskId`; malformed/tampered
 * or task-mismatched blocks remain in the plain user text and are never
 * rendered as provenance. A validated block is rendered once (chip only).
 */
export const PreviewUserMessage: React.FC<PreviewUserMessageProps> = ({ text, taskId }) => {
  const parsed = parseContextAttachments(text, { expectedTaskId: taskId });
  return (
    <div data-testid="mt-user-message-content">
      {parsed.userText.length > 0 ? (
        <div
          data-testid="mt-user-message-text"
          style={{ color: colors.foreground, fontSize: 11, whiteSpace: "pre-wrap" }}
        >
          {parsed.userText}
        </div>
      ) : null}
      {parsed.attachments.length > 0 ? (
        <div
          data-testid="preview-context-chips"
          data-count={String(parsed.attachments.length)}
          style={{ marginTop: 4 }}
        >
          {parsed.attachments.map(attachment => (
            <PreviewContextChip key={attachment.attachmentId} attachment={attachment} />
          ))}
        </div>
      ) : null}
    </div>
  );
};

function eventToolCallId(event: EventEnvelope): string | null {
  if (!event.type.startsWith("tool.")) return null;
  const payload = event.payload as unknown as { toolCallId?: unknown } | null;
  return typeof payload?.toolCallId === "string" ? payload.toolCallId : null;
}

export const TaskEvents: React.FC<{
  events: readonly EventEnvelope[];
  commandTranscripts?: readonly CommandTranscriptView[];
  taskId?: string;
  busy?: boolean;
  archived?: boolean;
  onReconcile?: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
}> = ({ events, commandTranscripts, taskId, busy, archived, onReconcile }) => {
  const transcriptById = new Map<string, CommandTranscriptView>();
  for (const transcript of commandTranscripts ?? []) {
    transcriptById.set(transcript.toolCallId, transcript);
  }
  const rendered = new Set<string>();
  const renderCommand = (toolCallId: string): React.ReactNode => {
    const transcript = transcriptById.get(toolCallId);
    if (transcript === undefined) return null;
    rendered.add(toolCallId);
    return (
      <CommandTranscriptCard
        key={`command-${toolCallId}`}
        transcript={transcript}
        taskId={taskId ?? transcript.taskId}
        busy={busy}
        archived={archived}
        onReconcile={onReconcile ?? (() => undefined)}
      />
    );
  };
  return (
    <div data-testid="mt-transcript">
      {events.map(event => {
        const commandToolCallId = eventToolCallId(event);
        if (
          commandToolCallId !== null &&
          transcriptById.has(commandToolCallId) &&
          (event.type !== "tool.proposed" ||
            (event.payload as unknown as { toolName?: unknown }).toolName === "command")
        ) {
          if (rendered.has(commandToolCallId)) return null;
          return renderCommand(commandToolCallId);
        }
        if (
          event.type === "tool.proposed" &&
          (event.payload as unknown as { toolName?: unknown }).toolName === "command"
        ) {
          const proposedId = eventToolCallId(event);
          if (proposedId !== null && transcriptById.has(proposedId)) {
            if (rendered.has(proposedId)) return null;
            return renderCommand(proposedId);
          }
        }
        return (
          <div
            key={event.eventId}
            data-testid={`mt-event-${event.eventId}`}
            data-event-type={event.type}
            style={{ fontSize: 10, color: colors.muted, margin: "3px 0" }}
          >
            <span style={{ fontFamily: monoFont }}>
              #{event.seq} {event.type}
            </span>
            {event.type === "user.message" ? (
              <PreviewUserMessage text={event.payload.text} taskId={event.taskId} />
            ) : null}
            {event.type === "provider.message_completed" ? (
              <div style={{ color: colors.foreground, fontSize: 11, whiteSpace: "pre-wrap" }}>{event.payload.text}</div>
            ) : null}
            {event.type === "run.failed" ? (
              <span style={{ color: colors.danger }}> {event.payload.error.code}: {event.payload.error.message}</span>
            ) : null}
          </div>
        );
      })}
      {[...transcriptById.keys()]
        .filter(toolCallId => !rendered.has(toolCallId))
        .map(toolCallId => renderCommand(toolCallId))}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Detail + console composition
// ---------------------------------------------------------------------------

export type ComposeAttempt =
  | { ok: true; message: string; objective: string }
  | { ok: false; error: string };

/**
 * Optional preview integration supplied by the wired shell. When absent, the
 * Task detail renders exactly as before (no tabs, no preview panel, no chips).
 */
export interface PreviewConsoleIntegration {
  activeTab: "task" | "browser";
  onSelectTab: (tab: "task" | "browser") => void;
  panel: React.ReactNode;
  renderComposerStaging?: (taskId: string) => React.ReactNode;
  composeMessage?: (taskId: string, userText: string) => ComposeAttempt;
}

export interface RunComposerProps {
  detail: TaskDetailView;
  busy?: boolean;
  onStartRun: (taskId: string, message: string, objective?: string) => void;
  renderAttachmentChips?: () => React.ReactNode;
  composeMessage?: (userText: string) => ComposeAttempt;
  /** When supplied, the draft is controlled by the shell (per-task memory). */
  draft?: string;
  onDraftChange?: (text: string) => void;
}

export const RunComposer: React.FC<RunComposerProps> = ({
  detail,
  busy,
  onStartRun,
  renderAttachmentChips,
  composeMessage,
  draft,
  onDraftChange,
}) => {
  const [localMessage, setLocalMessage] = React.useState("");
  const [composeError, setComposeError] = React.useState<string | null>(null);
  const controlled = draft !== undefined;
  const message = controlled ? draft : localMessage;
  const setMessage = (next: string): void => {
    if (controlled) {
      onDraftChange?.(next);
    } else {
      setLocalMessage(next);
    }
  };
  const { task, startGate } = detail;
  const disabled = task.record.state === "archived" || detail.header.unavailable;
  return (
    <div data-testid="mt-run-composer" style={{ marginTop: 8 }}>
      {detail.bound.full ? (
        <div data-testid="mt-bound-at-task" style={{ fontSize: 10, color: colors.warning, marginBottom: 4 }}>
          {detail.bound.message}
        </div>
      ) : null}
      {!startGate.allowed && startGate.reason ? (
        <div data-testid="start-refusal" style={{ fontSize: 10, color: colors.warning, marginBottom: 4 }}>
          {startGate.reason}
        </div>
      ) : null}
      {renderAttachmentChips ? renderAttachmentChips() : null}
      {composeError !== null ? (
        <div data-testid="mt-compose-error" style={{ fontSize: 10, color: colors.danger, marginBottom: 4 }}>
          {composeError}
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 6, alignItems: "flex-end" }}>
        <textarea
          data-testid="mt-composer"
          value={message}
          onChange={event => {
            setMessage(event.target.value);
            setComposeError(null);
          }}
          rows={2}
          disabled={disabled}
          placeholder={
            disabled
              ? task.record.state === "archived"
                ? "Archived tasks are read-only"
                : "Task is unavailable"
              : startGate.allowed
                ? "Describe the change for this task…"
                : "Starting a run is currently refused"
          }
          style={{
            flex: 1,
            background: colors.background,
            color: colors.foreground,
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            padding: 4,
            fontFamily: uiFont,
            fontSize: 11,
          }}
        />
        <Button
          label={busy ? "Working…" : "Start run"}
          primary
          testId="mt-start-run"
          disabled={busy === true || disabled || !startGate.allowed || message.trim().length === 0}
          title={startGate.reason ?? undefined}
          onClick={() => {
            if (busy === true || disabled || !startGate.allowed || message.trim().length === 0) return;
            if (composeMessage) {
              const composed = composeMessage(message);
              if (!composed.ok) {
                setComposeError(composed.error);
                return;
              }
              setComposeError(null);
              onStartRun(task.record.taskId, composed.message, composed.objective);
              return;
            }
            setComposeError(null);
            onStartRun(task.record.taskId, message);
          }}
        />
      </div>
    </div>
  );
};

export interface TaskDetailProps {
  detail: TaskDetailView;
  busy?: boolean;
  onPause: (taskId: string) => void;
  onResume: (taskId: string) => void;
  onArchive: (taskId: string) => void;
  onUnarchive: (taskId: string) => void;
  onMergeOpen: (taskId: string) => void;
  onMergeConfirm: (taskId: string) => void;
  onMergeCancel: () => void;
  onMergeRefresh: () => void;
  onOpenTerminal: (taskId: string) => void;
  onCopyPath: (path: string) => void;
  onDecide: (taskId: string, approval: ApprovalCardView, decision: "approve" | "deny") => void;
  onDecideCommand?: (
    taskId: string,
    approval: CommandApprovalCardView,
    decision: "approve" | "deny",
  ) => void;
  onResolve: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
  onOpenReview: (taskId: string, toolCallId: string) => void;
  onStartRun: (taskId: string, message: string, objective?: string) => void;
  onDismissActionError: (taskId: string) => void;
  preview?: PreviewConsoleIntegration;
  composerDraft?: string;
  onComposerDraftChange?: (text: string) => void;
}

export const TaskDetail: React.FC<TaskDetailProps> = (props) => {
  const { detail, busy } = props;
  const taskId = detail.task.record.taskId;
  const browserTab = props.preview?.activeTab === "browser";
  return (
    <div
      data-testid="task-detail"
      data-task-id={taskId}
      style={{
        padding: "6px 10px 10px",
        ...(browserTab
          ? { display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }
          : {}),
      }}
    >
      {!browserTab ? (
        <TaskHeader
          header={detail.header}
          onPause={() => props.onPause(taskId)}
          onResume={() => props.onResume(taskId)}
          onArchive={() => props.onArchive(taskId)}
          onUnarchive={() => props.onUnarchive(taskId)}
          onMerge={() => props.onMergeOpen(taskId)}
          onOpenTerminal={() => props.onOpenTerminal(taskId)}
          onCopyPath={() => props.onCopyPath(detail.header.worktreePath)}
        />
      ) : null}
      {detail.actionError ? (
        <div
          data-testid="mt-task-error"
          style={{
            margin: "6px 0",
            padding: "5px 7px",
            border: `1px solid ${colors.danger}`,
            borderRadius: 3,
            color: colors.danger,
            fontSize: 11,
            whiteSpace: "pre-wrap",
          }}
        >
          {detail.actionError}
          <button
            type="button"
            data-testid="mt-dismiss-task-error"
            onClick={() => props.onDismissActionError(taskId)}
            style={{ marginLeft: 6, background: "transparent", border: "none", color: colors.muted, cursor: "pointer", fontSize: 10 }}
          >
            dismiss
          </button>
        </div>
      ) : null}
      {!browserTab ? (
        <AnomalyPanel
          view={detail.anomalyPanel}
          onCopyPath={() => props.onCopyPath(detail.header.worktreePath)}
          onOpenTerminal={() => props.onOpenTerminal(taskId)}
        />
      ) : null}
      {detail.snapshotMismatch ? (
        <div data-testid="snapshot-mismatch" style={{ fontSize: 10, color: colors.warning, marginTop: 4 }}>
          The loaded snapshot belongs to another task and is not displayed here.
        </div>
      ) : null}
      {props.preview ? (
        <PreviewTabs
          activeTab={props.preview.activeTab}
          onSelectTab={props.preview.onSelectTab}
        />
      ) : null}
      {props.preview && props.preview.activeTab === "browser" ? (
        <div
          data-testid="preview-tab-panel"
          style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}
        >
          {props.preview.panel}
        </div>
      ) : (
        <>
          <MergePanel
            view={detail.merge}
            onOpenConfirm={() => props.onMergeOpen(taskId)}
            onOpenTerminal={() => props.onOpenTerminal(taskId)}
          />
          {detail.mergeConfirmDialog ? (
            <MergeConfirmDialog
              view={detail.mergeConfirmDialog}
              onConfirm={() => props.onMergeConfirm(taskId)}
              onCancel={props.onMergeCancel}
            />
          ) : null}
          {detail.mergeOutcome ? (
            <MergeOutcomePanel
              view={detail.mergeOutcome}
              onOpenTerminal={() => props.onOpenTerminal(taskId)}
              onRefresh={props.onMergeRefresh}
            />
          ) : null}
          {(() => {
            const nonCommandUnresolved = detail.unresolved.filter(
              unresolved => unresolved.toolName !== "command",
            );
            return nonCommandUnresolved.length > 0 ? (
              <div data-testid="mt-unresolved-panel" data-task-id={taskId}>
                <div style={{ fontSize: 11, fontWeight: "bold", color: colors.danger, marginTop: 6 }}>
                  Task-scoped unresolved outcomes ({nonCommandUnresolved.length})
                </div>
                <div style={{ fontSize: 10, color: colors.muted }}>
                  These belong only to task {taskId}. They remain after a cancelled or terminal run and block new mutations until reconciled.
                </div>
                {nonCommandUnresolved.map(unresolved => (
                  <MultiTaskUnresolvedCard
                    key={unresolved.toolCallId}
                    unresolved={unresolved}
                    taskId={taskId}
                    onResolve={props.onResolve}
                    onOpenReview={props.onOpenReview}
                  />
                ))}
              </div>
            ) : null;
          })()}
          {detail.approvals.length > 0 ? (
            <div data-testid="mt-approvals" data-task-id={taskId}>
              {detail.approvals.map(approval => (
                <MultiTaskApprovalCard
                  key={approval.toolCallId}
                  approval={approval}
                  taskId={taskId}
                  onDecide={(item, decision) => props.onDecide(taskId, item, decision)}
                />
              ))}
            </div>
          ) : null}
          {detail.commandApprovals.length > 0 ? (
            <div data-testid="mt-command-approvals" data-task-id={taskId}>
              {detail.commandApprovals.map(approval => (
                <CommandApprovalCard
                  key={approval.toolCallId}
                  approval={approval}
                  taskId={taskId}
                  onDecide={(item, decision) => {
                    if (props.onDecideCommand !== undefined) {
                      props.onDecideCommand(taskId, item, decision);
                      return;
                    }
                    const pending = detail.snapshot?.pendingApprovals.find(
                      entry => entry.toolCallId === item.toolCallId,
                    );
                    props.onDecide(
                      taskId,
                      {
                        taskId,
                        toolCallId: item.toolCallId,
                        runId: pending?.runId ?? "",
                        toolName: "command",
                        targetPath: item.cwd,
                        proposalHash: item.proposalHash,
                        baseContentHash: null,
                        summary: `command (cwd: ${item.cwd}, timeoutMs: ${item.timeoutMs})`,
                        bound: true,
                        mismatchReason: null,
                        canDecide: item.canDecide,
                        disabledReason: item.disabledReason,
                      },
                      decision,
                    );
                  }}
                />
              ))}
            </div>
          ) : null}
          <div data-testid="mt-transcript-section" style={{ marginTop: 6, maxHeight: 340, overflowY: "auto" }}>
            {detail.events.length === 0 && detail.commandTranscripts.length === 0 ? (
              <div data-testid="mt-empty-events" style={{ fontSize: 11, color: colors.muted, padding: "6px 0" }}>
                No events for this task yet. Events are durable and branch-local to this task.
              </div>
            ) : (
              <TaskEvents
                events={detail.events}
                commandTranscripts={detail.commandTranscripts}
                taskId={taskId}
                busy={busy}
                archived={detail.archivedReadOnly}
                onReconcile={props.onResolve}
              />
            )}
          </div>
          <RunComposer
            detail={detail}
            busy={busy}
            onStartRun={props.onStartRun}
            renderAttachmentChips={
              props.preview?.renderComposerStaging
                ? () => props.preview!.renderComposerStaging!(taskId)
                : undefined
            }
            composeMessage={
              props.preview?.composeMessage
                ? text => props.preview!.composeMessage!(taskId, text)
                : undefined
            }
            draft={props.composerDraft}
            onDraftChange={props.onComposerDraftChange}
          />
        </>
      )}
    </div>
  );
};

export interface TaskNotificationToastProps {
  notifications: readonly TaskNotification[];
}

/**
 * Inline notification log for widget tests / transcript visibility. The wired
 * shell additionally emits each sanitized notification via Theia's
 * MessageService notification surface.
 */
export const TaskNotificationList: React.FC<TaskNotificationToastProps> = ({ notifications }) => (
  <div data-testid="mt-notifications">
    {notifications.map((notification, index) => (
      <div
        key={`${notification.taskId}-${notification.kind}-${index}`}
        data-testid={`mt-notification-${notification.kind}`}
        style={{ fontSize: 10, color: colors.muted }}
      >
        Task "{notification.title}" — {notification.kind}
      </div>
    ))}
  </div>
);

export interface TaskConsoleComponentProps {
  view: TaskConsoleView;
  createDialog: CreateTaskDialogView;
  busy?: boolean;
  pauseSupported?: boolean;
  notifications?: readonly TaskNotification[];
  onOpenProject?: () => void;
  onCreateTitleChange: (value: string) => void;
  onCreateSubmit: () => void;
  onCreateCancel: () => void;
  onSelectTask: (taskId: string) => void;
  onToggleArchived: () => void;
  onOpenCreate: () => void;
  onPauseTask: (taskId: string) => void;
  onResumeTask: (taskId: string) => void;
  onArchiveTask: (taskId: string) => void;
  onUnarchiveTask: (taskId: string) => void;
  onMergeOpen: (taskId: string) => void;
  onMergeConfirm: (taskId: string) => void;
  onMergeCancel: () => void;
  onMergeRefresh: () => void;
  onOpenTerminal: (taskId: string) => void;
  onCopyPath: (path: string) => void;
  onDecide: (taskId: string, approval: ApprovalCardView, decision: "approve" | "deny") => void;
  onDecideCommand?: (
    taskId: string,
    approval: CommandApprovalCardView,
    decision: "approve" | "deny",
  ) => void;
  onResolve: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
  onOpenReview: (taskId: string, toolCallId: string) => void;
  onStartRun: (taskId: string, message: string, objective?: string) => void;
  onDismissActionError: (taskId: string) => void;
  onDismissError: () => void;
  preview?: PreviewConsoleIntegration;
  composerDrafts?: Readonly<Record<string, string>>;
  onComposerDraftChange?: (taskId: string, text: string) => void;
}

export const TaskConsoleComponent: React.FC<TaskConsoleComponentProps> = (props) => {
  const { view, createDialog } = props;
  const browserTab = props.preview?.activeTab === "browser";
  return (
    <div
      data-testid="mt-console"
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        boxSizing: "border-box",
        color: colors.foreground,
        background: colors.panel,
        fontFamily: uiFont,
        fontSize: 12,
      }}
    >
      <div style={{ padding: "8px 10px 2px" }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ fontSize: 14, fontWeight: "bold" }}>Violette ADE</span>
          <span style={{ fontSize: 10, color: colors.muted, flex: 1 }}>
            multi-task · contract 2.0.0
          </span>
          {props.onOpenProject ? (
            <Button
              label={view.project ? "Change project" : "Open project"}
              primary
              testId="mt-open-project"
              onClick={props.onOpenProject}
            />
          ) : null}
        </div>
        <div
          data-testid="mt-project-path"
          style={{ fontSize: 10, color: colors.muted, marginTop: 3, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          title={view.project?.root}
        >
          {view.project === null
            ? "No project open"
            : `${view.project.root} · base branch ${view.project.baseBranch}`}
        </div>
        {view.connection ? (
          <div data-testid="mt-connection-status" style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
            runtime: {view.connection.status}
            {view.connection.pid ? ` (pid ${view.connection.pid})` : ""}
            {" · "}contract: {view.connection.contractVersion ?? "—"}
            {" · "}provider:{" "}
            {view.connection.provider.configured
              ? `${view.connection.provider.providerId ?? "configured"}/${view.connection.provider.model ?? "unknown"}`
              : "not configured"}
          </div>
        ) : null}
      </div>
      {view.error ? (
        <div
          data-testid="mt-error-banner"
          style={{
            margin: "2px 8px",
            padding: "5px 7px",
            border: `1px solid ${colors.danger}`,
            borderRadius: 3,
            color: colors.danger,
            fontSize: 11,
            whiteSpace: "pre-wrap",
          }}
        >
          {view.error}
          <button
            type="button"
            data-testid="mt-dismiss-error"
            onClick={props.onDismissError}
            style={{ marginLeft: 6, background: "transparent", border: "none", color: colors.muted, cursor: "pointer", fontSize: 10 }}
          >
            dismiss
          </button>
        </div>
      ) : null}
      {!browserTab && props.notifications !== undefined && props.notifications.length > 0 ? (
        <div
          data-testid="mt-notification-strip"
          style={{ margin: "2px 8px", padding: "4px 6px", border: `1px solid ${colors.border}`, borderRadius: 3 }}
        >
          <div style={{ fontSize: 9, color: colors.muted }}>Notifications (task title and category only)</div>
          <TaskNotificationList notifications={props.notifications} />
        </div>
      ) : null}
      <TaskSidebar
        view={view.sidebar}
        onSelectTask={props.onSelectTask}
        onToggleArchived={props.onToggleArchived}
        onCreateTask={props.onOpenCreate}
        compact={browserTab}
      />
      <CreateTaskDialog
        view={createDialog}
        onChangeTitle={props.onCreateTitleChange}
        onSubmit={props.onCreateSubmit}
        onCancel={props.onCreateCancel}
      />
      {browserTab ? null : (
        <BoundFullBanner
          view={view.bound}
          onPauseTask={props.onPauseTask}
          pauseSupported={props.pauseSupported}
        />
      )}
      {view.project === null ? (
        <div data-testid="mt-no-project" style={{ padding: 20, color: colors.muted, fontSize: 12 }}>
          <div style={{ color: colors.foreground, fontSize: 13, marginBottom: 6 }}>
            Open one local project to begin.
          </div>
          Each task gets an isolated Git worktree, branch, Canon branch, task-local storage, and sidecar.
          Runs continue in the background when you switch tasks.
        </div>
      ) : null}
      {view.project !== null && view.sidebar.emptyAll ? (
        <div data-testid="mt-empty-state" style={{ padding: 20, color: colors.muted, fontSize: 12 }}>
          No tasks for this project yet. Use "New task" to create one from the project branch head.
        </div>
      ) : null}
      {view.project !== null && !view.sidebar.emptyAll && view.selected === null ? (
        <div data-testid="mt-no-selection" style={{ padding: 16, color: colors.muted, fontSize: 12 }}>
          {view.selectionMissing
            ? "The selected task is not in the task list. Select another task."
            : "Select a task to view its branch, worktree, run, approvals, and merge state."}
        </div>
      ) : null}
      {view.selected !== null ? (
        <div
          style={
            props.preview?.activeTab === "browser"
              ? { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" }
              : { flex: 1, overflowY: "auto" }
          }
        >
          <TaskDetail
            detail={view.selected}
            busy={props.busy}
            onPause={props.onPauseTask}
            onResume={props.onResumeTask}
            onArchive={props.onArchiveTask}
            onUnarchive={props.onUnarchiveTask}
            onMergeOpen={props.onMergeOpen}
            onMergeConfirm={props.onMergeConfirm}
            onMergeCancel={props.onMergeCancel}
            onMergeRefresh={props.onMergeRefresh}
            onOpenTerminal={props.onOpenTerminal}
            onCopyPath={props.onCopyPath}
            onDecide={props.onDecide}
            onDecideCommand={props.onDecideCommand}
            onResolve={props.onResolve}
            onOpenReview={props.onOpenReview}
            onStartRun={props.onStartRun}
            onDismissActionError={props.onDismissActionError}
            preview={props.preview}
            composerDraft={props.composerDrafts?.[view.selected.task.record.taskId] ?? ""}
            onComposerDraftChange={
              props.onComposerDraftChange
                ? text =>
                    props.onComposerDraftChange!(view.selected!.task.record.taskId, text)
                : undefined
            }
          />
        </div>
      ) : null}
    </div>
  );
};

// Re-exported so test/consumers can type the dialog progress quickly.
export type { CreateTaskProgress };
