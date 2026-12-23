import { inject, injectable } from "inversify";
import {
  CommandContribution,
  CommandRegistry,
} from "@theia/core/lib/common/command";
import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { FrontendApplication } from "@theia/core/lib/browser/frontend-application";
import { ApplicationShell } from "@theia/core/lib/browser/shell/application-shell";
import { WidgetManager } from "@theia/core/lib/browser/widget-manager";
import { AdeShellWidget } from "./widget";
import { AdeRuntimeClient } from "./client";
import { MultiTaskUiService } from "./task-ui-service";

export const OPEN_SHELL_COMMAND = "violette:open";
export const OPEN_TERMINAL_COMMAND = "violette:terminal";
export const OPEN_PROJECT_COMMAND = "violette:open-project";

@injectable()
export class AdeContribution implements FrontendApplicationContribution, CommandContribution {
  constructor(
    @inject(AdeShellWidget) protected readonly widget: AdeShellWidget,
    @inject(ApplicationShell) protected readonly shell: ApplicationShell,
    @inject(WidgetManager) protected readonly widgetManager: WidgetManager,
    @inject(AdeRuntimeClient) protected readonly client: AdeRuntimeClient,
    @inject(MultiTaskUiService) protected readonly multiTask: MultiTaskUiService,
  ) {}

  registerCommands(commands: CommandRegistry): void {
    commands.registerCommand(
      { id: OPEN_SHELL_COMMAND, label: "Violette ADE: Open Task Console" },
      { execute: () => this.showWidget() },
    );
    commands.registerCommand(
      { id: OPEN_PROJECT_COMMAND, label: "Violette ADE: Open Project Folder" },
      { execute: () => this.widget.openProject() },
    );
    commands.registerCommand(
      { id: OPEN_TERMINAL_COMMAND, label: "Violette ADE: Open User Terminal" },
      { execute: () => this.widget.openTerminal() },
    );
  }

  async initializeLayout(app: FrontendApplication): Promise<void> {
    const widget = await this.widgetManager.getOrCreateWidget(AdeShellWidget.ID);
    await app.shell.addWidget(widget, { area: "left", rank: 1000 });
    app.shell.resize(480, "left");
  }

  /**
   * Runs once the layout (restored or default) is in place. Ensure the shell
   * widget is attached, revealed and sized, including when a restored layout
   * recreated it through the WidgetManager factory.
   */
  async onDidInitializeLayout(_app: FrontendApplication): Promise<void> {
    try {
      await this.showWidget();
    } catch (error) {
      console.error("[violette-shell] failed to reveal shell", error);
    }
  }

  async onStart(app: FrontendApplication): Promise<void> {
    // A page reload replaces this marker. The packaged restart evidence uses
    // it to prove recovery without a reload.
    (window as unknown as { __violetteAdeBoot?: unknown }).__violetteAdeBoot = {
      at: Date.now(),
      timeOrigin: performance.timeOrigin,
      href: window.location.href,
      task: new URLSearchParams(window.location.search).get("violetteTask") ?? null,
    };
    this.widget.installTestHooks();
    try {
      // Probe the backend first: a multi-task backend switches the runtime
      // client into multi-task mode so the legacy single-task projection does
      // not run against the multi-task state shape.
      await this.multiTask.initialize();
    } catch (error) {
      console.error("[violette-shell] multi-task probe failed", error);
    }
    try {
      await this.client.initialize();
    } catch (error) {
      console.error("[violette-shell] startup failed", error);
    }
  }

  onStop(): void {
    this.multiTask.dispose();
    this.client.dispose();
  }

  protected async showWidget(): Promise<void> {
    const widget = await this.widgetManager.getOrCreateWidget(AdeShellWidget.ID);
    if (!widget.isAttached) {
      await this.shell.addWidget(widget, { area: "left", rank: 1000 });
    }
    await this.shell.activateWidget(widget.id);
    this.shell.resize(480, "left");
  }
}
