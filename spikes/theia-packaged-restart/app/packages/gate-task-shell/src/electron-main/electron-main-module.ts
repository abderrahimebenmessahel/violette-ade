import { ContainerModule } from 'inversify';
import { ElectronMainApplication } from '@theia/core/lib/electron-main/electron-main-application';
import { SupervisedElectronMainApplication } from './supervised-application';

/**
 * The generated Electron entry loads this module after the core electron-main
 * module and before resolving `ElectronMainApplication`, so this binding
 * replaces Theia's stock application class for the packaged gate.
 */
export default new ContainerModule((bind, unbind, isBound, rebind) => {
    rebind(ElectronMainApplication).to(SupervisedElectronMainApplication).inSingletonScope();
});
