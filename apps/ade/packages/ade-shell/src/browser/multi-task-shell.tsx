/**
 * Theia-wired multi-task shell: subscribes to the controller, builds the pure
 * view models, and connects UI actions to the controller, Theia terminal and
 * review adapters.
 */
import * as React from "react";
import type { ApprovalCardView } from "../common/task-view-model";
import {
  buildCreateTaskDialogView,
  buildTaskConsoleView,
} from "../common/task-view-model";
import { TaskConsoleComponent } from "./task-widgets";
import type { MultiTaskUiService } from "./task-ui-service";
import type {
  TheiaEditorAdapter,
  TheiaTerminalAdapter,
} from "./theia-adapters";

export interface MultiTaskShellProps {
  service: MultiTaskUiService;
  terminal: TheiaTerminalAdapter;
  editor: TheiaEditorAdapter;
  onOpenProject: () => Promise<void>;
}

export const MultiTaskShell: React.FC<MultiTaskShellProps> = ({
  service,
  terminal,
  editor,
  onOpenProject,
}) => {
  const [, forceUpdate] = React.useState(0);
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [createTitle, setCreateTitle] = React.useState("");
  const [archivedExpanded, setArchivedExpanded] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const controller = service.controller;

  React.useEffect(() => {
    const bump = (): void => forceUpdate(value => value + 1);
    const serviceSub = service.onChange(bump);
    const controllerSub = controller?.onChange(bump);
    return () => {
      serviceSub.dispose();
      controllerSub?.dispose();
    };
  }, [service, controller]);

  React.useEffect(() => {
    if (controller === null) return undefined;
    const onFocusChange = (): void => {
      controller.setWindowFocused(typeof document === "undefined" ? true : document.hasFocus());
    };
    window.addEventListener("focus", onFocusChange);
    window.addEventListener("blur", onFocusChange);
    onFocusChange();
    return () => {
      window.removeEventListener("focus", onFocusChange);
      window.removeEventListener("blur", onFocusChange);
    };
  }, [controller]);

  if (controller === null || controller.mode !== "multi") return null;

  const state = controller.state;
  const view = buildTaskConsoleView(state, {
    snapshots: controller.snapshotLookup,
    archivedExpanded,
    limits: controller.limits,
    pauseSupported: controller.pauseSupported,
    busy,
    selectedActionError: controller.selectedActionError(),
    mergeFlow: controller.mergeFlow,
    error: controller.error,
  });
  const createDialog = buildCreateTaskDialogView({
    open: dialogOpen,
    title: createTitle,
    project: state?.project ?? null,
    baseHead: state?.baseHead ?? null,
    tasks: state?.tasks ?? [],
    limits: controller.limits,
    progress: controller.createProgress,
    busy: controller.createBusy || busy,
  });

  const run = async (operation: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await operation();
    } finally {
      setBusy(false);
    }
  };

  return (
    <TaskConsoleComponent
      view={view}
      createDialog={createDialog}
      busy={busy || controller.createBusy}
      pauseSupported={controller.pauseSupported}
      notifications={controller.notificationLog.map(record => record.notification)}
      onOpenProject={() => {
        void run(async () => {
          await onOpenProject();
        });
      }}
      onCreateTitleChange={value => setCreateTitle(value)}
      onCreateSubmit={() => {
        void controller.createTask(createTitle);
      }}
      onCreateCancel={() => {
        if (controller.createBusy) return;
        setDialogOpen(false);
        setCreateTitle("");
        controller.resetCreateProgress();
      }}
      onSelectTask={taskId => {
        void controller.selectTask(taskId);
      }}
      onToggleArchived={() => setArchivedExpanded(value => !value)}
      onOpenCreate={() => {
        controller.resetCreateProgress();
        setCreateTitle("");
        setDialogOpen(true);
      }}
      onPauseTask={taskId => {
        void run(() => controller.pauseTask(taskId));
      }}
      onResumeTask={taskId => {
        void run(() => controller.resumeTask(taskId));
      }}
      onArchiveTask={taskId => {
        void run(() => controller.archiveTask(taskId));
      }}
      onUnarchiveTask={taskId => {
        void run(() => controller.unarchiveTask(taskId));
      }}
      onMergeOpen={taskId => {
        controller.openMergeDialog(taskId);
      }}
      onMergeConfirm={taskId => {
        void run(() => controller.confirmMerge(taskId));
      }}
      onMergeCancel={() => controller.cancelMergeDialog()}
      onMergeRefresh={() => {
        void run(async () => {
          controller.resetMergeFlow();
          await controller.refresh();
        });
      }}
      onOpenTerminal={taskId => {
        void (async () => {
          const result = await controller.openTerminalInWorktree(taskId);
          if (result !== null && result.opened) {
            try {
              await terminal.openTerminalAt(result.worktreePath, `Task ${taskId}`);
            } catch (error) {
              console.error("[novaade-shell] failed to open task terminal", error);
            }
          }
        })();
      }}
      onCopyPath={path => {
        void copyText(path);
      }}
      onDecide={(taskId, approval, decision) => {
        void run(() =>
          controller.decideTool(taskId, approval, decision, null),
        );
      }}
      onResolve={(taskId, toolCallId, resolution, note) => {
        void run(() =>
          controller.reconcileTool(taskId, {
            toolCallId,
            resolution,
            decisionId: makeDecisionId(),
            note,
          }),
        );
      }}
      onOpenReview={(taskId, toolCallId) => {
        void (async () => {
          try {
            const document = await controller.getReview(taskId, toolCallId);
            const opened = await editor.openReviewDiff(document);
            if (!opened) throw new Error(document.note);
          } catch (error) {
            console.error("[novaade-shell] task review failed", error);
          }
        })();
      }}
      onStartRun={(taskId, message) => {
        void run(() => controller.startRun(taskId, message, message));
      }}
      onDismissActionError={taskId => controller.clearTaskError(taskId)}
      onDismissError={() => controller.clearError()}
    />
  );
};

async function copyText(text: string): Promise<void> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  } catch (error) {
    console.error("[novaade-shell] copy failed", error);
  }
}

function makeDecisionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `decision-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
