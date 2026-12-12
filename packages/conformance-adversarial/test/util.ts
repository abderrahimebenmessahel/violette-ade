import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CANON_VERSION,
  buildEventDraft,
  computeCanonRowHash,
  validateEventEnvelope,
  type EventPayloads,
  type EventType,
} from "@novaade/contracts";

export const PROJECT_ID = "review-project";
export const TASK_ID = "review-task";

export async function newDir(name: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `novaade-adv-${name}-`));
}

export const CONFIG = {
  objective: "adversarial review",
  message: "make the requested change",
};

export type ReopenResult =
  | { ok: true; system: Awaited<ReturnType<typeof import("@novaade/conformance").referenceTarget.create>> }
  | { ok: false; code: string | undefined; message: string };

/** Reopens a branch and turns the failure into data instead of a throw. */
export async function tryReopen(dir: string): Promise<ReopenResult> {
  const { referenceTarget } = await import("@novaade/conformance");
  try {
    return { ok: true, system: await referenceTarget.create({ dir }) };
  } catch (error) {
    return {
      ok: false,
      code: (error as { code?: string }).code,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

interface RowShape {
  rowIndex: number;
  rowHash: string;
  envelope: { seq: number };
}

/** Reads the last row of the branch file (or null when absent/empty). */
export async function lastRow(canonPath: string): Promise<RowShape | null> {
  try {
    const text = await readFile(canonPath, "utf8");
    if (!text.endsWith("\n")) throw new Error(`branch tail is not newline-terminated: ${canonPath}`);
    const lines = text.slice(0, -1).split("\n");
    const line = lines[lines.length - 1];
    if (line === undefined || line.length === 0) return null;
    return JSON.parse(line) as RowShape;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return null;
    throw error;
  }
}

/**
 * Appends a well-formed, chain-correct row to the branch. This models a torn
 * *multi-event* recovery: the runtime wrote this row and then died before the
 * event that should have followed it.
 */
export async function appendRow<T extends EventType>(
  appendBytes: (bytes: string) => Promise<void>,
  canonPath: string,
  type: T,
  payload: EventPayloads[T],
  runId: string,
): Promise<number> {
  const previous = await lastRow(canonPath);
  const seq = previous === null ? 0 : previous.rowIndex + 1;
  const prevHash = previous === null ? null : previous.rowHash;
  const draft = buildEventDraft<T>({
    type,
    payload,
    eventId: randomUUID(),
    projectId: PROJECT_ID,
    taskId: TASK_ID,
    runId,
    timestamp: new Date().toISOString(),
    commandId: null,
  });
  const envelope = { ...draft, seq, canonRef: { branchId: "main", rowIndex: seq } };
  const check = validateEventEnvelope(envelope);
  if (!check.ok) throw new Error(`fabricated envelope invalid: ${JSON.stringify(check.issues)}`);
  const rowHash = computeCanonRowHash(CANON_VERSION, "main", seq, prevHash, envelope as never);
  const row = {
    canonVersion: CANON_VERSION,
    branchId: "main",
    rowIndex: seq,
    prevRowHash: prevHash,
    rowHash,
    envelope,
  };
  await appendBytes(`${JSON.stringify(row)}\n`);
  return seq;
}
