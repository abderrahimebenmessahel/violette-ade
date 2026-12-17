import { ContainerModule } from "inversify";
import { ConnectionHandler } from "@theia/core/lib/common/messaging/handler";
import { RpcConnectionHandler } from "@theia/core/lib/common/messaging/proxy-factory";
import { BackendApplicationContribution } from "@theia/core/lib/node/backend-application";
import { ADE_BACKEND_PATH, type AdeFrontendClient } from "../common/rpc";
import { AdeBackendServer } from "./server";
import { AdeAutomationService } from "./automation/automation-service";

export default new ContainerModule(bind => {
    bind(AdeBackendServer).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AdeBackendServer);
    bind(AdeAutomationService).toSelf().inSingletonScope();
    bind(BackendApplicationContribution).toService(AdeAutomationService);

    bind(ConnectionHandler).toDynamicValue(context =>
        new RpcConnectionHandler<AdeFrontendClient>(ADE_BACKEND_PATH, client => {
            const server = context.container.get<AdeBackendServer>(AdeBackendServer);
            return server.createSession(client);
        })
    ).inSingletonScope();
});
