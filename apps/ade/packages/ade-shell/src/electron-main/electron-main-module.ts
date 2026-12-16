import { ContainerModule } from "inversify";
import { ElectronMainApplication } from "@theia/core/lib/electron-main/electron-main-application";
import { SupervisedElectronMainApplication } from "./supervised-application";

/**
 * The generated Electron entry loads this module after the core electron-main
 * module and before resolving ElectronMainApplication. This is the one
 * Electron-lifecycle override in the application.
 */
export default new ContainerModule((bind, unbind, isBound, rebind) => {
  rebind(ElectronMainApplication).to(SupervisedElectronMainApplication).inSingletonScope();
});
