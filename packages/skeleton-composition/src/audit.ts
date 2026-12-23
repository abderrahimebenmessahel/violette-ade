import type { CanonAuditSink } from "@violette/canon";
import type { ExecutionAuditSink } from "@violette/execution";

/**
 * One ordered audit sink shared by Canon and the execution layer.
 *
 * The frozen crash scenarios inspect protocol order through
 * `system.hooks.fsAudit()`: the pre-image fsync must precede `log.append`
 * `tool.started`, which must precede `tool.finished`, and so on. A2 and A4
 * record compatible operation names but A2 appends `@<rowIndex>` to the detail.
 * The adapter strips that suffix so one merged, ordered stream answers both.
 */
export interface AuditEntry {
  seq: number;
  op: string;
  path: string;
  detail: string | null;
}

export class CompositionAudit implements CanonAuditSink, ExecutionAuditSink {
  private readonly list: AuditEntry[] = [];

  record(op: string, path: string, detail: string | null = null): void {
    this.list.push({
      seq: this.list.length,
      op,
      path,
      detail: normalizeDetail(op, detail),
    });
  }

  get entries(): readonly AuditEntry[] {
    return this.list;
  }

  ops(): string[] {
    return this.list.map((entry) => entry.op);
  }

  indexOf(op: string, detail: string | null = null): number {
    for (let index = this.list.length - 1; index >= 0; index -= 1) {
      const entry = this.list[index];
      if (entry === undefined) continue;
      if (entry.op !== op) continue;
      if (detail !== null && entry.detail !== detail) continue;
      return index;
    }
    return -1;
  }
}

function normalizeDetail(op: string, detail: string | null): string | null {
  if (detail === null) return null;
  // A2: `${draft.type}@${rowIndex}`. The frozen kit compares `tool.started`.
  if (op === "log.append") {
    const at = detail.lastIndexOf("@");
    if (at > 0) return detail.slice(0, at);
  }
  return detail;
}
