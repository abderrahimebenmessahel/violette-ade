import { inject, injectable } from "inversify";
import {
  CommandContribution,
  CommandRegistry,
} from "@theia/core/lib/common/command";
import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { FrontendApplication } from "@theia/core/lib/browser/frontend-application";
import { ApplicationShell } from "@theia/core/lib/browser/shell/application-shell";
import { AdeShellWidget } from "./widget";
import { AdeRuntimeClient } from "./client";
import { MultiTaskUiService } from "./task-ui-service";

export const OPEN_SHELL_COMMAND = "novaade:open";
export const OPEN_TERMINAL_COMMAND = "novaade:terminal";
export const OPEN_PROJECT_COMMAND = "novaade:open-project";

@injectable()
export class AdeContribution implements FrontendApplicationContribution, CommandContribution {
  constructor(
    @inject(AdeShellWidget) protected readonly widget: AdeShellWidget,
    @inject(ApplicationShell) protected readonly shell: ApplicationShell,
    @inject(AdeRuntimeClient) protected readonly client: AdeRuntimeClient,
    @inject(MultiTaskUiService) protected readonly multiTask: MultiTaskUiService,
  ) {}

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(
      { id: OPEN_SHELL_COMMAND, label: "Nova ADE: Open Task Console" },
      { execute: () => this.showWidget() },
    );
    commands.registerCommand(
      { id: OPEN_PROJECT_COMMAND, label: "Nova ADE: Open Project Folder" },
      { execute: () => this.widget.openProject() },
    );
    commands.registerCommand(
      { id: OPEN_TERMINAL_COMMAND, label: "Nova ADE: Open User Terminal" },
      { execute: () => this.widget.openTerminal() },
    );
  }

  async initializeLayout(app: FrontendApplication): Promise<void> {
    await app.shell.addWidget(this.widget, { area: "left", rank: 1000 });
    app.shell.resize(480, "left");
  }

  async onStart(app: FrontendApplication): Promise<void> {
    // A page reload replaces this marker. The packaged restart evidence uses
    // it to prove recovery without a reload.
    (window as unknown as { __novaAdeBoot?: unknown }).__novaAdeBoot = {
      at: Date.now(),
      timeOrigin: performance.timeOrigin,
      href: window.location.href,
      task: new URLSearchParams(window.location.search).get("novaTask") ?? null,
    };
    this.widget.installTestHooks();
    try {
      // Probe the backend first: a multi-task backend switches the runtime
      // client into multi-task mode so the legacy single-task projection does
      // not run against the multi-task state shape.
      await this.multiTask.initialize();
    } catch (error) {
      console.error("[novaade-shell] multi-task probe failed", error);
    }
    try {
      await this.client.initialize();
    } catch (error) {
      console.error("[novaade-shell] startup failed", error);
    }
    try {
      await this.showWidget();
    } catch (error) {
      console.error("[novaade-shell] failed to reveal shell", error);
    }
  }

  onStop(): void {
    this.multiTask.dispose();
    this.client.dispose();
  }

  protected async showWidget(): Promise<void> {
    if (!this.widget.isAttached) {
      await this.shell.addWidget(this.widget, { area: "left", rank: 1000 });
    }
    await this.shell.activateWidget(this.widget.id);
    this.shell.resize(480, "left");
  }
}
