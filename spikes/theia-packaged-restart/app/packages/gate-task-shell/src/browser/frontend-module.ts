import { ContainerModule } from 'inversify';
import { CommandContribution } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { GateConsoleContribution } from './contribution';
import { TaskConsoleWidget } from './task-console-widget';
import { TaskRuntimeClient } from './runtime-client';
import { ConnectionTokenRefreshAdapter } from './token-refresh-adapter';

export default new ContainerModule(bind => {
    bind(ConnectionTokenRefreshAdapter).toSelf().inSingletonScope();
    bind(TaskRuntimeClient).toSelf().inSingletonScope();
    bind(TaskConsoleWidget).toSelf();
    bind(GateConsoleContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(GateConsoleContribution);
    bind(CommandContribution).toService(GateConsoleContribution);
});
