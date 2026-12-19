/**
 * Background-run notification classification.
 *
 * Notifications carry only the task id, a sanitized/truncated task title and
 * the event category. They never include prompt text, file content, tool
 * arguments, Canon rows, or another task's data.
 */
import type { EventEnvelope } from "../../common/contracts";
import type { TaskNotificationKind } from "./types";

export interface EventNotificationClass {
  kind: TaskNotificationKind;
  attention: boolean;
  terminal: boolean;
  blocked: boolean;
}

export function classifyEventNotification(
  event: EventEnvelope,
): EventNotificationClass | null {
  switch (event.type) {
    case "tool.approval_requested":
      return { kind: "approval_requested", attention: true, terminal: false, blocked: false };
    case "run.blocked":
      return { kind: "run_blocked", attention: true, terminal: false, blocked: true };
    case "tool.outcome_unknown":
      return { kind: "run_blocked", attention: true, terminal: false, blocked: true };
    case "run.completed":
    case "run.cancelled":
      return { kind: "run_finished", attention: true, terminal: true, blocked: false };
    case "run.failed": {
      const failure = event.payload.error;
      const reason = failure?.details?.["reason"];
      return {
        kind: reason === "app_closed" ? "run_interrupted" : "run_finished",
        attention: true,
        terminal: true,
        blocked: false,
      };
    }
    default:
      return null;
  }
}

/** Sanitized/truncated notification title (never paths or content). */
export function sanitizeNotificationTitle(title: string): string {
  const cleaned = title
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const fallback = cleaned.length > 0 ? cleaned : "Task";
  const chars = Array.from(fallback);
  if (chars.length <= 80) return fallback;
  return `${chars.slice(0, 79).join("")}…`;
}

export function isTerminalRunEvent(event: EventEnvelope): boolean {
  return (
    event.type === "run.completed" ||
    event.type === "run.cancelled" ||
    event.type === "run.failed"
  );
}
