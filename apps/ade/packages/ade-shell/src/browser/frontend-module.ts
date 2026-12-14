import { ContainerModule } from "inversify";
import { FrontendApplicationContribution } from "@theia/core/lib/browser/frontend-application-contribution";
import { CommandContribution } from "@theia/core/lib/common/command";
import { AdeContribution } from "./contribution";
import { AdeRuntimeClient } from "./client";
import { AdeShellWidget } from "./widget";
import { ConnectionTokenRefreshAdapter } from "./token-refresh-adapter";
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
  bind(AdeShellWidget).toSelf();
  bind(AdeContribution).toSelf().inSingletonScope();
  bind(FrontendApplicationContribution).toService(AdeContribution);
  bind(CommandContribution).toService(AdeContribution);
});
