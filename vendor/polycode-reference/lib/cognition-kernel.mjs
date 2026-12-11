// lib/cognition-kernel.mjs
// The Cognition Kernel. A stateless runTurn that looks up a config by
// substrate name and executes the 7 stages in order:
//
//   Perceive  -> Authorize -> Gather -> Dispatch -> Verify -> Record -> Emit
//
// Each stage receives the running ctx plus the previous stage's output. ctx
// is threaded through unchanged so stages cannot hide inputs from the kernel
// or from the caller. Intermediate outputs are stored on private keys
// (_perceived, _authorized, _gathered, _dispatched, _verified, _recorded) so
// the later stages (Verify, Record, Emit) can read upstream fields without
// the caller having to pre-assemble them.
//
// Library-first means this kernel does NOT replace agentic.mjs::runTurn or
// bin/polycode.mjs::runChatOneShot. It is a parallel pipeline the factory
// Round 4 exercises on CHAT + BUILD + IMAGE scenarios. Cutover (v1.5.0) is
// a separate commit that deletes the parallel plumbing.

import { KERNEL_CONFIGS } from './kernel-configs.mjs';

export async function runTurn(substrate, ctx = {}) {
  const config = KERNEL_CONFIGS[substrate];
  if (!config) {
    throw new Error(
      `no kernel config for substrate "${substrate}". ` +
      `valid: ${Object.keys(KERNEL_CONFIGS).join(', ')}`
    );
  }

  // Thread substrate into ctx so Verify/Record can key off it without
  // re-deriving. Kept on ctx (not a new object) to preserve caller access
  // to any side-channel fields they attached.
  ctx.substrate = substrate;

  const perceived = await config.perceive(ctx);
  ctx._perceived = perceived;

  const authorized = await config.authorize(perceived, ctx);
  ctx._authorized = authorized;

  const gathered = await config.gather(authorized, ctx);
  ctx._gathered = gathered;
  // Verify's g_fidelity primitive reads the compiled packet from ctx.
  ctx._gatheredPacket = gathered?.packet || '';

  const dispatched = await config.dispatch(gathered, ctx);
  ctx._dispatched = dispatched;

  const verified = await config.verify(dispatched, ctx);
  ctx._verified = verified;

  const recorded = await config.record(verified, ctx);
  ctx._recorded = recorded;

  const emitted = await config.emit(verified, ctx);

  return {
    substrate,
    perceived,
    authorized,
    gathered,
    dispatched,
    verified,
    recorded,
    emitted,
  };
}

export { KERNEL_CONFIGS } from './kernel-configs.mjs';
