/**
 * Installs the packaged E2E control surface after the frontend starts.
 *
 * In a normal build `E2E_BUILD` is `false`, so `installE2EControl` returns
 * immediately and `window.__violetteE2E` never exists.
 */
import { inject, injectable } from "inversify";
import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { AdeRuntimeClient } from "./client";
import { installE2EControl } from "./e2e-control";
import { TheiaEditorAdapter, TheiaTerminalAdapter } from "./theia-adapters";

@injectable()
export class E2eContribution implements FrontendApplicationContribution {
  constructor(
    @inject(AdeRuntimeClient) protected readonly client: AdeRuntimeClient,
    @inject(TheiaTerminalAdapter) protected readonly terminals: TheiaTerminalAdapter,
    @inject(TheiaEditorAdapter) protected readonly editor: TheiaEditorAdapter,
  ) {}

  async initialize(): Promise<void> {
    await installE2EControl({
      service: this.client.backend,
      terminals: this.terminals,
      editor: this.editor,
      state: () => this.client.state,
    });
  }
}
