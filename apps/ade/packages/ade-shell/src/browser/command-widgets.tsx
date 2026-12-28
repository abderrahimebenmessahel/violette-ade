/**
 * Presentational command-tool widgets (contract 2.1.0).
 *
 * These components import only React and shell/common types; they render view
 * models from `common/command-view-model` and call callbacks. The exact command
 * is rendered as plain React text inside a scrollable monospace block (no HTML,
 * no markdown, no truncation, no ellipsis). Output excerpts are already
 * redacted and bounded by the trusted backend.
 */
import * as React from "react";
import {
  COMMAND_NO_AUTO_RETRY_WORDING,
  COMMAND_RECONCILIATION_ACTIONS,
  COMMAND_RECONCILIATION_HASH_WORDING,
  COMMAND_RECONCILIATION_WORDING,
  commandShellInvocation,
  type CommandApprovalCardView,
  type CommandBadge,
  type CommandReconciliationView,
  type CommandTranscriptView,
} from "../common/command-view-model";

const colors = {
  background: "var(--theia-editor-background, #1e1e1e)",
  panel: "var(--theia-sideBar-background, #252526)",
  foreground: "var(--theia-foreground, #cccccc)",
  muted: "var(--theia-descriptionForeground, #9d9d9d)",
  border: "var(--theia-panel-border, #3c3c3c)",
  accent: "var(--theia-focusBorder, #007fd4)",
  button: "var(--theia-button-background, #0e639c)",
  danger: "var(--theia-errorForeground, #f48771)",
  success: "var(--theia-testing-iconPassed, #73c991)",
  warning: "var(--theia-editorWarning-foreground, #cca700)",
};

const uiFont = "var(--theia-ui-font-family, sans-serif)";
const monoFont = "var(--theia-code-font-family, monospace)";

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

const badgeLabel = (badge: CommandBadge): string => {
  switch (badge) {
    case "timed_out":
      return "timed out";
    case "outcome_unknown":
      return "outcome unknown";
    case "projection_truncated":
      return "projection truncated";
    default:
      return badge;
  }
};

export interface CommandApprovalCardProps {
  approval: CommandApprovalCardView;
  taskId: string;
  onDecide: (approval: CommandApprovalCardView, decision: "approve" | "deny") => void;
}

/**
 * The trusted command approval card. Shows the exact single-line command
 * verbatim from the verified local blob, cwd + resolved path, shell, timeout,
 * risk notice, proposal hash, `base: not applicable`, and Approve/Deny.
 * Missing/mismatched blobs disable Approve with the typed code; there is no
 * policy/allow/remember/retry/terminal action.
 */
export const CommandApprovalCard: React.FC<CommandApprovalCardProps> = ({
  approval,
  taskId,
  onDecide,
}) => {
  const prefix = `mt-command`;
  const verified = approval.proposalIntegrity === "verified" && !approval.loading;
  const canDeny = approval.canDeny ?? approval.canDecide;
  return (
    <div
      data-testid={`mt-approval-${taskId}-${approval.toolCallId}`}
      data-task-id={approval.taskId}
      data-tool-name="command"
      data-proposal-integrity={approval.proposalIntegrity}
      data-proposal-hash={approval.proposalHash}
      style={{
        border: `1px solid ${colors.warning}`,
        borderRadius: 4,
        padding: 8,
        margin: "8px 0",
        background: colors.panel,
      }}
    >
      <div style={{ fontSize: 12, fontWeight: "bold", color: colors.warning }}>
        Approval required — command
      </div>
      {approval.summary ? (
        <div
          data-testid={`${prefix}-summary-${taskId}-${approval.toolCallId}`}
          style={{ fontSize: 11, margin: "4px 0", color: colors.foreground }}
        >
          {approval.summary}
        </div>
      ) : null}
      <div
        data-testid={`${prefix}-approval-${taskId}-${approval.toolCallId}`}
        data-tool-name="command"
        data-proposal-integrity={approval.proposalIntegrity}
      >
        {approval.loading === true ? (
          <div
            data-testid={`${prefix}-loading-${taskId}-${approval.toolCallId}`}
            style={{ fontSize: 11, color: colors.muted, margin: "4px 0" }}
          >
            Verifying the local proposal blob…
          </div>
        ) : verified ? (
          <pre
            data-testid={`mt-command-text-${taskId}-${approval.toolCallId}`}
            data-proposal-integrity="verified"
            style={{
              fontFamily: monoFont,
              fontSize: 12,
              color: colors.foreground,
              background: colors.background,
              border: `1px solid ${colors.border}`,
              borderRadius: 3,
              padding: "6px 7px",
              margin: "4px 0",
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              overflowX: "auto",
              overflowY: "auto",
              maxHeight: 260,
              userSelect: "text",
            }}
          >
            {approval.command}
          </pre>
        ) : (
          <div
            data-testid={`${prefix}-integrity-error-${taskId}-${approval.toolCallId}`}
            data-integrity-code={approval.integrityError?.code ?? approval.proposalIntegrity}
            style={{
              fontSize: 11,
              color: colors.danger,
              margin: "4px 0",
              whiteSpace: "pre-wrap",
            }}
          >
            {approval.integrityError?.code ?? "PROPOSAL_NOT_FOUND"}:{" "}
            {approval.integrityError?.message ??
              "The local proposal blob is unavailable or does not match the proposal hash."}
          </div>
        )}
        <div
          style={{
            fontSize: 10,
            color: colors.muted,
            fontFamily: monoFont,
            wordBreak: "break-all",
            lineHeight: 1.45,
            marginTop: 4,
          }}
        >
          <div data-testid="approval-task-id">task: {approval.taskId}</div>
          <div data-testid="approval-tool-call-id">toolCallId: {approval.toolCallId}</div>
          <div data-testid={`${prefix}-cwd-${taskId}-${approval.toolCallId}`}>
            cwd: {approval.cwd}
          </div>
          <div data-testid={`${prefix}-resolved-cwd-${taskId}-${approval.toolCallId}`}>
            resolved path: {approval.resolvedCwd}
          </div>
          <div
            data-testid={`${prefix}-shell-${taskId}-${approval.toolCallId}`}
            data-shell={approval.shell}
          >
            shell: {commandShellInvocation(approval.shell)}
          </div>
          <div data-testid={`${prefix}-timeout-${taskId}-${approval.toolCallId}`}>
            timeout: {approval.timeoutMs} ms (maximum 600000 ms)
          </div>
          <div
            data-testid={`${prefix}-base-${taskId}-${approval.toolCallId}`}
            data-base="not_applicable"
          >
            base: not applicable
          </div>
          <div data-testid="approval-proposal-hash">proposal: {approval.proposalHash}</div>
        </div>
      </div>
      <div
        data-testid={`${prefix}-risk-notice-${taskId}-${approval.toolCallId}`}
        style={{
          fontSize: 10,
          color: colors.warning,
          marginTop: 5,
          lineHeight: 1.4,
        }}
      >
        {approval.riskNotice}
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
        Bound to this task, tool call and exact proposal hash. No policy approval, allowlist,
        remembered approval or expiry exists for command.
      </div>
      {approval.disabledReason !== null ? (
        <div
          data-testid="approval-disabled-reason"
          style={{ fontSize: 10, color: colors.danger, marginTop: 3, whiteSpace: "pre-wrap" }}
        >
          {approval.disabledReason}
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
          disabled={!canDeny}
          title={
            canDeny
              ? undefined
              : approval.disabledReason ?? "This approval cannot be decided right now."
          }
          onClick={() => onDecide(approval, "deny")}
        />
      </div>
    </div>
  );
};

export interface CommandReconciliationPanelProps {
  taskId: string;
  reconciliation: CommandReconciliationView;
  busy?: boolean;
  archived?: boolean;
  onReconcile: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
}

export const CommandReconciliationPanel: React.FC<CommandReconciliationPanelProps> = ({
  taskId,
  reconciliation,
  busy,
  archived,
  onReconcile,
}) => {
  const [pending, setPending] = React.useState<"applied" | "not_applied" | null>(null);
  const [note, setNote] = React.useState("");
  const testId = `mt-command-reconcile-${taskId}-${reconciliation.toolCallId}`;
  const disabled = busy === true || archived === true;
  if (reconciliation.resolution !== null) {
    const label =
      reconciliation.resolution === "applied"
        ? "Reconciled: effects occurred (applied)"
        : "Reconciled: no effects (not_applied)";
    return (
      <div
        data-testid={testId}
        data-resolution={reconciliation.resolution}
        data-hash-evidence-applicable="false"
        style={{
          marginTop: 6,
          padding: "6px 7px",
          border: `1px solid ${colors.border}`,
          borderRadius: 3,
          background: colors.background,
        }}
      >
        <div style={{ fontSize: 11, fontWeight: "bold", color: colors.success }}>{label}</div>
        <div style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>
          decided by user · decision id: {reconciliation.decisionId ?? "—"}
        </div>
        <div style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
          {COMMAND_RECONCILIATION_HASH_WORDING}
        </div>
        <div style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
          {COMMAND_NO_AUTO_RETRY_WORDING}
        </div>
      </div>
    );
  }
  return (
    <div
      data-testid={testId}
      data-resolution="pending"
      data-hash-evidence-applicable="false"
      data-reason={reconciliation.reason}
      style={{
        marginTop: 6,
        padding: "6px 7px",
        border: `1px solid ${colors.danger}`,
        borderRadius: 3,
        background: "rgba(244, 135, 113, 0.08)",
      }}
    >
      <div style={{ fontSize: 11, fontWeight: "bold", color: colors.danger }}>
        Outcome unknown — command
      </div>
      <div style={{ fontSize: 11, marginTop: 3, color: colors.foreground }}>
        {COMMAND_RECONCILIATION_WORDING}
      </div>
      <div style={{ fontSize: 10, color: colors.warning, marginTop: 4 }}>
        {COMMAND_RECONCILIATION_HASH_WORDING}
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
        {COMMAND_NO_AUTO_RETRY_WORDING}
      </div>
      <div
        style={{
          fontSize: 10,
          color: colors.muted,
          fontFamily: monoFont,
          wordBreak: "break-all",
          marginTop: 4,
          lineHeight: 1.45,
        }}
      >
        <div data-testid={`mt-command-reconcile-cwd-${taskId}-${reconciliation.toolCallId}`}>
          cwd evidence: {reconciliation.cwd}
        </div>
        <div>reason: {reconciliation.reason}</div>
        <div>base content hash: not applicable</div>
        <div>planned post hash: not applicable</div>
        <div>observed content hash: not applicable</div>
        <div>pre-image ref: not applicable</div>
        <div>temp file present: not applicable</div>
        <div>hash evidence applicable: false</div>
      </div>
      {reconciliation.taskBlocked ? (
        <div
          data-testid={`mt-command-reconcile-blocked-${taskId}-${reconciliation.toolCallId}`}
          style={{ fontSize: 10, color: colors.warning, marginTop: 3 }}
        >
          Task mutating controls are disabled while this outcome is unresolved. Reads remain
          available.
        </div>
      ) : null}
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap", marginTop: 5 }}>
        <Button
          label={COMMAND_RECONCILIATION_ACTIONS.applied}
          testId={`mt-command-mark-applied-${taskId}-${reconciliation.toolCallId}`}
          disabled={disabled}
          title={disabled ? "Reconciliation is not available right now." : undefined}
          onClick={() => setPending("applied")}
        />
        <Button
          label={COMMAND_RECONCILIATION_ACTIONS.not_applied}
          danger
          testId={`mt-command-mark-not-applied-${taskId}-${reconciliation.toolCallId}`}
          disabled={disabled}
          title={disabled ? "Reconciliation is not available right now." : undefined}
          onClick={() => setPending("not_applied")}
        />
      </div>
      {pending !== null ? (
        <div
          data-testid={`mt-command-reconcile-confirm-panel-${taskId}-${reconciliation.toolCallId}`}
          data-pending-resolution={pending}
          style={{ marginTop: 4 }}
        >
          <div style={{ fontSize: 10, color: colors.foreground }}>
            Confirm: {COMMAND_RECONCILIATION_ACTIONS[pending]}. This records your user decision;
            it does not re-execute the command and cannot be undone by retry.
          </div>
          <input
            data-testid={`mt-command-reconcile-note-${taskId}-${reconciliation.toolCallId}`}
            value={note}
            onChange={event => setNote(event.target.value)}
            placeholder="Optional decision note"
            disabled={disabled}
            style={{
              width: "100%",
              boxSizing: "border-box",
              background: colors.panel,
              color: colors.foreground,
              border: `1px solid ${colors.border}`,
              padding: "3px 6px",
              fontSize: 11,
              marginTop: 3,
            }}
          />
          <div style={{ marginTop: 4 }}>
            <Button
              label="Confirm decision"
              primary
              testId={`mt-command-reconcile-confirm-${taskId}-${reconciliation.toolCallId}`}
              disabled={disabled}
              onClick={() =>
                onReconcile(
                  taskId,
                  reconciliation.toolCallId,
                  pending,
                  note.trim().length > 0 ? note.trim() : null,
                )
              }
            />
            <Button
              label="Cancel"
              testId={`mt-command-reconcile-cancel-${taskId}-${reconciliation.toolCallId}`}
              disabled={disabled}
              onClick={() => setPending(null)}
            />
          </div>
        </div>
      ) : null}
    </div>
  );
};

export interface CommandTranscriptCardProps {
  transcript: CommandTranscriptView;
  taskId: string;
  busy?: boolean;
  archived?: boolean;
  onReconcile: (
    taskId: string,
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ) => void;
}

export const CommandTranscriptCard: React.FC<CommandTranscriptCardProps> = ({
  transcript,
  taskId,
  busy,
  archived,
  onReconcile,
}) => {
  const id = `${taskId}-${transcript.toolCallId}`;
  const live = transcript.liveProgress ?? null;
  const showLive =
    live !== null &&
    (live.stdout.length > 0 || live.stderr.length > 0 || live.truncated);
  return (
    <div
      data-testid={`mt-command-${id}`}
      data-task-id={taskId}
      data-tool-call-id={transcript.toolCallId}
      data-phase={transcript.phase}
      data-termination={transcript.termination ?? ""}
      data-exit-code={transcript.exitCode === null ? "" : String(transcript.exitCode)}
      data-timeout={String(transcript.timeout)}
      data-badges={transcript.badges.join(",")}
      data-output-truncated={String(transcript.outputTruncated)}
      data-output-redacted={String(transcript.outputRedacted)}
      style={{
        border: `1px solid ${
          transcript.phase === "outcome_unknown"
            ? colors.danger
            : transcript.phase === "failed"
              ? colors.danger
              : transcript.phase === "succeeded"
                ? colors.success
                : colors.border
        }`,
        borderRadius: 4,
        padding: 8,
        margin: "8px 0",
        background: colors.panel,
      }}
    >
      <div style={{ display: "flex", alignItems: "baseline", gap: 6, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12, fontWeight: "bold", color: colors.foreground }}>
          command · {transcript.cwd}
        </span>
        <span
          data-testid={`mt-command-status-${id}`}
          data-status={transcript.statusLabel}
          style={{
            fontSize: 11,
            fontWeight: "bold",
            color:
              transcript.phase === "failed" || transcript.phase === "outcome_unknown"
                ? colors.danger
                : transcript.phase === "succeeded"
                  ? colors.success
                  : colors.warning,
          }}
        >
          {transcript.statusLabel}
        </span>
        {transcript.termination !== null ? (
          <span
            data-testid={`mt-command-termination-${id}`}
            data-termination={transcript.termination}
            style={{
              fontSize: 9,
              color: colors.muted,
              border: `1px solid ${colors.border}`,
              borderRadius: 8,
              padding: "0 5px",
            }}
          >
            {transcript.termination}
          </span>
        ) : null}
        {transcript.badges.map(badge => (
          <span
            key={badge}
            data-testid={`mt-command-badge-${badge}-${id}`}
            data-badge={badge}
            style={{
              fontSize: 9,
              color: badge === "truncated" || badge === "redacted" ? colors.warning : colors.danger,
              border: `1px solid ${colors.border}`,
              borderRadius: 8,
              padding: "0 5px",
              marginLeft: 4,
            }}
          >
            {badgeLabel(badge)}
          </span>
        ))}
      </div>
      {transcript.command !== null ? (
        <pre
          data-testid={`mt-command-text-${id}`}
          style={{
            fontFamily: monoFont,
            fontSize: 12,
            color: colors.foreground,
            background: colors.background,
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            padding: "6px 7px",
            margin: "5px 0",
            whiteSpace: "pre-wrap",
            wordBreak: "break-all",
            userSelect: "text",
          }}
        >
          {transcript.command}
        </pre>
      ) : (
        <div
          data-testid={`mt-command-text-unavailable-${id}`}
          style={{ fontSize: 10, color: colors.muted, margin: "5px 0" }}
        >
          command text unavailable (local proposal blob not verified)
        </div>
      )}
      <div
        style={{
          fontSize: 10,
          color: colors.muted,
          fontFamily: monoFont,
          wordBreak: "break-all",
          lineHeight: 1.45,
        }}
      >
        <div data-testid={`mt-command-cwd-${id}`}>cwd: {transcript.cwd}</div>
        <div data-testid={`mt-command-timeout-${id}`}>
          timeout: {transcript.timeoutMs === null ? "—" : `${transcript.timeoutMs} ms`}
        </div>
        <div data-testid={`mt-command-shell-${id}`}>
          shell: {transcript.shell === null ? "—" : commandShellInvocation(transcript.shell)}
        </div>
        <div data-testid={`mt-command-exit-code-${id}`} data-exit-code={transcript.exitCode ?? ""}>
          exit code: {transcript.exitCode === null ? "—" : String(transcript.exitCode)}
        </div>
        <div data-testid={`mt-command-duration-${id}`}>
          duration: {transcript.durationMs === null ? "—" : `${transcript.durationMs} ms`}
        </div>
      </div>
      {transcript.error !== undefined && transcript.error !== null ? (
        <div
          data-testid={`mt-command-error-${id}`}
          data-error-code={transcript.error.code}
          style={{ fontSize: 10, color: colors.danger, marginTop: 4, whiteSpace: "pre-wrap" }}
        >
          {transcript.error.code}: {transcript.error.message}
        </div>
      ) : null}
      {transcript.approval !== null ? (
        <div
          data-testid={`mt-command-approval-${id}`}
          data-approved-by={transcript.approval.approvedBy ?? ""}
          style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}
        >
          approved by user · approval id: {transcript.approval.approvalId ?? "—"} · proposal:{" "}
          {transcript.approval.proposalHash}
        </div>
      ) : null}
      {showLive && live !== null ? (
        <div
          data-testid={`mt-command-live-${id}`}
          data-live-truncated={String(live.truncated)}
          style={{
            marginTop: 5,
            border: `1px dashed ${colors.border}`,
            borderRadius: 3,
            padding: "4px 6px",
          }}
        >
          <div style={{ fontSize: 9, color: colors.muted }}>live output (ephemeral)</div>
          {live.stdout.length > 0 ? (
            <pre
              data-testid={`mt-command-live-stdout-${id}`}
              style={{
                fontFamily: monoFont,
                fontSize: 10,
                margin: "2px 0",
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
                color: colors.foreground,
              }}
            >
              {live.stdout}
            </pre>
          ) : null}
          {live.stderr.length > 0 ? (
            <pre
              data-testid={`mt-command-live-stderr-${id}`}
              style={{
                fontFamily: monoFont,
                fontSize: 10,
                margin: "2px 0",
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
                color: colors.warning,
              }}
            >
              {live.stderr}
            </pre>
          ) : null}
          {live.truncated ? (
            <div style={{ fontSize: 9, color: colors.warning }}>live output truncated</div>
          ) : null}
        </div>
      ) : null}
      <div style={{ marginTop: 5 }}>
        <div style={{ fontSize: 10, color: colors.muted }}>stdout</div>
        {transcript.stdoutExcerpt !== null ? (
          <pre
            data-testid={`mt-command-stdout-${id}`}
            data-truncated={String(transcript.outputTruncated)}
            data-redacted={String(transcript.outputRedacted)}
            style={{
              fontFamily: monoFont,
              fontSize: 10,
              margin: "2px 0",
              padding: "4px 5px",
              background: colors.background,
              border: `1px solid ${colors.border}`,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              color: colors.foreground,
            }}
          >
            {transcript.stdoutExcerpt}
          </pre>
        ) : (
          <div
            data-testid={`mt-command-stdout-empty-${id}`}
            style={{ fontSize: 10, color: colors.muted }}
          >
            no stdout excerpt available
          </div>
        )}
        <div style={{ fontSize: 10, color: colors.muted }}>stderr</div>
        {transcript.stderrExcerpt !== null ? (
          <pre
            data-testid={`mt-command-stderr-${id}`}
            data-truncated={String(transcript.outputTruncated)}
            data-redacted={String(transcript.outputRedacted)}
            style={{
              fontFamily: monoFont,
              fontSize: 10,
              margin: "2px 0",
              padding: "4px 5px",
              background: colors.background,
              border: `1px solid ${colors.border}`,
              whiteSpace: "pre-wrap",
              wordBreak: "break-all",
              color: colors.warning,
            }}
          >
            {transcript.stderrExcerpt}
          </pre>
        ) : (
          <div
            data-testid={`mt-command-stderr-empty-${id}`}
            style={{ fontSize: 10, color: colors.muted }}
          >
            no stderr excerpt available
          </div>
        )}
      </div>
      {transcript.projection !== null ? (
        <div
          data-testid={`mt-command-projection-${id}`}
          data-truncated={String(transcript.projection.truncated)}
          style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}
        >
          projection: {transcript.projection.summary} · {transcript.projection.originalBytes}/
          {transcript.projection.projectionBytes} bytes · truncated=
          {String(transcript.projection.truncated)} · redactions:
          {transcript.projection.redactions.length > 0
            ? transcript.projection.redactions.join(",")
            : "none"}
        </div>
      ) : null}
      {transcript.reconciliation !== null ? (
        <CommandReconciliationPanel
          taskId={taskId}
          reconciliation={transcript.reconciliation}
          busy={busy}
          archived={archived}
          onReconcile={onReconcile}
        />
      ) : null}
    </div>
  );
};
