import { ContainerModule } from 'inversify';
import { ConnectionHandler } from '@theia/core/lib/common/messaging/handler';
import { RpcConnectionHandler } from '@theia/core/lib/common/messaging/proxy-factory';
import { GATE_RUNTIME_PATH, GateRuntimeClient } from '../common/protocol';
import { GateRuntimeServer } from './server';

export default new ContainerModule(bind => {
    bind(GateRuntimeServer).toSelf().inSingletonScope();

    bind(ConnectionHandler).toDynamicValue(context =>
        new RpcConnectionHandler<GateRuntimeClient>(GATE_RUNTIME_PATH, client => {
            const server = context.container.get<GateRuntimeServer>(GateRuntimeServer);
            return server.createSession(client);
        })
    ).inSingletonScope();
});
