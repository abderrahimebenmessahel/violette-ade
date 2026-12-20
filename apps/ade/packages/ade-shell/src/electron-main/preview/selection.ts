/**
 * Main-process processing of the raw picker result.
 *
 * The injected picker runs in an isolated world and returns bounded raw DOM
 * strings. Main never trusts that result: it validates types, strips control
 * characters, redacts secret-like values, truncates at UTF-8 code-point
 * boundaries, clamps geometry, hashes the redacted/truncated bytes, and only
 * then returns an `ElementSelection` to the trusted renderer.
 */
import { randomUUID } from "node:crypto";
import {
  PREVIEW_DEVICES,
  PREVIEW_LIMITS,
  previewError,
  type ElementRedaction,
  type ElementSelection,
  type PreviewDevicePreset,
  type PreviewRect,
  type SelectorStrategy,
} from "../../common/preview";
import {
  collapseSingleLine,
  collapseWhitespace,
  mergeRedactions,
  normalizeCapturedText,
  redactText,
  sha256Hex,
  truncateChars,
  truncateUtf8,
} from "./redaction";

export interface RawPageRedaction {
  kind: string;
  count: number;
}

export interface RawPickerSelection {
  status?: "selected";
  selector?: unknown;
  selectorStrategy?: unknown;
  domPath?: unknown;
  tag?: unknown;
  role?: unknown;
  accessibleName?: unknown;
  visibleText?: unknown;
  outerHTMLSnippet?: unknown;
  boundingBox?: unknown;
  viewport?: unknown;
  truncated?: unknown;
  pageRedactions?: unknown;
}

export interface SelectionProcessContext {
  taskId: string;
  /** Sanitized origin + pathname only. */
  url: string;
  device: PreviewDevicePreset;
  capturedAt?: string;
  selectionId?: string;
  extraSecrets?: readonly string[];
}

const STRATEGIES: readonly SelectorStrategy[] = ["data-testid", "id", "name", "css-path"];

const RAW_CAPS = {
  selector: 8 * 1024,
  domPath: 16 * 1024,
  accessibleName: 16 * 1024,
  visibleText: 32 * 1024,
  outerHTMLSnippet: 64 * 1024,
  tag: 256,
  role: 256,
} as const;

export function processRawPickerSelection(
  rawInput: unknown,
  context: SelectionProcessContext,
): ElementSelection {
  if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) {
    throw previewError("PREVIEW_CONTEXT_INVALID", "The picker returned no selection.");
  }
  const raw = rawInput as RawPickerSelection;
  if (raw.status !== undefined && raw.status !== "selected") {
    throw previewError("PREVIEW_CONTEXT_INVALID", "The picker did not return a selection.");
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(context.taskId)) {
    throw previewError("PREVIEW_TASK_NOT_FOUND", "The task id is invalid.");
  }
  const url = sanitizeSelectionUrl(context.url);
  const device = context.device;
  const deviceSize = PREVIEW_DEVICES[device] ?? PREVIEW_DEVICES.desktop;
  const secrets = context.extraSecrets ?? [];

  const selectorRaw = clipRaw(raw.selector, RAW_CAPS.selector);
  const domPathRaw = clipRaw(raw.domPath, RAW_CAPS.domPath);
  const nameRaw = clipRaw(raw.accessibleName, RAW_CAPS.accessibleName);
  const visibleRaw = clipRaw(raw.visibleText, RAW_CAPS.visibleText);
  const snippetRaw = clipRaw(raw.outerHTMLSnippet, RAW_CAPS.outerHTMLSnippet);
  const tagRaw = clipRaw(raw.tag, RAW_CAPS.tag);
  const roleRaw = clipRaw(raw.role, RAW_CAPS.role);
  const pageTruncated = parseTruncatedFlags(raw.truncated);

  const selectorNormalized = normalizeLineBreaks(normalizeCapturedText(selectorRaw.value)).trim();
  const selectorRedacted = redactText("selector", selectorNormalized, secrets);
  const selector = truncateChars(
    selectorRedacted.value.length > 0 ? selectorRedacted.value : "body",
    PREVIEW_LIMITS.maxSelectorChars,
  );
  const strategy =
    typeof raw.selectorStrategy === "string" &&
    (STRATEGIES as readonly string[]).includes(raw.selectorStrategy)
      ? (raw.selectorStrategy as SelectorStrategy)
      : "css-path";

  const domPathNormalized = normalizeLineBreaks(normalizeCapturedText(domPathRaw.value)).trim();
  const domPathRedacted = redactText("domPath", domPathNormalized, secrets);
  const domPath = truncateChars(domPathRedacted.value, PREVIEW_LIMITS.maxDomPathChars);

  const tagNormalized = collapseSingleLine(normalizeCapturedText(tagRaw.value)).toLowerCase();
  const tag = truncateChars(tagNormalized.length > 0 ? tagNormalized : "unknown", PREVIEW_LIMITS.maxTagChars);

  let role: string | null = null;
  if (typeof raw.role === "string" && raw.role.length > 0) {
    const normalizedRole = collapseSingleLine(normalizeCapturedText(raw.role));
    if (normalizedRole.length > 0) {
      const redactedRole = redactText("selector", normalizedRole, secrets).value;
      role = truncateChars(redactedRole, PREVIEW_LIMITS.maxRoleChars);
    }
  }

  const accessibleNameRedacted = redactText(
    "accessibleName",
    collapseSingleLine(normalizeCapturedText(nameRaw.value)),
    secrets,
  );
  const accessibleNameTrunc = truncateUtf8(
    accessibleNameRedacted.value,
    PREVIEW_LIMITS.maxAccessibleNameBytes,
  );

  const visibleTextRedacted = redactText(
    "visibleText",
    collapseWhitespace(normalizeCapturedText(visibleRaw.value)),
    secrets,
  );
  const visibleTextTrunc = truncateUtf8(
    visibleTextRedacted.value,
    PREVIEW_LIMITS.maxVisibleTextBytes,
  );

  const snippetRedacted = redactText(
    "outerHTMLSnippet",
    normalizeCapturedText(snippetRaw.value),
    secrets,
  );
  const snippetTrunc = truncateUtf8(
    snippetRedacted.value,
    PREVIEW_LIMITS.maxOuterHtmlBytes,
  );

  const viewport = parseViewport(raw.viewport, deviceSize);
  const boundingBox = clampBoundingBox(raw.boundingBox, viewport);

  const redactions = mergeRedactions(
    parsePageRedactions(raw.pageRedactions),
    selectorRedacted.redactions,
    domPathRedacted.redactions,
    accessibleNameRedacted.redactions,
    visibleTextRedacted.redactions,
    snippetRedacted.redactions,
  );

  const accessibleName = accessibleNameTrunc.value;
  const visibleText = visibleTextTrunc.value;
  const outerHTMLSnippet = snippetTrunc.value;
  const sizes = {
    accessibleNameBytes: Buffer.byteLength(accessibleName, "utf8"),
    visibleTextBytes: Buffer.byteLength(visibleText, "utf8"),
    snippetBytes: Buffer.byteLength(outerHTMLSnippet, "utf8"),
  };

  return {
    version: 1,
    selectionId: context.selectionId ?? randomUUID(),
    taskId: context.taskId,
    capturedAt: context.capturedAt ?? new Date().toISOString(),
    url,
    selector,
    selectorStrategy: strategy,
    domPath,
    tag,
    role,
    boundingBox,
    viewport,
    device,
    accessibleName,
    visibleText,
    outerHTMLSnippet,
    hashes: {
      snippetSha256: sha256Hex(outerHTMLSnippet),
      visibleTextSha256: sha256Hex(visibleText),
      accessibleNameSha256: sha256Hex(accessibleName),
    },
    sizes,
    truncated: {
      accessibleName:
        pageTruncated.accessibleName || nameRaw.clipped || accessibleNameTrunc.truncated,
      visibleText: pageTruncated.visibleText || visibleRaw.clipped || visibleTextTrunc.truncated,
      snippet: pageTruncated.snippet || snippetRaw.clipped || snippetTrunc.truncated,
    },
    redactions,
    localOnly: true,
  };
}

export function sanitizeSelectionUrl(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw previewError("PREVIEW_INVALID_URL", "The preview page has no URL.");
  }
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw previewError("PREVIEW_INVALID_URL", "The preview page URL is invalid.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw previewError("PREVIEW_INVALID_URL", "The preview page URL scheme is not allowed.");
  }
  const sanitized = `${url.protocol}//${url.host}${url.pathname}`;
  if (sanitized.length > PREVIEW_LIMITS.maxUrlChars) {
    return sanitized.slice(0, PREVIEW_LIMITS.maxUrlChars);
  }
  return sanitized;
}

function clipRaw(value: unknown, maxChars: number): { value: string; clipped: boolean } {
  if (typeof value !== "string") return { value: "", clipped: false };
  if (value.length <= maxChars) return { value, clipped: false };
  return { value: value.slice(0, maxChars), clipped: true };
}

function normalizeLineBreaks(value: string): string {
  return value.replace(/\n+/g, " ");
}

function parseTruncatedFlags(value: unknown): {
  accessibleName: boolean;
  visibleText: boolean;
  snippet: boolean;
} {
  if (typeof value !== "object" || value === null) {
    return { accessibleName: false, visibleText: false, snippet: false };
  }
  const record = value as Record<string, unknown>;
  return {
    accessibleName: record.accessibleName === true,
    visibleText: record.visibleText === true,
    snippet: record.snippet === true,
  };
}

function parsePageRedactions(value: unknown): ElementRedaction[] {
  if (!Array.isArray(value)) return [];
  const result: ElementRedaction[] = [];
  for (const entry of value.slice(0, 32)) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.kind !== "string" || record.kind.length === 0) continue;
    const count =
      typeof record.count === "number" && Number.isFinite(record.count) && record.count > 0
        ? Math.min(10_000, Math.floor(record.count))
        : 1;
    result.push({ field: "outerHTMLSnippet", kind: record.kind, count });
  }
  return result;
}

function parseViewport(
  value: unknown,
  fallback: { width: number; height: number },
): { width: number; height: number; devicePixelRatio: number } {
  const record =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const width = finitePositive(record.width, fallback.width);
  const height = finitePositive(record.height, fallback.height);
  const dpr = finitePositive(record.devicePixelRatio, 1);
  return {
    width: Math.min(width, 16_384),
    height: Math.min(height, 16_384),
    devicePixelRatio: Math.min(dpr, 16),
  };
}

function clampBoundingBox(
  value: unknown,
  viewport: { width: number; height: number; devicePixelRatio: number },
): PreviewRect {
  const record =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const rawX = finiteNonNegative(record.x, 0);
  const rawY = finiteNonNegative(record.y, 0);
  const rawWidth = finiteNonNegative(record.width, 0);
  const rawHeight = finiteNonNegative(record.height, 0);
  const x = Math.min(rawX, viewport.width);
  const y = Math.min(rawY, viewport.height);
  const right = Math.min(rawX + rawWidth, viewport.width);
  const bottom = Math.min(rawY + rawHeight, viewport.height);
  return {
    x,
    y,
    width: Math.max(0, right - x),
    height: Math.max(0, bottom - y),
  };
}

function finitePositive(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function finiteNonNegative(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}
