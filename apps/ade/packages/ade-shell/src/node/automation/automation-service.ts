/**
 * Theia backend automation adapter service.
 *
 * Automation is disabled by default. A normal build can enable only the
 * read-only diagnostics profile at launch (`VIOLETTE_AUTOMATION=read-only` or
 * `--violette-automation=read-only`). E2E control requires BOTH the designated
 * E2E build (`E2E_BUILD === true`, replaced by `scripts/build-e2e.mjs`) and the
 * runtime E2E launch gates (`VIOLETTE_E2E=1` plus a project root) AND
 * `VIOLETTE_AUTOMATION=e2e`.
 *
 * Every product action the adapter exposes calls the existing AdeBackendServer
 * methods, which drive the real A3 sidecar through the product client. This
 * module never imports RuntimeCore, never opens a TCP port, never appends an
 * event, and never allocates a seq.
 */
import { inject, injectable } from "inversify";
import type { BackendApplicationContribution } from "@theia/core/lib/node/backend-application";
import {
  AutomationStartupError,
  createAutomationServer,
  defaultAutomationStateDir,
  redactText,
  type AutomationIpcServer,
  type AutomationProfile,
  type AutomationReadBackend,
} from "@violette/automation-api/server";
import type { EventEnvelope } from "../../common/contracts";
import { E2E_BUILD } from "../../common/e2e-build";
import { AdeBackendServer } from "../server";
import type { TaskSupervisor } from "../tasks/task-supervisor";
import { createTaskAutomationBackend } from "./task-automation-backend";
import { createAutomationE2eControl } from "./e2e-control";

/** Stable marker for normal-build read-only automation artifact checks. */
export const AUTOMATION_ADAPTER_MARKER = "violette-automation-adapter-readonly";

export type AutomationLaunchResolution =
  | { enabled: false }
  | { enabled: true; profile: AutomationProfile };

export function resolveAutomationLaunch(input: {
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  e2e: { enabled: boolean; build: boolean };
}): AutomationLaunchResolution {
  const requested = readRequestedMode(input.env, input.argv);
  if (requested === null) return { enabled: false };
  if (requested === "read-only") return { enabled: true, profile: "read-only" };
  if (requested === "e2e") {
    // Build-time and runtime gates are both mandatory. The E2E control module
    // is also absent in a normal build, so this fails closed twice over.
    if (!E2E_BUILD || input.e2e.build !== true || input.e2e.enabled !== true) {
      return { enabled: false };
    }
    return { enabled: true, profile: "e2e" };
  }
  return { enabled: false };
}

function readRequestedMode(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): string | null {
  const fromEnv = env["VIOLETTE_AUTOMATION"];
  let raw: string | undefined = typeof fromEnv === "string" ? fromEnv : undefined;
  if (raw === undefined) {
    for (const value of argv) {
      if (value.startsWith("--violette-automation=")) {
        raw = value.slice("--violette-automation=".length);
        break;
      }
    }
  }
  if (raw === undefined) {
    for (let index = 0; index < argv.length; index += 1) {
      if (argv[index] === "--violette-automation") {
        const next = argv[index + 1];
        if (typeof next === "string" && !next.startsWith("--")) raw = next;
        break;
      }
    }
  }
  if (raw === undefined) return null;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized.length === 0 ||
    normalized === "0" ||
    normalized === "false" ||
    normalized === "off" ||
    normalized === "disabled"
  ) {
    return null;
  }
  return normalized;
}

@injectable()
export class AdeAutomationService implements BackendApplicationContribution {
  protected automation: AutomationIpcServer | null = null;

  constructor(@inject(AdeBackendServer) protected readonly server: AdeBackendServer) {}

  async onStart(): Promise<void> {
    try {
      await this.startAutomation();
    } catch (error) {
      this.automation = null;
      const message = error instanceof Error ? error.message : String(error);
      this.log(`disabled: ${redactText(message, [], 256)}`);
    }
  }

  async onStop(): Promise<void> {
    const automation = this.automation;
    this.automation = null;
    if (automation !== null) {
      await automation.stop().catch(() => undefined);
    }
  }

  protected async startAutomation(): Promise<void> {
    // The initial project restore must settle before the supervisor is
    // detected, so Automation 1.1 starts on the task-scoped backend and sees
    // restored tasks before accepting commands.
    await this.server.whenReady();
    const e2e = await this.server.getE2eInfo();
    const launch = resolveAutomationLaunch({
      env: process.env,
      argv: process.argv,
      e2e: { enabled: e2e.enabled, build: e2e.build },
    });
    if (!launch.enabled) return;

    const stateDir = defaultAutomationStateDir(process.env);
    const supervisor = readTaskSupervisor(this.server);
    const legacyBackend: AutomationReadBackend = {
      snapshot: () => this.server.automationSnapshot(),
      providerSettings: () => this.server.providerSettings.getSettings(),
      getReview: toolCallId => this.server.getReview(toolCallId),
      onDurableEvent: listener =>
        this.server.onDurableEvent(event => listener(event as EventEnvelope)),
    };
    const backend: AutomationReadBackend =
      supervisor === null
        ? legacyBackend
        : createTaskAutomationBackend({
            supervisor,
            providerSettings: () => this.server.providerSettings.getSettings(),
            // Synchronous backend identity; `getBackendInfo()` awaits the
            // Theia server address, which only resolves after every
            // BackendApplicationContribution.onStart has returned.
            backendInfo: this.server.automationSnapshot().backend,
            // Supervisor events are authoritative in task mode; the legacy
            // event feed is not attached to avoid duplicate delivery.
          });

    let control = null;
    if (launch.profile === "e2e") {
      control = createAutomationE2eControl({
        server: this.server,
        readBackend: backend,
        stateDir,
        taskSupervisor: supervisor,
      });
      if (control === null) {
        throw new AutomationStartupError(
          "AUTOMATION_DISABLED",
          "E2E automation control adapter is not present in this build",
        );
      }
    }

    const automation = createAutomationServer({
      stateDir,
      profile: launch.profile,
      build: { e2e: E2E_BUILD },
      adapter: AUTOMATION_ADAPTER_MARKER,
      backend,
      control,
      log: line => this.log(line),
    });
    await automation.start();
    this.automation = automation;
    this.log(
      `enabled profile=${launch.profile} endpoint=${automation.endpoint} pid=${process.pid}`,
    );
  }

  protected log(message: string): void {
    console.info(`[violette-automation] ${message}`);
  }
}

/**
 * M2 exposes the per-project `TaskSupervisor` on `AdeBackendServer` (as a
 * `taskSupervisor` property or `getTaskSupervisor()` method). Until then the
 * Automation adapter keeps the legacy single-task backend unchanged.
 */
function readTaskSupervisor(server: AdeBackendServer): TaskSupervisor | null {
  const candidate = server as unknown as {
    taskSupervisor?: unknown;
    getTaskSupervisor?: unknown;
  };
  if (typeof candidate.getTaskSupervisor === "function") {
    const value = (candidate.getTaskSupervisor as () => unknown)();
    if (looksLikeTaskSupervisor(value)) return value;
  }
  if (looksLikeTaskSupervisor(candidate.taskSupervisor)) return candidate.taskSupervisor;
  return null;
}

function looksLikeTaskSupervisor(value: unknown): value is TaskSupervisor {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["listTasks"] === "function" &&
    typeof candidate["activate"] === "function" &&
    typeof candidate["onDurableEvent"] === "function" &&
    typeof candidate["createTask"] === "function"
  );
}
