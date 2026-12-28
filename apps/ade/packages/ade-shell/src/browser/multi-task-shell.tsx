/**
 * Theia-wired multi-task shell: subscribes to the controller, builds the pure
 * view models, and connects UI actions to the controller, Theia terminal and
 * review adapters. The task-scoped Browser tab and composer attachment
 * staging are hosted here over the dedicated preview preload bridge.
 */
import * as React from "react";
import type { ApprovalCardView } from "../common/task-view-model";
import {
  buildCreateTaskDialogView,
  buildTaskConsoleView,
} from "../common/task-view-model";
import { TaskConsoleComponent, type PreviewConsoleIntegration } from "./task-widgets";
import type { MultiTaskUiService } from "./task-ui-service";
import {
  PreviewUiController,
  type PreviewComposeResult,
} from "./preview/controller";
import {
  buildComposerStagingView,
  buildPreviewPanelView,
} from "./preview/view-model";
import {
  PreviewComposerStaging,
  PreviewPanel,
} from "./preview/preview-widgets";
import { PreviewSurfaceHost } from "./preview/surface";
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
  const [tabByTask, setTabByTask] = React.useState<Record<string, "task" | "browser">>({});
  // Per-task composer drafts are session-only window memory (never persisted);
  // switching tasks or tabs must not discard unsent text.
  const [composerDrafts, setComposerDrafts] = React.useState<Record<string, string>>({});
  const controller = service.controller;

  // One preview controller per mounted shell/window; it listens to the app
  // preload bridge's task-scoped events and owns all preview UI state.
  const previewRef = React.useRef<PreviewUiController | null>(null);
  if (previewRef.current === null) {
    previewRef.current = new PreviewUiController({ bridge: service.previewBridge });
  }
  const preview = previewRef.current;

  const selectedTaskId =
    controller !== null && controller.mode === "multi" ? controller.selectedTaskId : null;
  const selectedTaskSummary =
    controller?.state?.tasks.find(task => task.record.taskId === selectedTaskId) ?? null;
  const selectedArchived = selectedTaskSummary?.record.state === "archived";

  React.useEffect(() => {
    const bump = (): void => forceUpdate(value => value + 1);
    const serviceSub = service.onChange(bump);
    const controllerSub = controller?.onChange(bump);
    const previewSub = preview.onChange(bump);
    return () => {
      serviceSub.dispose();
      controllerSub?.dispose();
      previewSub.dispose();
    };
  }, [service, controller, preview]);

  React.useEffect(() => {
    preview.setSelectedTask(selectedTaskId);
  }, [preview, selectedTaskId]);

  React.useEffect(() => {
    if (selectedTaskId !== null) {
      preview.setTaskArchived(selectedTaskId, selectedArchived);
    }
  }, [preview, selectedTaskId, selectedArchived]);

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

  const selectedSnapshotForCommands =
    controller !== null && controller.mode === "multi" && selectedTaskId !== null
      ? controller.snapshotFor(selectedTaskId)
      : null;
  const commandSeq = selectedSnapshotForCommands?.lastSeq ?? -1;
  const commandToolsSignature =
    selectedSnapshotForCommands === null
      ? ""
      : Object.values(selectedSnapshotForCommands.tools)
          .filter(tool => tool.toolName === "command")
          .map(
            tool =>
              `${tool.toolCallId}:${tool.phase}:${tool.proposalHash}:${tool.proposalRef ?? ""}`,
          )
          .join("|");

  // Load verified local proposal detail and bounded output excerpts through the
  // trusted backend port for the selected task only. Both helpers dedupe and
  // never send a taskId; the backend scopes reads to the session's selection.
  React.useEffect(() => {
    if (controller === null || controller.mode !== "multi" || selectedTaskId === null) return;
    const snapshot = controller.snapshotFor(selectedTaskId);
    if (snapshot === null) return;
    for (const tool of Object.values(snapshot.tools)) {
      if (tool.toolName !== "command") continue;
      void controller.ensureCommandProposal(selectedTaskId, tool);
      if (
        tool.phase === "succeeded" ||
        tool.phase === "failed" ||
        tool.phase === "outcome_unknown" ||
        tool.phase === "reconciled"
      ) {
        void controller.ensureCommandOutput(selectedTaskId, tool.toolCallId);
      }
    }
  }, [controller, selectedTaskId, commandSeq, commandToolsSignature]);

  if (controller === null || controller.mode !== "multi") return null;

  const state = controller.state;
  const commandLookup = {
    proposal: (taskId: string, toolCallId: string, proposalHash: string) =>
      controller.commandProposalState(taskId, toolCallId, proposalHash),
    output: (taskId: string, toolCallId: string) =>
      controller.commandOutputState(taskId, toolCallId),
  };
  const platform =
    state?.connection.platform ??
    selectedTaskSummary?.runtime.connection.platform ??
    (typeof navigator !== "undefined" && typeof navigator.platform === "string"
      ? navigator.platform
      : null);
  const view = buildTaskConsoleView(state, {
    snapshots: controller.snapshotLookup,
    archivedExpanded,
    limits: controller.limits,
    pauseSupported: controller.pauseSupported,
    busy,
    selectedActionError: controller.selectedActionError(),
    mergeFlow: controller.mergeFlow,
    error: controller.error,
    commands: commandLookup,
    platform,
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

  const activeTab: "task" | "browser" = selectedTaskId
    ? (tabByTask[selectedTaskId] ?? "task")
    : "task";
  const setActiveTabFor = (taskId: string, tab: "task" | "browser"): void => {
    setTabByTask(previous => ({ ...previous, [taskId]: tab }));
  };

  let previewIntegration: PreviewConsoleIntegration | undefined;
  if (selectedTaskId !== null) {
    const taskId = selectedTaskId;
    const panelView = buildPreviewPanelView(
      taskId,
      preview.getTaskUiState(taskId),
      {
        bridgeAvailable: preview.bridgeAvailable,
        maxAttachments: preview.maxAttachments,
      },
    );
    const previewPanel = (
      <PreviewPanel
        key={taskId}
        view={panelView}
        surface={
          <PreviewSurfaceHost
            controller={preview}
            taskId={taskId}
            visible={activeTab === "browser"}
          />
        }
        onGo={input => {
          void preview.openInput(taskId, input);
        }}
        onReload={() => {
          void preview.reload(taskId);
        }}
        onStop={() => {
          void preview.stop(taskId);
        }}
        onBack={() => {
          void preview.back(taskId);
        }}
        onForward={() => {
          void preview.forward(taskId);
        }}
        onDevice={device => {
          void preview.setDevice(taskId, device);
        }}
        onTogglePicker={() => {
          void preview.togglePicker(taskId);
        }}
        onOpenExternal={() => {
          void preview.openExternal(taskId);
        }}
        onAllowOrigin={origin => {
          void preview.allowExternalOrigin(taskId, origin);
        }}
        onCancelOptIn={() => preview.dismissOptIn(taskId)}
        onRevokeOrigin={origin => {
          void preview.revokeExternalOrigin(taskId, origin);
        }}
        onSetSelectionMetadataOnly={metadataOnly =>
          preview.setSelectionMetadataOnly(taskId, metadataOnly)
        }
        onAddToMessage={() => {
          preview.addSelectionToMessage(taskId);
        }}
        onDismissSelection={() => preview.dismissSelection(taskId)}
        onDismissError={() => preview.clearError(taskId)}
        onDismissStagingError={() => preview.clearError(taskId)}
        onOpenTaskTab={() => setActiveTabFor(taskId, "task")}
      />
    );
    previewIntegration = {
      activeTab,
      onSelectTab: tab => {
        // Switching to the Browser tab closes any open create-task dialog so
        // the preview surface is not pushed below the fold by the dialog.
        if (tab === "browser") setDialogOpen(false);
        setActiveTabFor(taskId, tab);
      },
      panel: previewPanel,
      renderComposerStaging: composerTaskId => {
        if (composerTaskId !== taskId) return null;
        const stagingView = buildComposerStagingView(
          composerTaskId,
          preview.getTaskUiState(composerTaskId),
          { maxAttachments: preview.maxAttachments },
        );
        return (
          <PreviewComposerStaging
            view={stagingView}
            onRemove={attachmentId =>
              preview.removeChip(composerTaskId, attachmentId)
            }
            onSetMetadataOnly={(attachmentId, metadataOnly) =>
              preview.setChipMetadataOnly(composerTaskId, attachmentId, metadataOnly)
            }
            onDismissError={() => preview.clearError(composerTaskId)}
          />
        );
      },
      composeMessage: (composerTaskId, userText) => {
        const result: PreviewComposeResult = preview.composeForSend(
          composerTaskId,
          userText,
        );
        if (!result.ok) return { ok: false, error: result.error };
        return {
          ok: true,
          message: result.composed.message,
          objective: result.composed.objective,
        };
      },
    };
  }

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
              console.error("[violette-shell] failed to open task terminal", error);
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
      onDecideCommand={(taskId, approval, decision) => {
        void run(() =>
          controller.decideCommandTool(taskId, approval, decision, null),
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
            console.error("[violette-shell] task review failed", error);
          }
        })();
      }}
      onStartRun={(taskId, message, objective) => {
        void run(() => controller.startRun(taskId, objective ?? message, message));
      }}
      onDismissActionError={taskId => controller.clearTaskError(taskId)}
      onDismissError={() => controller.clearError()}
      preview={previewIntegration}
      composerDrafts={composerDrafts}
      onComposerDraftChange={(taskId, text) =>
        setComposerDrafts(previous => ({ ...previous, [taskId]: text }))
      }
    />
  );
};

async function copyText(text: string): Promise<void> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
    }
  } catch (error) {
    console.error("[violette-shell] copy failed", error);
  }
}

function makeDecisionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `decision-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}
