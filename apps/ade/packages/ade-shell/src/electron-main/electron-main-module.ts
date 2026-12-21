import { ContainerModule } from "inversify";
import { RpcConnectionHandler } from "@theia/core/lib/common/messaging/proxy-factory";
import { ElectronMainApplication } from "@theia/core/lib/electron-main/electron-main-application";
import { ElectronConnectionHandler } from "@theia/core/lib/electron-main/messaging/electron-connection-handler";
import { PREVIEW_IPC_PATH, type PreviewIpcClient } from "../common/preview";
import { SupervisedElectronMainApplication } from "./supervised-application";
import { PreviewIpcServer } from "./preview/preview-ipc";

/**
 * The generated Electron entry loads this module after the core electron-main
 * module and before resolving ElectronMainApplication. This is the one
 * Electron-lifecycle override in the application.
 *
 * It also registers the browser-preview service on Theia's existing Electron
 * IPC RPC channel (renderer <-> Electron main).
 */
export default new ContainerModule((bind, unbind, isBound, rebind) => {
  rebind(ElectronMainApplication).to(SupervisedElectronMainApplication).inSingletonScope();
  bind(PreviewIpcServer).toSelf().inSingletonScope();
  bind(ElectronConnectionHandler)
    .toDynamicValue(context =>
      new RpcConnectionHandler<PreviewIpcClient>(PREVIEW_IPC_PATH, client =>
        context.container.get(PreviewIpcServer).connect(client),
      ),
    )
    .inSingletonScope();
});
