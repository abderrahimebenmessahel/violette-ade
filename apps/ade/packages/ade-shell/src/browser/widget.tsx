import * as React from "react";
import { inject, injectable } from "inversify";
import { ReactWidget } from "@theia/core/lib/browser/widgets/react-widget";
import type { EventEnvelope } from "../common/contracts";
import type {
  CommandOutcome,
  ProviderSettingsView,
  ReviewDocument,
} from "../common/rpc";
import {
  buildCommandApprovalCardView,
  buildCommandTranscriptViews,
  isCommandProposalDetail,
  sanitizeCommandProposalDetail,
  type CommandApprovalCardView,
  type CommandConsoleLookup,
  type CommandOutputState,
  type CommandProposalState,
} from "../common/command-view-model";
import { CommandApprovalCard, CommandTranscriptCard } from "./command-widgets";
import type {  ApprovalView,
  RunView,
  TaskSnapshot,
  ToolView,
  UnresolvedOutcomeView,
} from "../common/view-model";
import { AdeRuntimeClient } from "./client";
import { MultiTaskShell } from "./multi-task-shell";
import { MultiTaskUiService } from "./task-ui-service";
import {
  TheiaEditorAdapter,
  TheiaProjectDialogAdapter,
  TheiaTerminalAdapter,
} from "./theia-adapters";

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

function stateColor(state: string): string {
  switch (state) {
    case "running":
      return colors.warning;
    case "blocked":
    case "cancelling":
      return colors.danger;
    case "completed":
      return colors.success;
    case "cancelled":
    case "failed":
      return colors.danger;
    default:
      return colors.muted;
  }
}

function hashLabel(hash: string | null | undefined): string {
  if (hash === null || hash === undefined) return "none";
  return hash.length > 16 ? `${hash.slice(0, 16)}…` : hash;
}

function formatTime(timestamp: string): string {
  try {
    return new Date(timestamp).toLocaleTimeString();
  } catch {
    return timestamp;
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
    onMouseEnter={event => {
      if (!disabled && primary) event.currentTarget.style.background = colors.buttonHover;
    }}
    onMouseLeave={event => {
      if (!disabled && primary) event.currentTarget.style.background = colors.button;
    }}
  >
    {label}
  </button>
);

const Hash: React.FC<{ label: string; value: string | null | undefined }> = ({ label, value }) => (
  <div
    style={{
      fontSize: 10,
      color: colors.muted,
      fontFamily: monoFont,
      wordBreak: "break-all",
      lineHeight: 1.35,
    }}
    title={value ?? "none"}
  >
    {label}: {value ?? "none"}
  </div>
);

const ApprovalCard: React.FC<{
  approval: ApprovalView;
  busy: boolean;
  onDecide: (toolCallId: string, proposalHash: string, decision: "approve" | "deny") => void;
}> = ({ approval, busy, onDecide }) => (
  <div
    data-testid={`approval-${approval.toolCallId}`}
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
    <div style={{ fontSize: 11, margin: "4px 0", color: colors.foreground }}>{approval.summary}</div>
    <Hash label="proposal" value={approval.proposalHash} />
    <Hash label="base" value={approval.baseContentHash} />
    <div style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
      This decision is bound to the exact tool call, proposal hash, and base content hash above.
      Approval expires: never (no expiry exists in contract 2.0.0). A changed base invalidates it.
    </div>
    <div style={{ marginTop: 6 }}>
      <Button
        label="Approve"
        primary
        disabled={busy}
        testId={`approve-${approval.toolCallId}`}
        onClick={() => onDecide(approval.toolCallId, approval.proposalHash, "approve")}
      />
      <Button
        label="Deny"
        danger
        disabled={busy}
        testId={`deny-${approval.toolCallId}`}
        onClick={() => onDecide(approval.toolCallId, approval.proposalHash, "deny")}
      />
    </div>
  </div>
);

const UnresolvedCard: React.FC<{
  unresolved: UnresolvedOutcomeView;
  tool: ToolView | undefined;
  busy: boolean;
  onResolve: (toolCallId: string, resolution: "applied" | "not_applied", note: string | null) => void;
  onOpenReview: (toolCallId: string) => void;
}> = ({ unresolved, tool, busy, onResolve, onOpenReview }) => {
  const [note, setNote] = React.useState("");
  const evidence = unresolved.evidence;
  return (
    <div
      data-testid={`unresolved-${unresolved.toolCallId}`}
      style={{
        border: `1px solid ${colors.danger}`,
        background: "rgba(244, 135, 113, 0.08)",
        borderRadius: 4,
        padding: 8,
        margin: "8px 0",
      }}
    >
      <div style={{ fontSize: 12, fontWeight: "bold", color: colors.danger }}>
        Unresolved side effect — {tool?.toolName ?? "tool"} {evidence.targetPath}
      </div>
      <div style={{ fontSize: 11, margin: "4px 0", color: colors.foreground }}>
        The runtime durably started this mutation but has no terminal outcome ({unresolved.reason}).
        It does not know whether the write/edit reached the file.
      </div>
      <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont }}>
        base: {evidence.baseContentHash ?? "none"}
        <br />
        planned post: {evidence.plannedPostContentHash ?? "none"}
        <br />
        observed: {evidence.observedContentHash ?? "unreadable/missing"}
        <br />
        pre-image ref: {evidence.preImageRef ?? "none"}
        <br />
        temp file present: {String(evidence.tempPresent)}
      </div>
      <div
        data-testid="cancel-does-not-resolve"
        style={{ fontSize: 11, color: colors.warning, margin: "6px 0", fontWeight: "bold" }}
      >
        Cancelling the run does not resolve this unknown side effect. It remains task-scoped and
        blocks new mutations until you decide what happened.
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
        <input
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
          disabled={busy}
          testId={`resolve-applied-${unresolved.toolCallId}`}
          onClick={() => onResolve(unresolved.toolCallId, "applied", note || null)}
        />
        <Button
          label="I verified it was not applied"
          danger
          disabled={busy}
          testId={`resolve-not-applied-${unresolved.toolCallId}`}
          onClick={() => onResolve(unresolved.toolCallId, "not_applied", note || null)}
        />
        {tool?.phase === "succeeded" || tool?.phase === "outcome_unknown" ? (
          <Button
            label="Review evidence"
            testId={`resolve-review-${unresolved.toolCallId}`}
            onClick={() => onOpenReview(unresolved.toolCallId)}
          />
        ) : null}
      </div>
      <div style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
        Reconciliation never re-executes the mutation. You are attesting which state the file is
        in; the runtime records a user decision with a decision id.
      </div>
    </div>
  );
};

const ToolStatus: React.FC<{
  tool: ToolView;
  onOpenReview: (toolCallId: string) => void;
  onOpenFile: (targetPath: string) => void;
}> = ({ tool, onOpenReview, onOpenFile }) => {
  if (tool.phase === "proposed" || tool.phase === "awaiting_approval") return null;
  let tone = colors.muted;
  let headline = `${tool.toolName} ${tool.targetPath}: ${tool.phase}`;
  if (tool.phase === "succeeded") {
    tone = colors.success;
    headline = `${tool.toolName} ${tool.targetPath}: ${tool.toolName === "read" ? "read completed" : "committed in the running system"}`;
  } else if (tool.phase === "failed") {
    tone = colors.danger;
    headline =
      tool.error?.code === "STALE_BASE"
        ? `Stale base — ${tool.targetPath} was not written`
        : `${tool.toolName} ${tool.targetPath} failed (${tool.error?.code ?? "unknown"})`;
  } else if (tool.phase === "outcome_unknown") {
    tone = colors.danger;
  } else if (tool.phase === "reconciled") {
    tone = tool.reconciled?.resolution === "applied" ? colors.success : colors.warning;
  } else if (tool.phase === "executing" || tool.phase === "approved") {
    tone = colors.warning;
  }
  return (
    <div
      data-testid={`tool-${tool.toolCallId}`}
      data-tool-phase={tool.phase}
      style={{
        border: `1px solid ${tone}`,
        borderLeft: `3px solid ${tone}`,
        borderRadius: 3,
        padding: "5px 7px",
        margin: "5px 0",
        background: colors.panel,
      }}
    >
      <div style={{ fontSize: 11, color: tone, fontWeight: "bold" }}>{headline}</div>
      {tool.error !== undefined ? (
        <div style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>
          {tool.error.code}: {tool.error.message}
        </div>
      ) : null}
      {tool.error?.code === "STALE_BASE" ? (
        <div style={{ fontSize: 10, color: colors.warning, marginTop: 2 }}>
          The file changed after the proposal. sideEffectPossible = {String(tool.sideEffectPossible)}.
          Nothing was written. Re-read the file to review its current bytes.
        </div>
      ) : null}
      {tool.phase === "succeeded" && tool.toolName !== "read" ? (
        <div data-testid="durability-wording" style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>
          Committed in the running system. Directory durability: {tool.directorySync}. This is not
          a claim that the change survives power loss.
        </div>
      ) : null}
      {tool.phase === "reconciled" ? (
        <div style={{ fontSize: 10, color: colors.muted, marginTop: 2 }}>
          {tool.reconciled?.mode} / {tool.reconciled?.resolution} / decided by{" "}
          {tool.reconciled?.decidedBy}
          {tool.reconciled?.decisionId ? ` / ${tool.reconciled.decisionId}` : ""}
        </div>
      ) : null}
      <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont, marginTop: 2 }}>
        proposal {hashLabel(tool.proposalHash)} · base {hashLabel(tool.baseContentHash)} · post{" "}
        {hashLabel(tool.postContentHash ?? tool.plannedPostContentHash)}
      </div>
      <div style={{ marginTop: 4 }}>
        {tool.toolName !== "read" ? (
          <Button
            label="Review diff"
            testId={`review-${tool.toolCallId}`}
            onClick={() => onOpenReview(tool.toolCallId)}
          />
        ) : null}
        <Button label="Open file" onClick={() => onOpenFile(tool.targetPath)} />
      </div>
    </div>
  );
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  background: colors.background,
  color: colors.foreground,
  border: `1px solid ${colors.border}`,
  borderRadius: 3,
  padding: "4px 6px",
  fontSize: 11,
  fontFamily: uiFont,
};

const checkboxRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 5,
  fontSize: 11,
  color: colors.foreground,
  marginTop: 3,
};

const ProviderSettingsPanel: React.FC<{ client: AdeRuntimeClient }> = ({ client }) => {
  const [open, setOpen] = React.useState(false);
  const [settings, setSettings] = React.useState<ProviderSettingsView | null>(null);
  const [label, setLabel] = React.useState("");
  const [baseUrl, setBaseUrl] = React.useState("");
  const [model, setModel] = React.useState("");
  const [apiKey, setApiKey] = React.useState("");
  const [networkEnabled, setNetworkEnabled] = React.useState(false);
  const [allowLoopbackHttp, setAllowLoopbackHttp] = React.useState(false);
  const [allowPrivateNetwork, setAllowPrivateNetwork] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);

  const hydrate = React.useCallback((view: ProviderSettingsView): void => {
    setSettings(view);
    if (view.provider !== null) {
      setLabel(view.provider.label);
      setBaseUrl(view.provider.baseUrl);
      setModel(view.provider.model);
      setNetworkEnabled(view.provider.networkEnabled);
      setAllowLoopbackHttp(view.provider.allowLoopbackHttp);
      setAllowPrivateNetwork(view.provider.allowPrivateNetwork);
    }
  }, []);

  React.useEffect(() => {
    let alive = true;
    client
      .getProviderSettings()
      .then(view => {
        if (alive) hydrate(view);
      })
      .catch(errorValue => {
        if (alive) setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
      });
    return () => {
      alive = false;
    };
  }, [client, hydrate]);

  const save = (): void => {
    if (busy) return;
    const submittedKey = apiKey;
    // Clear the sensitive field immediately after submission; it is never
    // stored in component history, localStorage, or any renderer persistence.
    setApiKey("");
    setError(null);
    setNotice(null);
    setBusy(true);
    void (async () => {
      try {
        const result = await client.saveProviderSettings({
          label,
          baseUrl,
          model,
          apiKey: submittedKey.length > 0 ? submittedKey : null,
          networkEnabled,
          allowLoopbackHttp,
          allowPrivateNetwork,
        });
        hydrate(result.settings);
        if (!result.ok) {
          setError(`${result.error.code}: ${result.error.message}`);
        } else {
          setNotice(
            result.settings.configured
              ? "Provider settings saved and credential stored in the OS keychain."
              : "Provider settings saved (network access is disabled).",
          );
        }
      } catch (errorValue) {
        setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
      } finally {
        setApiKey("");
        setBusy(false);
      }
    })();
  };

  const remove = (): void => {
    if (busy) return;
    setApiKey("");
    setError(null);
    setNotice(null);
    setBusy(true);
    void (async () => {
      try {
        const result = await client.deleteProviderSettings();
        hydrate(result.settings);
        if (!result.ok) {
          setError(`${result.error.code}: ${result.error.message}`);
        } else {
          setLabel("");
          setBaseUrl("");
          setModel("");
          setNetworkEnabled(false);
          setAllowLoopbackHttp(false);
          setAllowPrivateNetwork(false);
          setNotice("Provider settings and keychain credential deleted.");
        }
      } catch (errorValue) {
        setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
      } finally {
        setApiKey("");
        setBusy(false);
      }
    })();
  };

  const test = (): void => {
    if (busy) return;
    setApiKey("");
    setError(null);
    setNotice(null);
    setBusy(true);
    void (async () => {
      try {
        const result = await client.testProviderConnection();
        if (result.ok) {
          setNotice(
            `Connection OK (HTTP ${result.status ?? "?"}` +
              `${result.latencyMs === null ? "" : `, ${result.latencyMs} ms`}).`,
          );
        } else {
          setError(
            `${result.error?.code ?? "PROVIDER_FAILED"}: ` +
              `${result.error?.message ?? "connection test failed"}`,
          );
        }
      } catch (errorValue) {
        setError(errorValue instanceof Error ? errorValue.message : String(errorValue));
      } finally {
        setBusy(false);
      }
    })();
  };

  const statusText =
    settings === null
      ? "Loading provider configuration…"
      : settings.configured && settings.provider !== null
        ? `Configured: ${settings.provider.label} — ${settings.provider.baseUrl} / ${settings.provider.model}`
        : settings.saved && settings.provider !== null && !settings.provider.networkEnabled
          ? `Saved (network disabled): ${settings.provider.label} — ${settings.provider.model}`
          : settings.credentialStatus === "keychain-unavailable"
            ? "Provider not configured (OS keychain unavailable)"
            : "Provider not configured";

  return (
    <div
      data-testid="provider-settings"
      style={{
        margin: "4px 10px 0",
        border: `1px solid ${colors.border}`,
        borderRadius: 3,
        fontSize: 11,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 6px" }}>
        <button
          data-testid="provider-settings-toggle"
          onClick={() => setOpen(value => !value)}
          style={{
            background: "transparent",
            border: "none",
            color: colors.foreground,
            cursor: "pointer",
            fontSize: 11,
            padding: 0,
          }}
        >
          {open ? "▾" : "▸"} Provider settings
        </button>
        <span data-testid="provider-configured-state" style={{ color: colors.muted, flex: 1 }}>
          {statusText}
        </span>
      </div>
      {open ? (
        <div style={{ padding: "2px 6px 7px", borderTop: `1px solid ${colors.border}` }}>
          <div style={{ marginTop: 5 }}>
            <label>Provider label</label>
            <input
              data-testid="provider-label-input"
              value={label}
              onChange={event => setLabel(event.target.value)}
              placeholder="My provider"
              autoComplete="off"
              style={inputStyle}
            />
          </div>
          <div style={{ marginTop: 5 }}>
            <label>OpenAI-compatible base URL</label>
            <input
              data-testid="provider-base-url-input"
              value={baseUrl}
              onChange={event => setBaseUrl(event.target.value)}
              placeholder="https://<provider-host>/v1"
              autoComplete="off"
              spellCheck={false}
              style={inputStyle}
            />
          </div>
          <div style={{ marginTop: 5 }}>
            <label>Model</label>
            <input
              data-testid="provider-model-input"
              value={model}
              onChange={event => setModel(event.target.value)}
              placeholder="model-name"
              autoComplete="off"
              style={inputStyle}
            />
          </div>
          <div style={{ marginTop: 5 }}>
            <label>API key</label>
            <input
              data-testid="provider-api-key-input"
              type="password"
              value={apiKey}
              onChange={event => setApiKey(event.target.value)}
              placeholder={
                settings?.credentialStatus === "configured"
                  ? "Stored in OS keychain (leave blank to keep)"
                  : "Stored only in the OS keychain"
              }
              autoComplete="off"
              spellCheck={false}
              style={inputStyle}
            />
          </div>
          <label style={checkboxRowStyle}>
            <input
              data-testid="provider-network-enabled"
              type="checkbox"
              checked={networkEnabled}
              onChange={event => setNetworkEnabled(event.target.checked)}
            />
            Enable network access for this provider
          </label>
          <label style={checkboxRowStyle}>
            <input
              data-testid="provider-allow-loopback-http"
              type="checkbox"
              checked={allowLoopbackHttp}
              onChange={event => setAllowLoopbackHttp(event.target.checked)}
            />
            Allow loopback development provider (explicit; also allows http:// loopback)
          </label>
          <label style={checkboxRowStyle}>
            <input
              data-testid="provider-allow-private-network"
              type="checkbox"
              checked={allowPrivateNetwork}
              onChange={event => setAllowPrivateNetwork(event.target.checked)}
            />
            Allow private-network endpoints (explicit exception)
          </label>
          <div style={{ fontSize: 10, color: colors.muted, marginTop: 5 }}>
            HTTPS is required by default. HTTP is allowed only for an explicitly enabled loopback
            development provider. Link-local and cloud-metadata endpoints are always blocked.
            Credentials are read from the OS keychain only inside the sidecar; they are never sent
            to the renderer, stored in project files or preferences, or forwarded across redirects.
          </div>
          <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", gap: 4 }}>
            <Button
              label={busy ? "Working…" : "Save provider"}
              primary
              disabled={busy}
              testId="provider-save-button"
              onClick={save}
            />
            <Button
              label="Test connection"
              disabled={busy || settings?.saved !== true}
              testId="provider-test-button"
              onClick={test}
            />
            <Button
              label="Delete provider"
              danger
              disabled={busy || settings?.saved !== true}
              testId="provider-delete-button"
              onClick={remove}
            />
          </div>
          {notice ? (
            <div data-testid="provider-settings-notice" style={{ color: colors.success, marginTop: 5 }}>
              {notice}
            </div>
          ) : null}
          {error ? (
            <div data-testid="provider-settings-error" style={{ color: colors.danger, marginTop: 5 }}>
              {error}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

interface ShellProps {
  client: AdeRuntimeClient;
  onOpenProject: () => Promise<void>;
  onOpenTerminal: () => Promise<void>;
  onOpenFile: (targetPath: string) => Promise<void>;
  onOpenReview: (toolCallId: string) => Promise<void>;
}

const Shell: React.FC<ShellProps> = ({
  client,
  onOpenProject,
  onOpenTerminal,
  onOpenFile,
  onOpenReview,
}) => {
  const [, setVersion] = React.useState(0);
  const [message, setMessage] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [selectedRun, setSelectedRun] = React.useState<string | "all">("all");
  const [commandProposals, setCommandProposals] = React.useState<Record<string, CommandProposalState>>({});
  const [commandOutputs, setCommandOutputs] = React.useState<Record<string, CommandOutputState>>({});
  const commandProposalLoading = React.useRef<Set<string>>(new Set());
  const commandOutputLoading = React.useRef<Set<string>>(new Set());
  const transcriptRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const disposable = client.onDidChange(() => setVersion(value => value + 1));
    return () => disposable.dispose();
  }, [client]);

  const state = client.state;
  const snapshot = client.snapshot;
  const project = client.project;
  const connection = client.connection;
  const providerInfo = connection?.provider ?? null;
  const providerConfigured = providerInfo?.configured === true;
  const error = client.lastError;

  React.useEffect(() => {
    setSelectedRun("all");
  }, [project?.root]);

  React.useEffect(() => {
    const element = transcriptRef.current;
    if (!element) return;
    const nearBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 160;
    if (nearBottom) element.scrollTop = element.scrollHeight;
  }, [snapshot?.lastSeq, snapshot?.streams.length]);

  const snapshotTaskId = snapshot?.taskId ?? project?.taskId ?? "";
  const commandToolsSignature =
    snapshot === null
      ? ""
      : Object.values(snapshot.tools)
          .filter(tool => tool.toolName === "command")
          .map(
            tool =>
              `${tool.toolCallId}:${tool.proposalHash}:${tool.proposalRef ?? ""}:${tool.phase}:${tool.command === undefined ? "" : "s"}`,
          )
          .join("|");

  // Load verified local proposal detail and bounded output excerpts for the
  // legacy single-task console through the same backend-only port.
  React.useEffect(() => {
    const current = client.snapshot;
    if (current === null || snapshotTaskId.length === 0) return;
    const taskId = snapshotTaskId;
    for (const tool of Object.values(current.tools)) {
      if (tool.toolName !== "command") continue;
      const key = `${tool.toolCallId}:${tool.proposalHash}`;
      if (commandProposals[key] === undefined && !commandProposalLoading.current.has(key)) {
        const ref = typeof tool.proposalRef === "string" ? tool.proposalRef : "";
        if (!/^[0-9a-f]{64}$/.test(ref)) {
          setCommandProposals(previous =>
            previous[key] !== undefined
              ? previous
              : {
                  ...previous,
                  [key]: {
                    status: "missing",
                    error: {
                      code: "PROPOSAL_NOT_FOUND",
                      message: "The local proposal blob reference is unavailable for this approval.",
                    },
                  },
                },
          );
        } else {
          commandProposalLoading.current.add(key);
          void client
            .getCommandProposal({
              toolCallId: tool.toolCallId,
              proposalRef: ref,
              expectedProposalHash: tool.proposalHash,
            })
            .then(result => {
              commandProposalLoading.current.delete(key);
              setCommandProposals(previous => {
                if (previous[key] !== undefined) return previous;
                if (result.ok) {
                  const detail = result.detail;
                  if (
                    isCommandProposalDetail(detail) &&
                    detail.taskId === taskId &&
                    detail.toolCallId === tool.toolCallId &&
                    detail.proposalHash === tool.proposalHash
                  ) {
                    return {
                      ...previous,
                      [key]: {
                        status: "verified",
                        detail: sanitizeCommandProposalDetail(detail),
                      },
                    };
                  }
                  return {
                    ...previous,
                    [key]: {
                      status: "hash_mismatch",
                      error: {
                        code: "PROPOSAL_HASH_MISMATCH",
                        message:
                          "The verified proposal detail does not match the displayed approval.",
                      },
                    },
                  };
                }
                return {
                  ...previous,
                  [key]: {
                    status:
                      result.error.code === "PROPOSAL_HASH_MISMATCH"
                        ? "hash_mismatch"
                        : "missing",
                    error: { code: result.error.code, message: result.error.message },
                  },
                };
              });
            })
            .catch(() => {
              commandProposalLoading.current.delete(key);
              setCommandProposals(previous =>
                previous[key] !== undefined
                  ? previous
                  : {
                      ...previous,
                      [key]: {
                        status: "missing",
                        error: {
                          code: "PROPOSAL_NOT_FOUND",
                          message: "The local proposal blob could not be read.",
                        },
                      },
                    },
              );
            });
        }
      }
      const terminal =
        tool.phase === "succeeded" ||
        tool.phase === "failed" ||
        tool.phase === "outcome_unknown" ||
        tool.phase === "reconciled";
      if (
        terminal &&
        tool.command !== undefined &&
        tool.command !== null &&
        commandOutputs[tool.toolCallId] === undefined &&
        !commandOutputLoading.current.has(tool.toolCallId)
      ) {
        commandOutputLoading.current.add(tool.toolCallId);
        void client
          .getCommandOutput({ toolCallId: tool.toolCallId })
          .then(result => {
            commandOutputLoading.current.delete(tool.toolCallId);
            setCommandOutputs(previous => {
              if (previous[tool.toolCallId] !== undefined) return previous;
              if (result.ok) {
                return {
                  ...previous,
                  [tool.toolCallId]: {
                    stdout: result.stdout,
                    stderr: result.stderr,
                    loaded: true,
                  },
                };
              }
              return {
                ...previous,
                [tool.toolCallId]: {
                  stdout: null,
                  stderr: null,
                  loaded: true,
                  error: { code: result.error.code, message: result.error.message },
                },
              };
            });
          })
          .catch(() => {
            commandOutputLoading.current.delete(tool.toolCallId);
          });
      }
    }
  }, [
    client,
    snapshotTaskId,
    snapshot?.lastSeq,
    commandToolsSignature,
    commandProposals,
    commandOutputs,
  ]);

  const run = snapshot?.currentRun ?? null;
  const runs = snapshot?.runs ?? [];
  const active =
    run !== null && (run.phase === "running" || run.phase === "blocked" || run.phase === "cancelling");

  const act = async (operation: () => Promise<unknown>): Promise<void> => {
    setBusy(true);
    try {
      await operation();
    } finally {
      setBusy(false);
    }
  };

  const decide = (toolCallId: string, proposalHash: string, decision: "approve" | "deny"): void => {
    void act(() => client.decideTool(toolCallId, proposalHash, decision, null));
  };

  const resolve = (
    toolCallId: string,
    resolution: "applied" | "not_applied",
    note: string | null,
  ): void => {
    void act(() => client.reconcileTool(toolCallId, resolution, note));
  };

  const legacyTaskId = snapshotTaskId.length > 0 ? snapshotTaskId : "main";
  const legacyPlatform =
    connection?.platform ??
    (typeof navigator !== "undefined" && typeof navigator.platform === "string"
      ? navigator.platform
      : null);
  const commandLookup: CommandConsoleLookup = {
    proposal: (_taskId, toolCallId, proposalHash) =>
      commandProposals[`${toolCallId}:${proposalHash}`],
    output: (_taskId, toolCallId) => commandOutputs[toolCallId],
  };
  const commandTranscripts =
    snapshot === null
      ? []
      : buildCommandTranscriptViews({
          taskId: legacyTaskId,
          tools: snapshot.tools,
          lookup: commandLookup,
          platform: legacyPlatform,
          taskBlocked: snapshot.unresolvedOutcomes.length > 0,
        });
  const commandApprovalCards: CommandApprovalCardView[] =
    snapshot === null
      ? []
      : snapshot.pendingApprovals
          .filter(approval => approval.toolName === "command")
          .map(approval => {
            const key = `${approval.toolCallId}:${approval.proposalHash}`;
            const loaded = commandProposals[key];
            const state =
              loaded ??
              (approval.proposalRef === undefined
                ? {
                    status: "missing" as const,
                    error: {
                      code: "PROPOSAL_NOT_FOUND",
                      message: "The local proposal blob reference is unavailable for this approval.",
                    },
                  }
                : undefined);
            return buildCommandApprovalCardView({
              taskId: legacyTaskId,
              approval: {
                toolCallId: approval.toolCallId,
                proposalHash: approval.proposalHash,
                proposalRef: approval.proposalRef ?? null,
                summary: approval.summary,
                targetPath: approval.targetPath,
                baseContentHash: approval.baseContentHash,
              },
              worktreePath: project?.root ?? "",
              platform: legacyPlatform,
              state: state ?? null,
              busy,
              archived: false,
              bound: true,
            });
          });
  const decideCommand = (
    card: CommandApprovalCardView,
    decision: "approve" | "deny",
  ): void => {
    if (decision === "approve" && (card.proposalIntegrity !== "verified" || !card.canDecide)) {
      return;
    }
    if (decision === "deny" && card.canDeny === false) return;
    void act(() => client.decideTool(card.toolCallId, card.proposalHash, decision, null));
  };
  const commandToolIds = new Set(
    Object.values(snapshot?.tools ?? {})
      .filter(tool => tool.toolName === "command")
      .map(tool => tool.toolCallId),
  );

  const start = (): void => {
    const text = message;
    if (!providerConfigured) return;
    if (text.trim().length === 0) return;
    void act(async () => {
      const outcome = await client.startRun(text);
      if (outcome?.ok === true) setMessage("");
    });
  };

  const events = (snapshot?.visibleEvents ?? []).filter(event => {
    // Runtime-scoped events explain the transport and stay visible for every
    // run selection.
    if (event.taskId === null) return true;
    if (selectedRun !== "all" && event.runId !== selectedRun) return false;
    if (event.type.startsWith("tool.")) {
      const id = (event.payload as { toolCallId?: unknown } | null)?.toolCallId;
      if (typeof id === "string" && commandToolIds.has(id)) return false;
    }
    return true;
  });
  const visibleStreams = (snapshot?.streams ?? []).filter(
    stream => selectedRun === "all" || stream.runId === selectedRun,
  );

  return (
    <div
      data-testid="violette-shell"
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
      <div style={{ padding: "8px 10px 4px" }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ fontSize: 14, fontWeight: "bold" }}>Violette ADE</span>
          <span style={{ fontSize: 10, color: colors.muted }}>walking skeleton · contract 2.0.0</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
          <div
            data-testid="project-path"
            style={{
              flex: 1,
              minWidth: 0,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              fontSize: 11,
              color: project ? colors.foreground : colors.muted,
            }}
            title={project?.root}
          >
            {project ? project.root : "No project open"}
          </div>
          <Button
            label={project ? "Change project" : "Open project"}
            primary
            testId="open-project"
            disabled={busy}
            onClick={() => void act(onOpenProject)}
          />
          <Button label="Terminal" testId="open-terminal" onClick={() => void onOpenTerminal()} />
        </div>
        <div
          data-testid="connection-status"
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 8,
            alignItems: "center",
            marginTop: 4,
            padding: "3px 5px",
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            fontSize: 10,
            color: colors.muted,
          }}
        >
          <span style={{ color: client.online ? colors.success : colors.warning }}>
            {client.online ? "shell connected" : "shell transport offline"}
          </span>
          <span data-testid="runtime-status">
            runtime: {connection?.status ?? "not-started"}
            {connection?.pid ? ` (pid ${connection.pid})` : ""}
          </span>
          <span>contract: {connection?.contractVersion ?? "—"}</span>
          <span data-testid="provider-status">
            provider:{" "}
            {providerConfigured
              ? `${providerInfo?.providerId ?? "configured"}/${providerInfo?.model ?? "unknown"}`
              : "not configured"}
          </span>
          <span>last seq: {snapshot?.lastSeq ?? "—"}</span>
          {connection?.lastError ? (
            <span style={{ color: colors.danger }}>{connection.lastError}</span>
          ) : null}
          {client.lastReconnect ? (
            <span data-testid="reconnect-summary">
              reconnected after seq {client.lastReconnect.fromSeq}; replayed{" "}
              {client.lastReconnect.replayed}
            </span>
          ) : null}
        </div>
      </div>

      <ProviderSettingsPanel client={client} />

      {error ? (
        <div
          data-testid="error-banner"
          style={{
            margin: "0 10px",
            padding: "5px 7px",
            border: `1px solid ${colors.danger}`,
            borderRadius: 3,
            color: colors.danger,
            fontSize: 11,
            whiteSpace: "pre-wrap",
          }}
        >
          {error}
        </div>
      ) : null}

      {!project ? (
        <div style={{ padding: 24, color: colors.muted, fontSize: 12 }}>
          <div style={{ color: colors.foreground, fontSize: 13, marginBottom: 6 }}>
            Open one local project to begin.
          </div>
          The walking skeleton supports one project, one task, sequential runs, and exactly one
          active run. The agent tool surface is read, write, and edit. There is no browser preview,
          MCP, vector database, or agent bash control.
        </div>
      ) : (
        <>
          <div style={{ padding: "4px 10px" }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, alignItems: "center" }}>
              <span data-testid="run-state" style={{ color: stateColor(run?.phase ?? "idle"), fontWeight: "bold" }}>
                {run?.phase ?? "idle"}
              </span>
              <span style={{ color: colors.muted, fontSize: 10 }}>
                run {run?.runId ?? "—"} · task {project.taskId}
              </span>
              <span style={{ flex: 1 }} />
              <Button
                label={run === null || run.phase === "completed" || run.phase === "cancelled" || run.phase === "failed"
                  ? "Start run"
                  : "New run"}
                testId="start-run"
                primary
                disabled={busy || active || !providerConfigured}
                title={
                  providerConfigured
                    ? undefined
                    : "Provider not configured; the composer is disabled."
                }
                onClick={start}
              />
              <Button
                label="Cancel"
                testId="cancel-run"
                disabled={busy || !active}
                onClick={() => void act(() => client.cancelRun("user pressed Stop"))}
              />
            </div>

            {runs.length > 0 ? (
              <div data-testid="run-list" style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                <button
                  onClick={() => setSelectedRun("all")}
                  style={pillStyle(selectedRun === "all")}
                  data-testid="run-pill-all"
                >
                  All runs ({runs.length})
                </button>
                {runs.map(item => (
                  <button
                    key={item.runId}
                    onClick={() => setSelectedRun(item.runId)}
                    style={pillStyle(selectedRun === item.runId, stateColor(item.phase))}
                    data-testid={`run-pill-${item.runId}`}
                    title={`${item.runId} · ${item.phase}`}
                  >
                    {item.runId.slice(0, 8)} · {item.phase}
                  </button>
                ))}
              </div>
            ) : null}

            {run?.phase === "blocked" ? (
              <div
                data-testid="blocked-banner"
                style={{
                  marginTop: 5,
                  padding: "5px 7px",
                  border: `1px solid ${colors.danger}`,
                  borderRadius: 3,
                  color: colors.danger,
                  fontSize: 11,
                }}
              >
                Run blocked by an unresolved side effect. Mutating proposals, approvals, executions,
                and provider turns are refused. Reads, cancellation, audit, and reconciliation remain
                available. Completion is refused until the task-scoped unresolved set is empty.
              </div>
            ) : null}
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: "0 10px 6px" }} ref={transcriptRef} data-testid="transcript">
            {snapshot && snapshot.unresolvedOutcomes.filter(item => snapshot.tools[item.toolCallId]?.toolName !== "command").length > 0 ? (
              <div data-testid="unresolved-panel">
                <div style={{ fontSize: 11, fontWeight: "bold", color: colors.danger, marginTop: 6 }}>
                  Task-scoped unresolved outcomes ({snapshot.unresolvedOutcomes.filter(item => snapshot.tools[item.toolCallId]?.toolName !== "command").length})
                </div>
                <div style={{ fontSize: 10, color: colors.muted }}>
                  These remain after a cancelled or terminal run and continue to block mutations in
                  later runs until reconciled.
                </div>
                {snapshot.unresolvedOutcomes
                  .filter(item => snapshot.tools[item.toolCallId]?.toolName !== "command")
                  .map(unresolved => (
                    <UnresolvedCard
                      key={unresolved.toolCallId}
                      unresolved={unresolved}
                      tool={snapshot.tools[unresolved.toolCallId]}
                      busy={busy}
                      onResolve={resolve}
                      onOpenReview={toolCallId => void onOpenReview(toolCallId)}
                    />
                  ))}
              </div>
            ) : null}

            {events.length === 0 && commandTranscripts.length === 0 && commandApprovalCards.length === 0 ? (
              <div style={{ color: colors.muted, fontSize: 11, padding: "10px 0" }}>
                No runs yet. Write a message below and start the first run. Events are durable and
                replay after a backend restart; the shell never allocates seq.
              </div>
            ) : null}

            {commandApprovalCards.map(card => (
              <CommandApprovalCard
                key={card.toolCallId}
                approval={card}
                taskId={legacyTaskId}
                onDecide={decideCommand}
              />
            ))}

            {commandTranscripts.map(transcript => (
              <CommandTranscriptCard
                key={transcript.toolCallId}
                transcript={transcript}
                taskId={legacyTaskId}
                busy={busy}
                archived={false}
                onReconcile={(_taskId, toolCallId, resolution, note) =>
                  resolve(toolCallId, resolution, note)
                }
              />
            ))}

            {events.map(event => (
              <TranscriptEvent
                key={event.eventId}
                event={event}
                snapshot={snapshot}
                busy={busy}
                onDecide={decide}
                onResolve={resolve}
                onOpenReview={toolCallId => void onOpenReview(toolCallId)}
                onOpenFile={targetPath => void onOpenFile(targetPath)}
              />
            ))}

            {visibleStreams.map(stream => (
              <div
                key={stream.runId}
                data-testid="streaming"
                style={{
                  margin: "5px 0",
                  padding: "4px 6px",
                  borderLeft: `2px solid ${colors.accent}`,
                  color: colors.muted,
                  fontSize: 11,
                  fontStyle: "italic",
                }}
              >
                Generating turn {stream.iteration} ({stream.providerId})…
                {stream.text ? <div style={{ color: colors.foreground, fontStyle: "normal", marginTop: 3 }}>{stream.text}</div> : null}
                {stream.toolCalls.map(call => (
                  <div key={call.providerToolCallId} style={{ fontSize: 10, color: colors.warning }}>
                    provider requested {call.toolName} ({call.argumentsBytes} argument bytes) — not
                    yet a runtime proposal
                  </div>
                ))}
              </div>
            ))}
          </div>

          <div
            style={{
              borderTop: `1px solid ${colors.border}`,
              padding: "6px 10px 8px",
              background: colors.panel,
            }}
          >
            <Composer
              value={message}
              busy={busy}
              disabled={active}
              providerConfigured={providerConfigured}
              onChange={setMessage}
              onSubmit={start}
            />
            <div style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
              One task; sequential runs; one active run. Mutations need an approval bound to the
              exact proposal and base hash. The terminal is a user terminal and is not connected to
              agent tool execution.
            </div>
          </div>
        </>
      )}
    </div>
  );
};

const Composer: React.FC<{
  value: string;
  busy: boolean;
  disabled: boolean;
  providerConfigured: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}> = ({ value, busy, disabled, providerConfigured, onChange, onSubmit }) => (
  <div>
    {providerConfigured ? null : (
      <div
        data-testid="provider-not-configured"
        style={{
          marginBottom: 4,
          padding: "4px 6px",
          border: `1px solid ${colors.warning}`,
          borderRadius: 3,
          color: colors.warning,
          fontSize: 11,
        }}
      >
        Provider not configured. The composer is disabled because this runtime has no model
        provider, so a run could never produce a response.
      </div>
    )}
    <div style={{ display: "flex", gap: 6, alignItems: "flex-end" }}>
      <textarea
        data-testid="composer"
        value={value}
        onChange={event => onChange(event.target.value)}
        placeholder={
          !providerConfigured
            ? "Provider not configured"
            : disabled
              ? "A run is active. Cancel or wait for it to finish."
              : "Describe the change you want…"
        }
        rows={3}
        disabled={disabled || !providerConfigured}
        style={{
          flex: 1,
          resize: "vertical",
          minHeight: 54,
          maxHeight: 180,
          background: colors.background,
          color: colors.foreground,
          border: `1px solid ${colors.border}`,
          borderRadius: 3,
          padding: 5,
          fontFamily: uiFont,
          fontSize: 12,
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            onSubmit();
          }
        }}
      />
      <Button
        label={busy ? "Working…" : "Send"}
        primary
        disabled={busy || disabled || !providerConfigured || value.trim().length === 0}
        testId="send-run"
        onClick={onSubmit}
      />
    </div>
  </div>
);

const TranscriptEvent: React.FC<{
  event: EventEnvelope;
  snapshot: TaskSnapshot | null;
  busy: boolean;
  onDecide: (toolCallId: string, proposalHash: string, decision: "approve" | "deny") => void;
  onResolve: (toolCallId: string, resolution: "applied" | "not_applied", note: string | null) => void;
  onOpenReview: (toolCallId: string) => void;
  onOpenFile: (targetPath: string) => void;
}> = ({ event, snapshot, busy, onDecide, onResolve, onOpenReview, onOpenFile }) => {
  const meta = (
    <span style={{ color: colors.muted, fontSize: 9, marginRight: 5, fontFamily: monoFont }}>
      #{event.seq} {formatTime(event.timestamp)}
    </span>
  );
  switch (event.type) {
    case "user.message":
      return (
        <div data-testid="event-user-message" style={bubbleStyle("user")}>
          {meta}
          <div style={{ fontSize: 10, color: colors.accent, marginBottom: 2 }}>You</div>
          <div style={{ whiteSpace: "pre-wrap" }}>{event.payload.text}</div>
        </div>
      );
    case "provider.message_completed":
      return (
        <div data-testid="event-assistant-message" style={bubbleStyle("assistant")}>
          {meta}
          <div style={{ fontSize: 10, color: colors.success, marginBottom: 2 }}>
            Assistant · {event.payload.finishReason}
          </div>
          <div style={{ whiteSpace: "pre-wrap" }}>{event.payload.text}</div>
        </div>
      );
    case "provider.started":
      return (
        <div style={{ fontSize: 10, color: colors.muted, margin: "3px 0" }}>
          {meta}provider turn {event.payload.iteration} started ({event.payload.providerId}/
          {event.payload.model})
        </div>
      );
    case "provider.aborted":
      return (
        <div style={{ fontSize: 10, color: colors.warning, margin: "3px 0" }}>
          {meta}provider turn aborted ({event.payload.reason}); partial output is not a completed
          message
        </div>
      );
    case "provider.failed":
      return (
        <div style={{ fontSize: 11, color: colors.danger, margin: "3px 0" }}>
          {meta}provider failed: {event.payload.error.code}: {event.payload.error.message}
        </div>
      );
    case "run.started":
      return (
        <div data-testid="event-run-started" style={dividerStyle()}>
          {meta}Run {event.runId} started — {event.payload.objective}
        </div>
      );
    case "run.blocked":
      return (
        <div data-testid="event-run-blocked" style={{ ...dividerStyle, color: colors.danger }}>
          {meta}Run blocked: unresolved side effect(s) {event.payload.toolCallIds.join(", ")}
        </div>
      );
    case "run.unblocked":
      return (
        <div style={{ ...dividerStyle, color: colors.success }}>
          {meta}Run unblocked after reconciliation of{" "}
          {event.payload.reconciledToolCallIds.join(", ") || "all outcomes"}
        </div>
      );
    case "run.cancel_requested":
      return (
        <div style={{ ...dividerStyle, color: colors.warning }}>
          {meta}Cancellation requested
        </div>
      );
    case "run.cancelled":
      return (
        <div data-testid="event-run-cancelled" style={{ ...dividerStyle, color: colors.danger }}>
          {meta}Run cancelled at stage {event.payload.stage} after{" "}
          {event.payload.framesEmitted} frame(s). A cancellation is not an absolution of an unknown
          side effect.
        </div>
      );
    case "run.completed":
      return (
        <div data-testid="event-run-completed" style={{ ...dividerStyle, color: colors.success }}>
          {meta}Run completed after {event.payload.turnsCompleted} turn(s)
        </div>
      );
    case "run.failed":
      return (
        <div data-testid="event-run-failed" style={{ ...dividerStyle, color: colors.danger }}>
          {meta}Run failed: {event.payload.error.code}: {event.payload.error.message}
        </div>
      );
    case "tool.proposed":
      return (
        <div style={{ fontSize: 10, color: colors.muted, margin: "3px 0" }}>
          {meta}proposal {event.payload.toolCallId}: {event.payload.toolName}{" "}
          {event.payload.targetPath} ({event.payload.origin}, {event.payload.argumentsBytes} argument
          bytes)
        </div>
      );
    case "tool.approval_requested": {
      const tool = snapshot?.tools[event.payload.toolCallId];
      const approval = snapshot?.pendingApprovals.find(
        item => item.toolCallId === event.payload.toolCallId,
      );
      if (approval !== undefined) {
        return <ApprovalCard approval={approval} busy={busy} onDecide={onDecide} />;
      }
      return (
        <div style={{ fontSize: 10, color: colors.muted, margin: "3px 0" }}>
          {meta}approval request for {event.payload.toolCallId} ({tool?.phase ?? "unknown"})
        </div>
      );
    }
    case "tool.approved":
      return (
        <div style={{ fontSize: 10, color: colors.success, margin: "3px 0" }}>
          {meta}approved by {event.payload.approvedBy} ({event.payload.approvalId})
        </div>
      );
    case "tool.denied":
      return (
        <div style={{ fontSize: 10, color: colors.danger, margin: "3px 0" }}>
          {meta}denied{event.payload.reason ? `: ${event.payload.reason}` : ""}
        </div>
      );
    case "tool.cancelled":
      return (
        <div style={{ fontSize: 10, color: colors.warning, margin: "3px 0" }}>
          {meta}tool cancelled at {event.payload.stage}
        </div>
      );
    case "tool.aborted":
      return (
        <div style={{ fontSize: 10, color: colors.warning, margin: "3px 0" }}>
          {meta}tool aborted ({event.payload.reason})
          {event.payload.reason === "crashed_before_start"
            ? " — no side effect occurred"
            : " — a read has no external side effect; the run is not blocked"}
        </div>
      );
    case "tool.started":
      return (
        <div style={{ fontSize: 10, color: colors.warning, margin: "3px 0" }} data-testid="event-tool-started">
          {meta}executing {event.payload.toolName} {event.payload.targetPath}; pre-image durable
          before mutation; {event.payload.raceDoctrine}
        </div>
      );
    case "tool.finished": {
      const tool = snapshot?.tools[event.payload.toolCallId];
      return tool !== undefined ? (
        <ToolStatus tool={tool} onOpenReview={onOpenReview} onOpenFile={onOpenFile} />
      ) : null;
    }
    case "tool.failed": {
      const tool = snapshot?.tools[event.payload.toolCallId];
      return tool !== undefined ? (
        <ToolStatus tool={tool} onOpenReview={onOpenReview} onOpenFile={onOpenFile} />
      ) : (
        <div style={{ fontSize: 11, color: colors.danger, margin: "3px 0" }}>
          {meta}tool failed: {event.payload.error.code}: {event.payload.error.message}
        </div>
      );
    }
    case "tool.outcome_unknown": {
      return (
        <div
          data-testid={`unknown-event-${event.payload.toolCallId}`}
          style={{
            margin: "6px 0",
            padding: "5px 7px",
            border: `1px solid ${colors.danger}`,
            borderRadius: 3,
            color: colors.danger,
            fontSize: 11,
          }}
        >
          {meta}Outcome unknown for {event.payload.evidence.targetPath}. The task-scoped unresolved
          panel above is the mandatory resolution surface; cancelling the run does not resolve it.
        </div>
      );
    }
    case "tool.reconciled": {
      const tool = snapshot?.tools[event.payload.toolCallId];
      return tool !== undefined ? (
        <ToolStatus tool={tool} onOpenReview={onOpenReview} onOpenFile={onOpenFile} />
      ) : null;
    }
    case "tool.result_projected":
      return (
        <div style={{ fontSize: 9, color: colors.muted, margin: "2px 0" }}>
          {meta}projection {event.payload.status}: {event.payload.projectionBytes}/
          {event.payload.originalBytes} bytes, truncated={String(event.payload.truncated)}
        </div>
      );
    case "session.summary_appended":
      return (
        <div style={{ ...dividerStyle, color: colors.muted }}>
          {meta}session summary: {event.payload.summary}
        </div>
      );
    case "runtime.started":
      return (
        <div style={{ ...dividerStyle, color: colors.muted }}>
          {meta}runtime {event.payload.runtimeId} started (contract {event.payload.contractVersion},
          node {event.payload.nodeVersion}, pid {event.payload.pid})
        </div>
      );
    case "runtime.restarted":
      return (
        <div data-testid="event-runtime-restarted" style={{ ...dividerStyle, color: colors.warning }}>
          {meta}runtime restarted ({event.payload.recoveredTools} recovered tool(s),{" "}
          {event.payload.unresolvedOutcomes} unresolved outcome(s))
        </div>
      );
    default:
      return (
        <div style={{ fontSize: 9, color: colors.muted, margin: "2px 0" }}>
          {meta}
          {event.type}
        </div>
      );
  }
};

function bubbleStyle(role: "user" | "assistant"): React.CSSProperties {
  return {
    margin: "6px 0",
    padding: "5px 7px",
    borderLeft: `2px solid ${role === "user" ? colors.accent : colors.success}`,
    background: colors.background,
    borderRadius: 2,
    fontSize: 12,
  };
}

function dividerStyle(): React.CSSProperties {
  return {
    margin: "6px 0",
    fontSize: 10,
    borderTop: `1px solid ${colors.border}`,
    paddingTop: 4,
  };
}

function pillStyle(active: boolean, color = colors.border): React.CSSProperties {
  return {
    background: active ? colors.button : "transparent",
    color: colors.foreground,
    border: `1px solid ${active ? color : colors.border}`,
    borderRadius: 10,
    padding: "2px 8px",
    fontSize: 10,
    cursor: "pointer",
    fontFamily: uiFont,
  };
}

@injectable()
export class AdeShellWidget extends ReactWidget {
  static readonly ID = "violette-shell";

  constructor(
    @inject(AdeRuntimeClient) protected readonly client: AdeRuntimeClient,
    @inject(TheiaProjectDialogAdapter) protected readonly projectDialog: TheiaProjectDialogAdapter,
    @inject(TheiaEditorAdapter) protected readonly editor: TheiaEditorAdapter,
    @inject(TheiaTerminalAdapter) protected readonly terminal: TheiaTerminalAdapter,
    @inject(MultiTaskUiService) protected readonly multiTask: MultiTaskUiService,
  ) {
    super();
    this.id = AdeShellWidget.ID;
    this.title.label = "Violette ADE";
    this.title.caption = "Violette ADE: isolated tasks, background runs, approvals, and fast-forward merges";
    this.title.iconClass = "codicon codicon-comment-discussion";
    this.title.closable = false;
    this.addClass("violette-shell-widget");
    this.toDispose.push(this.client.onDidChange(() => this.update()));
    this.toDispose.push(this.multiTask.onChange(() => this.update()));
  }

  protected render(): React.ReactNode {
    if (this.multiTask.mode === "multi" && this.multiTask.controller !== null) {
      return (
        <MultiTaskShell
          service={this.multiTask}
          terminal={this.terminal}
          editor={this.editor}
          onOpenProject={() => this.openProject()}
        />
      );
    }
    return (
      <Shell
        client={this.client}
        onOpenProject={() => this.openProject()}
        onOpenTerminal={() => this.openTerminal()}
        onOpenFile={targetPath => this.openFile(targetPath)}
        onOpenReview={toolCallId => this.openReview(toolCallId)}
      />
    );
  }

  async openProject(): Promise<void> {
    const root = await this.projectDialog.chooseProjectFolder();
    if (root === null) return;
    await this.client.openProject(root);
    if (this.multiTask.mode === "multi") {
      await this.multiTask.refresh().catch(() => undefined);
    }
  }

  async openTerminal(): Promise<void> {
    await this.terminal.openTerminal();
  }

  async openFile(targetPath: string): Promise<void> {
    const project = this.client.project;
    if (project === null) return;
    const normalized = safeProjectRelative(targetPath);
    if (normalized === null) {
      console.error("[violette-shell] refused an unsafe project-relative path", targetPath);
      return;
    }
    await this.editor.openFile(`${project.root}/${normalized}`);
  }

  async openReview(toolCallId: string): Promise<void> {
    try {
      const document = await this.client.getReview(toolCallId);
      const opened = await this.editor.openReviewDiff(document);
      if (!opened) {
        await this.client.refreshShellState();
        throw new Error(`${document.note}`);
      }
    } catch (error) {
      console.error("[violette-shell] review failed", error);
    }
  }

  async getReview(toolCallId: string): Promise<ReviewDocument> {
    return this.client.getReview(toolCallId);
  }

  installTestHooks(): void {
    if (readQuery("violetteTest") !== "1") return;
    const client = this.client;
    const hooks = {
      ready: true,
      snapshot: (): TaskSnapshot | null => client.snapshot,
      state: () => client.state,
      connection: () => client.connection,
      transport: () => client.transportState(),
      lastError: () => client.lastError,
      start: (message: string): Promise<CommandOutcome | null> => client.startRun(message),
      cancel: (): Promise<CommandOutcome | null> => client.cancelRun("test Stop"),
      approve: (
        toolCallId?: string,
        proposalHash?: string,
      ): Promise<CommandOutcome | null> => {
        const pending = client.snapshot?.pendingApprovals[0];
        const id = toolCallId ?? pending?.toolCallId;
        const hash = proposalHash ?? pending?.proposalHash;
        if (id === undefined || hash === undefined) {
          return Promise.resolve({
            ok: false,
            commandId: null,
            error: { code: "TOOL_NOT_APPROVED", message: "no pending approval", retryable: false },
          });
        }
        return client.decideTool(id, hash, "approve", null);
      },
      deny: (toolCallId?: string, proposalHash?: string): Promise<CommandOutcome | null> => {
        const pending = client.snapshot?.pendingApprovals[0];
        const id = toolCallId ?? pending?.toolCallId;
        const hash = proposalHash ?? pending?.proposalHash;
        if (id === undefined || hash === undefined) {
          return Promise.resolve({
            ok: false,
            commandId: null,
            error: { code: "TOOL_NOT_APPROVED", message: "no pending approval", retryable: false },
          });
        }
        return client.decideTool(id, hash, "deny", "denied by test");
      },
      reconcile: (
        resolution: "applied" | "not_applied",
        toolCallId?: string,
        note?: string,
      ): Promise<CommandOutcome | null> => {
        const id = toolCallId ?? client.snapshot?.unresolvedOutcomes[0]?.toolCallId;
        if (id === undefined) {
          return Promise.resolve({
            ok: false,
            commandId: null,
            error: { code: "TOOL_NOT_FOUND", message: "no unresolved outcome", retryable: false },
          });
        }
        return client.reconcileTool(id, resolution, note ?? "test reconciliation");
      },
      openReview: (toolCallId?: string): Promise<void> => {
        const id = toolCallId ?? Object.values(client.snapshot?.tools ?? {}).find(
          tool => tool.phase === "succeeded" && tool.toolName !== "read",
        )?.toolCallId;
        return id === undefined ? Promise.resolve() : this.openReview(id);
      },
      getReview: (toolCallId: string): Promise<ReviewDocument> => this.getReview(toolCallId),
      openProject: (): Promise<void> => this.openProject(),
      openTerminal: (): Promise<void> => this.openTerminal(),
      openFile: (targetPath: string): Promise<void> => this.openFile(targetPath),
      acceptWorkspaceTrust: (): boolean => {
        const buttons = Array.from(document.querySelectorAll("button"));
        const yes = buttons.find(button => /Yes, I trust the authors/i.test(button.textContent ?? ""));
        if (yes) {
          (yes as HTMLElement).click();
          return true;
        }
        return false;
      },
      refresh: (): Promise<void> => client.refreshShellState(),
      restartRuntime: (): Promise<void> => client.restartRuntime(),
      testInfo: (): Promise<Record<string, unknown>> => client.getTestInfo(),
      dropTransport: (): boolean => client.dropTransportForTest(),
      restoreTransport: (): void => client.restoreTransportForTest(),
      bodyText: (): string => document.body.textContent ?? "",
      eventTypes: (): string[] =>
        client.snapshot?.visibleEvents.map(event => event.type) ?? [],
      renderedEventCount: (): number =>
        document.querySelectorAll('[data-testid="transcript"] [data-testid^="event-"]').length,
      wait: (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms)),
    };
    (window as unknown as { __violetteAde?: unknown }).__violetteAde = hooks;
  }
}

function readQuery(name: string): string | null {
  if (typeof window === "undefined") return null;
  return new URLSearchParams(window.location.search).get(name);
}

/**
 * The runtime normalizes paths, but the renderer must not trust a path that
 * arrives from an event. Reject absolute/drive/UNC paths and `..` segments.
 */
function safeProjectRelative(targetPath: string): string | null {
  if (targetPath.length === 0) return null;
  if (/^(?:[A-Za-z]:[\\/]|[\\/])/.test(targetPath)) return null;
  const parts: string[] = [];
  for (const part of targetPath.split(/[\\/]+/)) {
    if (part.length === 0 || part === ".") continue;
    if (part === "..") return null;
    parts.push(part);
  }
  return parts.length === 0 ? null : parts.join("/");
}
