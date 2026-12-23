/**
 * Normal-build E2E automation control stub.
 *
 * The designated E2E build (`scripts/build-e2e.mjs`) replaces this file with
 * the template under `packages/ade-shell/e2e/node/automation/e2e-control.ts`.
 * The normal package therefore contains no E2E control methods, no fault
 * adapter, and no control method names to expose.
 */
import type { AutomationControlBinding } from "@violette/automation-api/server";
import type { AutomationE2eControlDeps } from "./e2e-deps";

export function createAutomationE2eControl(
  _deps: AutomationE2eControlDeps,
): AutomationControlBinding | null {
  return null;
}
