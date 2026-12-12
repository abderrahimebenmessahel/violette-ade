import { ContainerModule } from 'inversify';
import { CommandContribution } from '@theia/core/lib/common/command';
import { FrontendApplicationContribution } from '@theia/core/lib/browser/frontend-application-contribution';
import { GateConsoleContribution } from './contribution';
import { TaskConsoleWidget } from './task-console-widget';
import { TaskRuntimeClient } from './runtime-client';

export default new ContainerModule(bind => {
    bind(TaskRuntimeClient).toSelf().inSingletonScope();
    bind(TaskConsoleWidget).toSelf();
    bind(GateConsoleContribution).toSelf().inSingletonScope();
    bind(FrontendApplicationContribution).toService(GateConsoleContribution);
    bind(CommandContribution).toService(GateConsoleContribution);
});
