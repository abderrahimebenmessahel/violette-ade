/**
 * Dependencies passed from the Theia backend automation service to the
 * build-time E2E control adapter. The normal build's `e2e-control.ts` stub
 * returns null and has no control handlers at all.
 */
import type {
  AutomationControlBinding,
  AutomationReadBackend,
} from "@novaade/automation-api/server";
import type { AdeBackendServer } from "../server";

export interface AutomationE2eControlDeps {
  server: AdeBackendServer;
  readBackend: AutomationReadBackend;
  stateDir: string;
}

export type AutomationE2eControlFactory = (
  deps: AutomationE2eControlDeps,
) => AutomationControlBinding | null;
