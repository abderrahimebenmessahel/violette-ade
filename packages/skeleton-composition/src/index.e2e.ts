import { createE2eProviderFactory } from "./e2e-provider.ts";
import { setHostProviderFactory } from "./provider-factory.ts";

setHostProviderFactory(createE2eProviderFactory());

export * from "./index.ts";
export {
  createE2eProviderFactory,
  E2E_AFTER_TEXT,
  E2E_CANCEL_MARKER,
  E2E_COMMAND_MARKER,
  E2E_COMMAND_PROGRESS_MARKER,
  E2E_COMMAND_PROGRESS_TEXT,
  E2E_COMMAND_TEXT,
  E2E_PROVIDER_ID,
  E2E_PROVIDER_MODEL,
  E2E_TARGET_PATH,
  isE2eProviderConfig,
} from "./e2e-provider.ts";
