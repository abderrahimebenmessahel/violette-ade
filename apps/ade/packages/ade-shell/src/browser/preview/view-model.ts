/**
 * Pure preview UI view models (no React/Theia/DOM/clock dependency).
 */
import {
  PREVIEW_ATTACHMENT_NOTICE,
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  type ContextAttachment,
  type ElementHashes,
  type ElementSelection,
  type PreviewDevicePreset,
  type PreviewRect,
  type SelectorStrategy,
  createContextAttachment,
  serializeContextAttachment,
  utf8ByteLength,
} from "../../common/preview-attachment";
import {
  type PreviewBlockedNavigation,
  type PreviewBlockedReason,
  type PreviewStatus,
  type PreviewTaskState,
  sanitizePreviewError,
} from "./types";
import type { PreviewTaskUiState } from "./controller";

export const PREVIEW_DEVICE_LABELS: Readonly<Record<PreviewDevicePreset, string>> = {
  desktop: "Desktop",
  tablet: "Tablet",
  mobile: "Mobile",
};

export const PREVIEW_DEVICE_ORDER: readonly PreviewDevicePreset[] = [
  "desktop",
  "tablet",
  "mobile",
];

export const PREVIEW_EMPTY_HINT =
  "Enter a URL or a local port to preview a page (for example http://localhost:5173 or 5173). Start your dev server in the task terminal first — Violette ADE does not start it for you.";

export const PREVIEW_PICKER_HINT =
  "Element picker active: click an element in the page. Press Esc or the picker button to cancel. Page content is untrusted data.";

export const PREVIEW_LOCAL_EXCERPT_HINT =
  "The excerpt is redacted, capped at 4 KiB, and attached only when you press Add to message. Use the Metadata only toggle to leave the excerpt out.";

export const PREVIEW_UNAVAILABLE_HINT =
  "Browser preview is unavailable in this build (the app-window preview bridge is not present).";

export const PREVIEW_ARCHIVED_HINT =
  "Archived tasks are read-only; the preview is disabled.";

export const PREVIEW_OPT_IN_HINT =
  "Opt-in applies only to this exact origin, this task, and this app session. It is never persisted and never auto-retries.";

export function blockedReasonCopy(reason: PreviewBlockedReason | string): string {
  switch (reason) {
    case "invalid_url":
      return "That is not a valid URL.";
    case "scheme_not_allowed":
      return "That URL scheme is blocked. Only http:// and https:// URLs can be previewed.";
    case "credentials_not_allowed":
      return "URLs with a username or password are blocked.";
    case "external_http_not_allowed":
      return "External http:// origins are blocked. Only loopback http:// (localhost, 127.0.0.1, [::1]) is allowed.";
    case "external_https_requires_opt_in":
      return "This external https:// origin requires your explicit opt-in for this task (this session only).";
    case "popup_blocked":
      return "Popups are blocked in the preview.";
    case "download_blocked":
      return "Downloads are blocked in the preview.";
    case "external_open_blocked":
      return "This URL cannot be opened in an external browser.";
    case "task_mismatch":
      return "The preview belongs to a different task.";
    case "task_inactive":
      return "This task is not active; preview is disabled.";
    default:
      return "The navigation was blocked.";
  }
}

export interface PreviewBlockedView {
  reason: PreviewBlockedReason;
  message: string;
  attemptedUrl: string;
  origin: string | null;
}

export interface PreviewOptInView {
  origin: string;
  attemptedUrl: string;
  hint: string;
}

export interface PreviewDeviceOptionView {
  preset: PreviewDevicePreset;
  label: string;
  width: number;
  height: number;
  active: boolean;
}

export interface PreviewExcerptView {
  accessibleName: string;
  visibleText: string;
  outerHTMLSnippet: string;
}

export interface SelectionCardView {
  selectionId: string;
  taskId: string;
  capturedAt: string;
  url: string;
  selector: string;
  selectorStrategy: SelectorStrategy;
  domPath: string;
  tag: string;
  role: string | null;
  boundingBox: PreviewRect;
  viewport: { width: number; height: number; devicePixelRatio: number };
  device: PreviewDevicePreset;
  deviceLabel: string;
  sizes: { accessibleNameBytes: number; visibleTextBytes: number; snippetBytes: number };
  truncated: { accessibleName: boolean; visibleText: boolean; snippet: boolean };
  anyTruncated: boolean;
  redactions: readonly { field: string; kind: string; count: number }[];
  redactionCount: number;
  redacted: boolean;
  hashes: ElementHashes;
  metadataOnly: boolean;
  /** Exact bounded excerpt that will be attached; null in metadata-only mode. */
  excerpt: PreviewExcerptView | null;
  excerptTotalBytes: number;
  blockBytes: number | null;
  previewError: string | null;
  canAdd: boolean;
  notice: string;
  localExcerptHint: string;
}

/**
 * Build the selection preview card. The excerpt shown is produced by the same
 * formatter that creates the attachment, so the user sees the exact bounded,
 * redacted bytes that will be attached (or that the excerpt is omitted).
 */
export function buildSelectionCardView(
  selection: ElementSelection,
  metadataOnly: boolean,
): SelectionCardView {
  let attachment: ContextAttachment | null = null;
  let previewError: string | null = null;
  let blockBytes: number | null = null;
  try {
    attachment = createContextAttachment(selection, selection.taskId, {
      includeExcerpt: !metadataOnly,
    });
    blockBytes = utf8ByteLength(serializeContextAttachment(attachment));
  } catch (error) {
    previewError = sanitizePreviewError(error, "The selection could not be prepared for attachment.");
  }
  const excerpt =
    attachment !== null && attachment.excerpt !== undefined && !metadataOnly
      ? {
          accessibleName: attachment.excerpt.accessibleName,
          visibleText: attachment.excerpt.visibleText,
          outerHTMLSnippet: attachment.excerpt.outerHTMLSnippet,
        }
      : null;
  const sizes = attachment?.sizes ?? selection.sizes;
  const truncated = attachment?.truncated ?? selection.truncated;
  const hashes = attachment?.hashes ?? selection.hashes;
  const redactions = selection.redactions.map(item => ({
    field: String(item.field),
    kind: String(item.kind),
    count: item.count,
  }));
  const redacted =
    attachment?.redacted === true || selection.redactions.length > 0;
  return {
    selectionId: selection.selectionId,
    taskId: selection.taskId,
    capturedAt: selection.capturedAt,
    url: selection.url,
    selector: selection.selector,
    selectorStrategy: selection.selectorStrategy,
    domPath: selection.domPath,
    tag: selection.tag,
    role: selection.role,
    boundingBox: { ...selection.boundingBox },
    viewport: { ...selection.viewport },
    device: selection.device,
    deviceLabel: PREVIEW_DEVICE_LABELS[selection.device] ?? selection.device,
    sizes: { ...sizes },
    truncated: { ...truncated },
    anyTruncated:
      truncated.accessibleName || truncated.visibleText || truncated.snippet,
    redactions,
    redactionCount: redactions.reduce((sum, item) => sum + item.count, 0),
    redacted,
    hashes: { ...hashes },
    metadataOnly,
    excerpt,
    excerptTotalBytes:
      excerpt === null
        ? 0
        : utf8ByteLength(excerpt.accessibleName) +
          utf8ByteLength(excerpt.visibleText) +
          utf8ByteLength(excerpt.outerHTMLSnippet),
    blockBytes,
    previewError,
    canAdd: attachment !== null && previewError === null,
    notice: PREVIEW_ATTACHMENT_NOTICE,
    localExcerptHint: PREVIEW_LOCAL_EXCERPT_HINT,
  };
}

export interface PreviewPanelView {
  taskId: string;
  bridgeAvailable: boolean;
  loaded: boolean;
  archived: boolean;
  status: PreviewStatus;
  url: string | null;
  device: PreviewDevicePreset;
  devices: readonly PreviewDeviceOptionView[];
  canGo: boolean;
  canBack: boolean;
  canForward: boolean;
  canReload: boolean;
  canStop: boolean;
  pickerActive: boolean;
  canTogglePicker: boolean;
  pickerDisabledReason: string | null;
  pickerLabel: string;
  canOpenExternal: boolean;
  openExternalDisabledReason: string | null;
  externalAllowedOrigins: readonly string[];
  blocked: PreviewBlockedView | null;
  optIn: PreviewOptInView | null;
  empty: boolean;
  loading: boolean;
  unavailableHint: string | null;
  archivedHint: string | null;
  statusMessage: string | null;
  error: string | null;
  stagingError: string | null;
  statusNotice: string | null;
  selectionCard: SelectionCardView | null;
  stagedCount: number;
  maxAttachments: number;
  pickerHint: string;
}

export function buildPreviewPanelView(
  taskId: string,
  ui: PreviewTaskUiState | null,
  options: { bridgeAvailable: boolean; maxAttachments?: number },
): PreviewPanelView {
  const state: PreviewTaskState | null = ui?.state ?? null;
  const archived = ui?.archived === true;
  const bridgeAvailable = options.bridgeAvailable;
  const status: PreviewStatus = state?.status ?? "blank";
  const url = state?.url ?? null;
  const device: PreviewDevicePreset = state?.device ?? "desktop";
  const history = state?.history ?? [];
  const historyIndex = state?.historyIndex ?? -1;
  const blockedRaw: PreviewBlockedNavigation | null = state?.blocked ?? null;
  const blocked: PreviewBlockedView | null =
    blockedRaw === null
      ? null
      : {
          reason: blockedRaw.reason,
          message: blockedReasonCopy(blockedRaw.reason),
          attemptedUrl: blockedRaw.attemptedUrl,
          origin: blockedRaw.origin,
        };
  const optInRaw = ui?.optIn ?? null;
  const optIn: PreviewOptInView | null =
    optInRaw === null
      ? null
      : {
          origin: optInRaw.origin,
          attemptedUrl: optInRaw.attemptedUrl,
          hint: PREVIEW_OPT_IN_HINT,
        };
  const pickerActive = ui?.pickerActive === true;
  const loaded = ui?.loaded === true;
  const loading = bridgeAvailable && !loaded && !archived;
  const unavailableHint = !bridgeAvailable ? PREVIEW_UNAVAILABLE_HINT : null;
  const archivedHint = archived ? PREVIEW_ARCHIVED_HINT : null;
  const canBase = bridgeAvailable && !archived;
  const canTogglePicker =
    canBase && (pickerActive || status === "ready");
  let pickerDisabledReason: string | null = null;
  if (!bridgeAvailable) pickerDisabledReason = PREVIEW_UNAVAILABLE_HINT;
  else if (archived) pickerDisabledReason = PREVIEW_ARCHIVED_HINT;
  else if (!pickerActive && status !== "ready") {
    pickerDisabledReason = "Load a page before selecting an element.";
  }
  const canOpenExternal =
    canBase &&
    status !== "blank" &&
    url !== null &&
    /^https?:\/\//i.test(url);
  let openExternalDisabledReason: string | null = null;
  if (!bridgeAvailable) openExternalDisabledReason = PREVIEW_UNAVAILABLE_HINT;
  else if (archived) openExternalDisabledReason = PREVIEW_ARCHIVED_HINT;
  else if (status === "blank" || url === null) {
    openExternalDisabledReason = "Load a page before opening it externally.";
  } else if (!/^https?:\/\//i.test(url)) {
    openExternalDisabledReason = "Only http(s) preview URLs can be opened externally.";
  }
  let statusMessage: string | null = null;
  if (status === "loading") statusMessage = "Loading…";
  else if (status === "stopped") {
    statusMessage = "Stopped. The page is unloaded. Press Reload to load it again.";
  } else if (status === "error") {
    statusMessage = state?.lastError ?? "The page failed to load.";
  }

  const empty =
    loaded &&
    !archived &&
    status === "blank" &&
    url === null;

  const selectionCard =
    ui?.selection != null
      ? buildSelectionCardView(ui.selection, ui.selectionMetadataOnly)
      : null;

  return {
    taskId,
    bridgeAvailable,
    loaded,
    archived,
    status,
    url,
    device,
    devices: PREVIEW_DEVICE_ORDER.map(preset => ({
      preset,
      label: PREVIEW_DEVICE_LABELS[preset],
      width: PREVIEW_DEVICES[preset].width,
      height: PREVIEW_DEVICES[preset].height,
      active: preset === device,
    })),
    canGo: canBase,
    canBack: canBase && historyIndex > 0,
    canForward: canBase && historyIndex >= 0 && historyIndex < history.length - 1,
    canReload:
      canBase &&
      (url !== null ||
        status === "stopped" ||
        (status === "blocked" &&
          blocked !== null &&
          blocked.reason === "external_https_requires_opt_in" &&
          blocked.origin !== null &&
          (state?.externalAllowedOrigins ?? []).includes(blocked.origin))),
    canStop: canBase && (status === "loading" || status === "ready"),
    pickerActive,
    canTogglePicker,
    pickerDisabledReason,
    pickerLabel: pickerActive ? "Cancel picker" : "Select element",
    canOpenExternal,
    openExternalDisabledReason,
    externalAllowedOrigins: state?.externalAllowedOrigins ?? [],
    blocked,
    optIn,
    empty,
    loading,
    unavailableHint,
    archivedHint,
    statusMessage,
    error: ui?.error ?? null,
    stagingError: ui?.stagingError ?? null,
    statusNotice: ui?.statusNotice ?? null,
    selectionCard,
    stagedCount: ui?.staged.length ?? 0,
    maxAttachments: options.maxAttachments ?? PREVIEW_LIMITS.maxAttachmentsPerMessage,
    pickerHint: PREVIEW_PICKER_HINT,
  };
}

export interface PreviewChipView {
  attachmentId: string;
  selector: string;
  url: string;
  tag: string;
  role: string | null;
  capturedAt: string;
  metadataOnly: boolean;
  shortHash: string;
  blockBytes: number;
  excerptBytes: number;
  truncated: boolean;
  redacted: boolean;
}

export interface PreviewComposerStagingView {
  taskId: string;
  chips: readonly PreviewChipView[];
  count: number;
  maxAttachments: number;
  atLimit: boolean;
  notice: string;
  error: string | null;
  hasExcerptChip: boolean;
  hasMetadataOnlyChip: boolean;
}

export function buildComposerStagingView(
  taskId: string,
  ui: PreviewTaskUiState | null,
  options: { maxAttachments?: number } = {},
): PreviewComposerStagingView {
  const maxAttachments =
    options.maxAttachments ?? PREVIEW_LIMITS.maxAttachmentsPerMessage;
  const chips: PreviewChipView[] = (ui?.staged ?? []).map(chip => {
    const attachment = chip.attachment;
    return {
      attachmentId: attachment.attachmentId,
      selector: attachment.selector,
      url: attachment.url,
      tag: attachment.tag,
      role: attachment.role,
      capturedAt: attachment.capturedAt,
      metadataOnly: chip.metadataOnly,
      shortHash: attachment.hashes.snippetSha256.slice(0, 12),
      blockBytes: chip.blockBytes,
      excerptBytes:
        chip.metadataOnly || attachment.excerpt === undefined
          ? 0
          : utf8ByteLength(attachment.excerpt.accessibleName) +
            utf8ByteLength(attachment.excerpt.visibleText) +
            utf8ByteLength(attachment.excerpt.outerHTMLSnippet),
      truncated:
        attachment.truncated.accessibleName ||
        attachment.truncated.visibleText ||
        attachment.truncated.snippet,
      redacted: attachment.redacted,
    };
  });
  return {
    taskId,
    chips,
    count: chips.length,
    maxAttachments,
    atLimit: chips.length >= maxAttachments,
    notice: PREVIEW_ATTACHMENT_NOTICE,
    error: ui?.stagingError ?? null,
    hasExcerptChip: chips.some(chip => !chip.metadataOnly),
    hasMetadataOnlyChip: chips.some(chip => chip.metadataOnly),
  };
}
