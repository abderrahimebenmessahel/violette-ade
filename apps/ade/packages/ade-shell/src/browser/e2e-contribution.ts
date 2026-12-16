/**
 * Normal-build contribution stub.
 *
 * The designated E2E build replaces this file with the real contribution
 * template before compiling. The normal bundle contains no E2E control module
 * and never installs a window surface.
 */
import { injectable } from "inversify";

@injectable()
export class E2eContribution {
  async initialize(): Promise<void> {
    // No E2E surface exists in a normal build.
  }
}
