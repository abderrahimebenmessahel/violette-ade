import { ContainerModule } from "inversify";
import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { WidgetFactory } from "@theia/core/lib/browser/widget-manager";
import { CommandContribution } from "@theia/core/lib/common/command";
import { AdeContribution } from "./contribution";
import { AdeRuntimeClient } from "./client";
import { AdeShellWidget } from "./widget";
import { ConnectionTokenRefreshAdapter } from "./token-refresh-adapter";
import { E2eContribution } from "./e2e-contribution";
import { PreviewBridgeProvider } from "./preview/theia-bridge";
import { MultiTaskUiService } from "./task-ui-service";
import {
  TheiaEditorAdapter,
  TheiaProjectDialogAdapter,
  TheiaTerminalAdapter,
} from "./theia-adapters";

export default new ContainerModule(bind => {
  bind(ConnectionTokenRefreshAdapter).toSelf().inSingletonScope();
  bind(TheiaProjectDialogAdapter).toSelf().inSingletonScope();
  bind(TheiaEditorAdapter).toSelf().inSingletonScope();
  bind(TheiaTerminalAdapter).toSelf().inSingletonScope();
  bind(AdeRuntimeClient).toSelf().inSingletonScope();
  bind(PreviewBridgeProvider).toSelf().inSingletonScope();
  bind(MultiTaskUiService).toSelf().inSingletonScope();
  bind(AdeShellWidget).toSelf().inSingletonScope();
  // Register the singleton shell widget with the Theia WidgetManager so the
  // layout restorer can describe and recreate it on restart. Without a factory
  // description the saved left-panel item has no widget and the sidebar
  // restores hidden after a packaged app relaunch.
  bind(WidgetFactory)
    .toDynamicValue(ctx => ({
      id: AdeShellWidget.ID,
      createWidget: () => ctx.container.get(AdeShellWidget),
    }))
    .inSingletonScope();
  bind(AdeContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(AdeContribution);
  bind(CommandContribution).toService(AdeContribution);
  // No-op unless the package was built with E2E_BUILD and launched with
  // VIOLETTE_E2E=1; the normal build never exposes the surface.
  bind(E2eContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(E2eContribution);
});
