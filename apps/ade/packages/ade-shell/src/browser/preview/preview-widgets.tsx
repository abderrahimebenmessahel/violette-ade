/**
 * Presentational preview widgets.
 *
 * Import only React and preview UI view models/types so widget tests can render
 * them with react-dom/server without Theia, Electron, or a browser DOM.
 */
import * as React from "react";
import type { PreviewDevicePreset } from "../../common/preview-attachment";
import type {
  PreviewPanelView,
  PreviewComposerStagingView,
  SelectionCardView,
} from "./view-model";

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

const Button: React.FC<{
  label: string;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  danger?: boolean;
  testId?: string;
  title?: string;
  active?: boolean;
}> = ({ label, onClick, disabled, primary, danger, testId, title, active }) => (
  <button
    type="button"
    data-testid={testId}
    data-active={active === undefined ? undefined : String(active)}
    title={title}
    onClick={onClick}
    disabled={disabled}
    style={{
      background: primary ? colors.button : "transparent",
      color: danger ? colors.danger : colors.foreground,
      border: `1px solid ${danger ? colors.danger : active ? colors.accent : colors.border}`,
      borderRadius: 3,
      padding: "3px 8px",
      marginRight: 4,
      marginBottom: 3,
      cursor: disabled ? "not-allowed" : "pointer",
      opacity: disabled ? 0.45 : 1,
      whiteSpace: "nowrap",
      flexShrink: 0,
      fontSize: 11,
      fontFamily: uiFont,
      fontWeight: active ? "bold" : "normal",
    }}
  >
    {label}
  </button>
);

// ---------------------------------------------------------------------------
// Task / Browser tabs
// ---------------------------------------------------------------------------

export type PreviewTab = "task" | "browser";

export interface PreviewTabsProps {
  activeTab: PreviewTab;
  onSelectTab: (tab: PreviewTab) => void;
}

export const PreviewTabs: React.FC<PreviewTabsProps> = ({ activeTab, onSelectTab }) => (
  <div
    role="tablist"
    data-testid="preview-tabs"
    style={{
      display: "flex",
      gap: 2,
      margin: "6px 0 4px",
      borderBottom: `1px solid ${colors.border}`,
    }}
  >
    <button
      type="button"
      role="tab"
      aria-selected={activeTab === "task"}
      data-testid="mt-tab-task"
      data-active={String(activeTab === "task")}
      onClick={() => onSelectTab("task")}
      style={{
        background: activeTab === "task" ? colors.panel : "transparent",
        color: colors.foreground,
        border: `1px solid ${activeTab === "task" ? colors.accent : colors.border}`,
        borderBottom: "none",
        borderRadius: "3px 3px 0 0",
        padding: "3px 10px",
        cursor: "pointer",
        fontSize: 11,
        fontFamily: uiFont,
        fontWeight: activeTab === "task" ? "bold" : "normal",
      }}
    >
      Task
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={activeTab === "browser"}
      data-testid="mt-tab-browser"
      data-active={String(activeTab === "browser")}
      onClick={() => onSelectTab("browser")}
      style={{
        background: activeTab === "browser" ? colors.panel : "transparent",
        color: colors.foreground,
        border: `1px solid ${activeTab === "browser" ? colors.accent : colors.border}`,
        borderBottom: "none",
        borderRadius: "3px 3px 0 0",
        padding: "3px 10px",
        cursor: "pointer",
        fontSize: 11,
        fontFamily: uiFont,
        fontWeight: activeTab === "browser" ? "bold" : "normal",
      }}
    >
      Browser
    </button>
  </div>
);

// ---------------------------------------------------------------------------
// Selection preview card
// ---------------------------------------------------------------------------

export interface SelectionPreviewCardProps {
  view: SelectionCardView;
  onSetMetadataOnly: (metadataOnly: boolean) => void;
  onAddToMessage: () => void;
  onDismiss: () => void;
}

const HashLine: React.FC<{ label: string; value: string }> = ({ label, value }) => (
  <div style={{ fontSize: 9, color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}>
    {label}: {value}
  </div>
);

export const SelectionPreviewCard: React.FC<SelectionPreviewCardProps> = ({
  view,
  onSetMetadataOnly,
  onAddToMessage,
  onDismiss,
}) => (
  <div
    data-testid="preview-selection-card"
    data-task-id={view.taskId}
    data-metadata-only={String(view.metadataOnly)}
    style={{
      border: `1px solid ${colors.accent}`,
      borderRadius: 4,
      padding: 8,
      margin: "6px 0",
      background: colors.panel,
    }}
  >
    <div style={{ fontSize: 11, fontWeight: "bold", color: colors.foreground }}>
      Selected element
    </div>
    <div style={{ fontSize: 10, color: colors.muted, marginTop: 3 }}>
      <span data-testid="preview-card-selector" style={{ color: colors.foreground, fontFamily: monoFont }}>
        {view.selector}
      </span>
      {" · "}
      strategy: <span data-testid="preview-card-strategy">{view.selectorStrategy}</span>
    </div>
    <div style={{ fontSize: 10, color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}>
      DOM path: <span data-testid="preview-card-dom-path">{view.domPath}</span>
    </div>
    <div style={{ fontSize: 10, color: colors.muted }}>
      <span data-testid="preview-card-tag-role">
        {view.tag} / role={view.role === null ? "none" : view.role}
      </span>
      {" · "}
      <span data-testid="preview-card-url">{view.url}</span>
    </div>
    <div data-testid="preview-card-geometry" style={{ fontSize: 10, color: colors.muted }}>
      bbox {view.boundingBox.x},{view.boundingBox.y} {view.boundingBox.width}×{view.boundingBox.height}
      {" · "}viewport {view.viewport.width}×{view.viewport.height} @{view.viewport.devicePixelRatio}x
      {" · "}{view.deviceLabel}
    </div>
    <div data-testid="preview-card-sizes" style={{ fontSize: 10, color: colors.muted }}>
      sizes: accessible name {view.sizes.accessibleNameBytes} B · visible text {view.sizes.visibleTextBytes} B · snippet {view.sizes.snippetBytes} B
    </div>
    <div data-testid="preview-card-badges" style={{ fontSize: 10, marginTop: 2 }}>
      {view.anyTruncated ? (
        <span
          data-testid="preview-card-truncated"
          style={{ color: colors.warning, marginRight: 6 }}
        >
          truncated
          {view.truncated.accessibleName ? " (name)" : ""}
          {view.truncated.visibleText ? " (text)" : ""}
          {view.truncated.snippet ? " (snippet)" : ""}
        </span>
      ) : (
        <span style={{ color: colors.muted, marginRight: 6 }}>not truncated</span>
      )}
      {view.redacted ? (
        <span data-testid="preview-card-redacted" style={{ color: colors.warning }}>
          redacted ({view.redactionCount})
        </span>
      ) : (
        <span style={{ color: colors.muted }}>no redactions</span>
      )}
    </div>
    <div data-testid="preview-card-hashes" style={{ marginTop: 3 }}>
      <HashLine label="accessibleNameSha256" value={view.hashes.accessibleNameSha256} />
      <HashLine label="visibleTextSha256" value={view.hashes.visibleTextSha256} />
      <HashLine label="snippetSha256" value={view.hashes.snippetSha256} />
    </div>

    {view.excerpt !== null ? (
      <div
        data-testid="preview-card-excerpt"
        style={{
          marginTop: 6,
          border: `1px solid ${colors.border}`,
          borderRadius: 3,
          padding: 5,
          background: colors.background,
        }}
      >
        <div style={{ fontSize: 10, color: colors.muted, marginBottom: 2 }}>
          Exact excerpt to attach ({view.excerptTotalBytes} B):
        </div>
        <div style={{ fontSize: 9, color: colors.muted }}>accessible name</div>
        <pre
          data-testid="preview-excerpt-accessible-name"
          style={{ margin: "1px 0 4px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 10, fontFamily: monoFont, color: colors.foreground }}
        >
          {view.excerpt.accessibleName}
        </pre>
        <div style={{ fontSize: 9, color: colors.muted }}>visible text</div>
        <pre
          data-testid="preview-excerpt-visible-text"
          style={{ margin: "1px 0 4px", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 10, fontFamily: monoFont, color: colors.foreground }}
        >
          {view.excerpt.visibleText}
        </pre>
        <div style={{ fontSize: 9, color: colors.muted }}>outer HTML snippet</div>
        <pre
          data-testid="preview-excerpt-html"
          style={{ margin: "1px 0 0", whiteSpace: "pre-wrap", wordBreak: "break-word", fontSize: 10, fontFamily: monoFont, color: colors.foreground }}
        >
          {view.excerpt.outerHTMLSnippet}
        </pre>
      </div>
    ) : (
      <div
        data-testid="preview-card-excerpt-omitted"
        style={{ marginTop: 6, fontSize: 10, color: colors.muted }}
      >
        Metadata only: the page excerpt is not attached.
      </div>
    )}

    <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 10, marginTop: 6 }}>
      <input
        type="checkbox"
        data-testid="preview-metadata-only"
        checked={view.metadataOnly}
        onChange={event => onSetMetadataOnly(event.target.checked)}
      />
      Metadata only (do not attach the page excerpt)
    </label>
    <div data-testid="preview-card-local-hint" style={{ fontSize: 9, color: colors.muted, marginTop: 3 }}>
      {view.localExcerptHint}
    </div>
    {view.previewError !== null ? (
      <div data-testid="preview-card-error" style={{ fontSize: 10, color: colors.danger, marginTop: 4 }}>
        {view.previewError}
      </div>
    ) : null}
    <div
      data-testid="preview-card-notice"
      style={{ fontSize: 10, color: colors.warning, marginTop: 5, fontWeight: "bold" }}
    >
      {view.notice}
    </div>
    <div style={{ marginTop: 6 }}>
      <Button
        label="Add to message"
        primary
        testId="preview-add-to-message"
        disabled={!view.canAdd}
        onClick={onAddToMessage}
      />
      <Button label="Dismiss" testId="preview-dismiss-selection" onClick={onDismiss} />
      {view.blockBytes !== null ? (
        <span data-testid="preview-card-block-bytes" style={{ fontSize: 9, color: colors.muted }}>
          block {view.blockBytes} B
        </span>
      ) : null}
    </div>
  </div>
);

// ---------------------------------------------------------------------------
// Composer staging (chips)
// ---------------------------------------------------------------------------

export interface PreviewComposerStagingProps {
  view: PreviewComposerStagingView;
  onRemove: (attachmentId: string) => void;
  onSetMetadataOnly: (attachmentId: string, metadataOnly: boolean) => void;
  onDismissError?: () => void;
}

export const PreviewComposerStaging: React.FC<PreviewComposerStagingProps> = ({
  view,
  onRemove,
  onSetMetadataOnly,
  onDismissError,
}) => {
  if (view.chips.length === 0 && view.error === null) return null;
  return (
    <div
      data-testid="preview-composer-staging"
      data-task-id={view.taskId}
      data-count={String(view.count)}
      style={{
        border: `1px solid ${colors.border}`,
        borderRadius: 3,
        padding: 5,
        marginBottom: 4,
        background: colors.panel,
      }}
    >
      <div data-testid="preview-staged-summary" style={{ fontSize: 10, color: colors.muted }}>
        Preview attachments ({view.count}/{view.maxAttachments})
      </div>
      {view.chips.map(chip => (
        <div
          key={chip.attachmentId}
          data-testid={`preview-chip-${chip.attachmentId}`}
          data-metadata-only={String(chip.metadataOnly)}
          style={{
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            padding: 4,
            margin: "3px 0",
            background: colors.background,
          }}
        >
          <div style={{ fontSize: 10, color: colors.foreground, fontFamily: monoFont, wordBreak: "break-all" }}>
            <span data-testid="preview-chip-selector">{chip.selector}</span>
            {" · "}
            <span data-testid="preview-chip-url">{chip.url}</span>
          </div>
          <div style={{ fontSize: 9, color: colors.muted }}>
            <span data-testid="preview-chip-tag-role">
              {chip.tag}/role={chip.role === null ? "none" : chip.role}
            </span>
            {" · "}hash <span data-testid="preview-chip-hash">{chip.shortHash}</span>
            {" · "}
            {chip.metadataOnly ? (
              <span data-testid="preview-chip-metadata-badge">metadata only — excerpt not attached</span>
            ) : (
              <span data-testid="preview-chip-excerpt-badge">excerpt {chip.excerptBytes} B attached</span>
            )}
            {chip.truncated ? (
              <span data-testid="preview-chip-truncated" style={{ color: colors.warning }}>{" · "}truncated</span>
            ) : null}
            {chip.redacted ? (
              <span data-testid="preview-chip-redacted" style={{ color: colors.warning }}>{" · "}redacted</span>
            ) : null}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}>
            <label style={{ display: "flex", alignItems: "center", gap: 3, fontSize: 9 }}>
              <input
                type="checkbox"
                data-testid={`preview-chip-metadata-only-${chip.attachmentId}`}
                checked={chip.metadataOnly}
                onChange={event => onSetMetadataOnly(chip.attachmentId, event.target.checked)}
              />
              Metadata only
            </label>
            <button
              type="button"
              data-testid={`preview-chip-remove-${chip.attachmentId}`}
              onClick={() => onRemove(chip.attachmentId)}
              style={{
                background: "transparent",
                border: "none",
                color: colors.muted,
                cursor: "pointer",
                fontSize: 9,
              }}
            >
              Remove
            </button>
          </div>
        </div>
      ))}
      <div
        data-testid="preview-staging-notice"
        style={{ fontSize: 10, color: colors.warning, fontWeight: "bold" }}
      >
        {view.notice}
      </div>
      {view.error !== null ? (
        <div data-testid="preview-staging-error" style={{ fontSize: 10, color: colors.danger, marginTop: 2 }}>
          {view.error}
          {onDismissError ? (
            <button
              type="button"
              data-testid="preview-dismiss-staging-error"
              onClick={onDismissError}
              style={{ marginLeft: 5, background: "transparent", border: "none", color: colors.muted, cursor: "pointer", fontSize: 9 }}
            >
              dismiss
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};

// ---------------------------------------------------------------------------
// Browser panel
// ---------------------------------------------------------------------------

export interface PreviewPanelProps {
  view: PreviewPanelView;
  /** The wired WebContentsView host element (absent in pure SSR tests). */
  surface?: React.ReactNode;
  onGo: (input: string) => void;
  onReload: () => void;
  onStop: () => void;
  onBack: () => void;
  onForward: () => void;
  onDevice: (device: PreviewDevicePreset) => void;
  onTogglePicker: () => void;
  onOpenExternal: () => void;
  onAllowOrigin: (origin: string) => void;
  onCancelOptIn: () => void;
  onRevokeOrigin: (origin: string) => void;
  onSetSelectionMetadataOnly: (metadataOnly: boolean) => void;
  onAddToMessage: () => void;
  onDismissSelection: () => void;
  onDismissError: () => void;
  onDismissStagingError?: () => void;
  onOpenTaskTab?: () => void;
}

export const PreviewPanel: React.FC<PreviewPanelProps> = props => {
  const { view } = props;
  const [address, setAddress] = React.useState(view.url ?? "");
  React.useEffect(() => {
    setAddress(view.url ?? "");
  }, [view.taskId, view.url]);

  const disabled = !view.canGo;
  const submit = (event?: React.FormEvent): void => {
    if (event) event.preventDefault();
    if (!view.canGo) return;
    props.onGo(address);
  };

  return (
    <div
      data-testid="preview-panel"
      data-task-id={view.taskId}
      style={{
        padding: "0 10px 10px",
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        boxSizing: "border-box",
        overflowY: "auto",
      }}
    >
      <form
        data-testid="preview-toolbar"
        onSubmit={submit}
        style={{
          display: "flex",
          flexWrap: "nowrap",
          gap: 3,
          alignItems: "center",
          marginBottom: 2,
          overflowX: "auto",
          flexShrink: 0,
        }}
      >
        <input
          data-testid="preview-address"
          type="text"
          value={address}
          disabled={disabled}
          placeholder="http://localhost:5173 or 5173"
          aria-label="Preview URL or local port"
          onChange={event => setAddress(event.target.value)}
          style={{
            flex: 1,
            minWidth: 130,
            background: colors.background,
            color: colors.foreground,
            border: `1px solid ${colors.border}`,
            borderRadius: 3,
            padding: "3px 6px",
            fontFamily: monoFont,
            fontSize: 10,
          }}
        />
        <Button label="Go" primary testId="preview-go" disabled={!view.canGo} onClick={() => submit()} />
        <Button label="◀" testId="preview-back" title="Back" disabled={!view.canBack} onClick={props.onBack} />
        <Button label="▶" testId="preview-forward" title="Forward" disabled={!view.canForward} onClick={props.onForward} />
        <Button label="Reload" testId="preview-reload" disabled={!view.canReload} onClick={props.onReload} />
        <Button label="Stop" testId="preview-stop" disabled={!view.canStop} onClick={props.onStop} />
        <div style={{ display: "flex", alignItems: "center", gap: 1, marginRight: 4 }}>
          {view.devices.map(option => (
            <Button
              key={option.preset}
              label={option.label}
              testId={`preview-device-${option.preset}`}
              title={`${option.width}×${option.height}`}
              active={option.active}
              disabled={disabled}
              onClick={() => props.onDevice(option.preset)}
            />
          ))}
        </div>
        <Button
          label={view.pickerLabel}
          testId="preview-picker-toggle"
          active={view.pickerActive}
          disabled={!view.canTogglePicker}
          title={view.pickerDisabledReason ?? undefined}
          onClick={props.onTogglePicker}
        />
        <Button
          label="Open externally"
          testId="preview-open-external"
          disabled={!view.canOpenExternal}
          title={view.openExternalDisabledReason ?? undefined}
          onClick={props.onOpenExternal}
        />
      </form>

      <div
        data-testid="preview-external-indicator"
        data-count={String(view.externalAllowedOrigins.length)}
        style={{ fontSize: 9, color: colors.muted, marginBottom: 3, flexShrink: 0 }}
      >
        {view.externalAllowedOrigins.length === 0
          ? "External HTTPS origins allowed (session only): none"
          : "External HTTPS origins allowed (session only):"}
        {view.externalAllowedOrigins.map(origin => (
          <span key={origin} data-testid="preview-external-origin" style={{ marginLeft: 4 }}>
            <span style={{ fontFamily: monoFont, color: colors.foreground }}>{origin}</span>{" "}
            <button
              type="button"
              data-testid="preview-revoke-origin"
              onClick={() => props.onRevokeOrigin(origin)}
              style={{
                background: "transparent",
                border: "none",
                color: colors.muted,
                cursor: "pointer",
                fontSize: 9,
                textDecoration: "underline",
              }}
            >
              revoke
            </button>
          </span>
        ))}
      </div>

      {view.unavailableHint !== null ? (
        <div data-testid="preview-unavailable" style={{ fontSize: 11, color: colors.warning, padding: "6px 0" }}>
          {view.unavailableHint}
        </div>
      ) : null}
      {view.archivedHint !== null ? (
        <div data-testid="preview-archived" style={{ fontSize: 11, color: colors.warning, padding: "6px 0" }}>
          {view.archivedHint}
        </div>
      ) : null}

      {view.loading ? (
        <div data-testid="preview-loading" style={{ fontSize: 11, color: colors.muted, padding: "6px 0" }}>
          Loading preview…
        </div>
      ) : null}

      {view.statusMessage !== null ? (
        <div
          data-testid="preview-status"
          data-status={view.status}
          style={{ fontSize: 10, color: view.status === "error" ? colors.danger : colors.muted, marginBottom: 3 }}
        >
          {view.statusMessage}
        </div>
      ) : null}

      {view.pickerActive ? (
        <div data-testid="preview-picker-hint" style={{ fontSize: 10, color: colors.accent, marginBottom: 3 }}>
          {view.pickerHint}
        </div>
      ) : null}

      {view.blocked !== null ? (
        <div
          data-testid="preview-blocked"
          data-reason={view.blocked.reason}
          style={{
            border: `1px solid ${colors.warning}`,
            borderRadius: 3,
            padding: 6,
            margin: "4px 0",
            fontSize: 10,
            color: colors.warning,
          }}
        >
          <div data-testid="preview-blocked-message">{view.blocked.message}</div>
          {view.blocked.attemptedUrl.length > 0 ? (
            <div style={{ color: colors.muted, fontFamily: monoFont, wordBreak: "break-all" }}>
              attempted: <span data-testid="preview-blocked-url">{view.blocked.attemptedUrl}</span>
            </div>
          ) : null}
        </div>
      ) : null}

      {view.optIn !== null ? (
        <div
          data-testid="preview-optin"
          data-origin={view.optIn.origin}
          style={{
            border: `1px solid ${colors.accent}`,
            borderRadius: 3,
            padding: 6,
            margin: "4px 0",
            fontSize: 10,
          }}
        >
          <div style={{ color: colors.foreground }}>
            Allow external origin{" "}
            <span data-testid="preview-optin-origin" style={{ fontFamily: monoFont, fontWeight: "bold" }}>
              {view.optIn.origin}
            </span>{" "}
            for this task?
          </div>
          <div style={{ color: colors.muted, margin: "2px 0 4px" }}>{view.optIn.hint}</div>
          <Button
            label="Allow for this task (session)"
            primary
            testId="preview-optin-allow"
            onClick={() => props.onAllowOrigin(view.optIn!.origin)}
          />
          <Button label="Cancel" testId="preview-optin-cancel" onClick={props.onCancelOptIn} />
        </div>
      ) : null}

      {view.statusNotice !== null ? (
        <div data-testid="preview-status-notice" style={{ fontSize: 10, color: colors.muted, marginBottom: 3 }}>
          {view.statusNotice}
        </div>
      ) : null}

      {view.error !== null ? (
        <div
          data-testid="preview-error"
          style={{
            border: `1px solid ${colors.danger}`,
            borderRadius: 3,
            padding: 5,
            margin: "3px 0",
            fontSize: 10,
            color: colors.danger,
          }}
        >
          {view.error}
          <button
            type="button"
            data-testid="preview-dismiss-error"
            onClick={props.onDismissError}
            style={{ marginLeft: 5, background: "transparent", border: "none", color: colors.muted, cursor: "pointer", fontSize: 9 }}
          >
            dismiss
          </button>
        </div>
      ) : null}

      {view.empty ? (
        <div
          data-testid="preview-empty"
          style={{
            border: `1px dashed ${colors.border}`,
            borderRadius: 4,
            padding: 12,
            fontSize: 11,
            color: colors.muted,
            margin: "4px 0",
          }}
        >
          <div style={{ color: colors.foreground, fontSize: 12, marginBottom: 4 }}>
            Nothing loaded yet
          </div>
          {`Enter a URL or a local port to preview a page (for example http://localhost:5173 or 5173). Start your dev server in the task terminal first — Violette ADE does not start it for you.`}
        </div>
      ) : null}

      <div
        data-testid="preview-surface-container"
        style={{
          position: "relative",
          minHeight: 96,
          flex: "1 1 0%",
          border: `1px solid ${colors.border}`,
          borderRadius: 3,
          background: colors.background,
          overflow: "hidden",
        }}
      >
        {props.surface ?? (
          <div
            data-testid="preview-surface-placeholder"
            style={{ padding: 10, fontSize: 10, color: colors.muted }}
          >
            {view.empty
              ? "The preview page will appear here after you enter a URL or local port."
              : view.archived
                ? "Preview is disabled for archived tasks."
                : "Preview surface"}
          </div>
        )}
      </div>

      {view.selectionCard !== null ? (
        <SelectionPreviewCard
          view={view.selectionCard}
          onSetMetadataOnly={props.onSetSelectionMetadataOnly}
          onAddToMessage={props.onAddToMessage}
          onDismiss={props.onDismissSelection}
        />
      ) : null}

      {view.stagedCount > 0 ? (
        <div data-testid="preview-staged-hint" style={{ fontSize: 10, color: colors.muted, marginTop: 4 }}>
          {view.stagedCount} preview attachment{view.stagedCount === 1 ? "" : "s"} staged for the message draft (in the Task tab).
          {props.onOpenTaskTab ? (
            <button
              type="button"
              data-testid="preview-goto-task"
              onClick={props.onOpenTaskTab}
              style={{ marginLeft: 5, background: "transparent", border: "none", color: colors.accent, cursor: "pointer", fontSize: 10, textDecoration: "underline" }}
            >
              Open Task tab
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
};
