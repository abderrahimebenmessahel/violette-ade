/**
 * Fault injection for the conformance target.
 *
 * Production passes `null`: no code path throws a simulated process death. The
 * A6 entry supplies a real implementation backed by the conformance kit's
 * `SimulatedCrash`, so frozen scenarios can observe the same crash identity.
 */
export type CrashPoint =
  | "tool.after_receipt"
  | "tool.read_after_started"
  | "canon.torn_tool_started"
  | "canon.torn_tool_finished"
  | "tool.after_preimage_persist"
  | "tool.before_started_persist"
  | "tool.after_started_persist"
  | "tool.after_temp_written"
  | "tool.after_temp_fsynced"
  | "tool.before_rename"
  | "tool.after_rename"
  | "tool.before_post_verify"
  | "tool.before_finished_persist"
  | "tool.after_finished_persist";

export interface CompositionFaults {
  readonly crashAt?: CrashPoint | string | undefined;
  /** Must throw. The A6 target supplies the conformance `SimulatedCrash`. */
  crash(point: CrashPoint): never;
  isCrash(error: unknown): boolean;
}

/**
 * Throw a simulated crash exactly when `point` is the configured boundary.
 * Returns normally otherwise. One helper so no boundary silently forgets to
 * test `crashAt`.
 */
export function maybeCrash(faults: CompositionFaults | null, point: CrashPoint): void {
  if (faults === null) return;
  if (faults.crashAt === point) faults.crash(point);
}
