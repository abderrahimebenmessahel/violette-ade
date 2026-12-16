import { createE2eProviderFactory } from "./e2e-provider.ts";
import { setHostProviderFactory } from "./provider-factory.ts";

setHostProviderFactory(createE2eProviderFactory());

export * from "./index.ts";
