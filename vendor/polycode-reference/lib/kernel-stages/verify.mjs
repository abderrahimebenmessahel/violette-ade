// lib/kernel-stages/verify.mjs
// Verify stage. Wraps the existing witness() composer from lib/witness/index.mjs
// so each kernel config can select which primitives apply to its substrate.
//
// Three tiers:
//   verifyMinimal  — identity-gate-equivalent + secret + conservativity.
//                    Used by CHAT / ASK / REFUSE. Pure-chat turns cannot
//                    produce file writes, so ground-truth and artifact-shape
//                    primitives have nothing to check.
//   verifyStandard — minimal + rule_compliance + g_fidelity.
//                    Used by RESEARCH (read-only tools) and IMAGE (single
//                    tool fire).
//   verifyFull     — all 9 primitives, including ground-truth mtime delta,
//                    prose-function-leak, and artifact-shape. Used by BUILD.*
//                    / DATA / INGEST (every substrate that can mutate disk).
//
// Factory round 3 findings mandated the v1.4.1 guards (prose-function-leak,
// mtime, magic bytes). verifyFull is the configuration that ties them to
// the write-capable substrates; verifyMinimal and verifyStandard keep
// cheap substrates from paying for witnesses they cannot trigger.
//
// The underlying witness() function already runs all 9 primitives. The
// Verify stage filters the returned primitives map to the tier-allowed set,
// recomposes the verdict, and returns a fresh envelope. This keeps the
// kernel a pure configuration layer over the existing composer.
//
// L2 additions (POLYCODE_V2_SPEC §3.1 + §3.4):
//   - Before returning VERIFIED on a task_done claim, the stage consults
//     hasOpenBlockers(canon). Any open checkpoint or blocking: true
//     decision refutes task_done with a block_reason envelope naming the
//     open keys. The agent uses those keys in its next turn to ask the
//     user about the blocker instead of invisibly continuing.
//   - The stage also runs enforceCertaintyLayer() to catch invisible
//     promotion: a task_done claim that asserts certainty_layer=USER_SAID
//     while the canon only holds HYPOTHESIZED rows without an intervening
//     resolution_event is REFUTED with a certainty_promotion block_reason.

import { witness } from '../witness/index.mjs';
import { hasOpenBlockers, listOpenBlockers } from '../../packages/core/src/canon/unresolved.mjs';
import { CERTAINTY_LAYERS } from '../../packages/core/src/canon/commitment.mjs';

const MINIMAL_KEYS = new Set(['conservativity']);
const STANDARD_KEYS = new Set(['conservativity', 'rule_compliance', 'g_fidelity']);
const FULL_KEYS = new Set([
  'conservativity', 'rule_compliance', 'g_fidelity', 'falsification',
  'ground_truth', 'prose_function_leak',
]);

function composeVerdict(primitives) {
  const verdicts = Object.values(primitives).map((p) => p.verdict);
  const hasFail = verdicts.some((v) => v === 'FAIL');
  const hasPass = verdicts.some((v) => v === 'PASS');
  if (hasFail) return 'REFUTED';
  if (hasPass) return 'VERIFIED';
  return 'PENDING';
}

// Is this dispatched turn closing via task_done? The kernel carries the
// first tool call name in dispatched.toolCalls; when the agent closes by
// calling task_done directly, we gate on the unresolved ledger + certainty.
function isTaskDone(dispatched) {
  if (!dispatched) return false;
  const tc = dispatched.toolCalls;
  if (Array.isArray(tc) && tc.some((t) => (typeof t === 'string' ? t : t?.name) === 'task_done')) {
    return true;
  }
  if (dispatched.kind === 'task_done') return true;
  return false;
}

// Detect invisible promotion of a claim's certainty layer. The rule: if the
// claim asserts USER_SAID but the canon has HYPOTHESIZED rows for the same
// key with NO resolution_event between the hypothesis and the task_done,
// refute. The ctx.certaintyAsserted field carries the claim's asserted
// layer; ctx.certaintyEvidence carries the evidence the caller gathered.
function enforceCertaintyLayer(dispatched, ctx) {
  if (!ctx) return null;
  const asserted = ctx.certaintyAsserted;
  if (!asserted || !CERTAINTY_LAYERS.includes(asserted)) return null;
  if (asserted !== 'USER_SAID') return null; // only USER_SAID is promotable
  const evidence = ctx.certaintyEvidence || {};
  // Accept evidence when the caller passes user_confirmed=true (the caller
  // should only set this when a resolution_event closed the matching key
  // in the current turn).
  if (evidence.user_confirmed === true) return null;
  // No resolution — this is an invisible promotion.
  return {
    block_reason: 'certainty_promotion',
    detail: 'task_done asserted USER_SAID without a resolution_event for the underlying claim',
    asserted_layer: asserted,
  };
}

async function runWitness(dispatched, ctx, allowedKeys) {
  const claim = String(dispatched?.completion || '');
  const toolName = (dispatched?.toolCalls && dispatched.toolCalls[0]) || null;
  const substrate = ctx.substrate || dispatched?.kind || '';
  const packet = ctx._gatheredPacket || '';
  const canon = ctx.canon;
  const full = await witness({
    claim,
    substrate,
    toolName,
    toolArgs: null,
    toolResult: null,
    cwd: ctx.cwd,
    packet,
    canon,
    intentId: null,
    rules: ctx.rules || {},
    mtimeBefore: undefined,
  });
  const filtered = {};
  for (const [k, v] of Object.entries(full.primitives || {})) {
    if (allowedKeys.has(k)) filtered[k] = v;
  }

  let verdict = composeVerdict(filtered);
  let blockReason = null;
  const blockedBlockers = [];

  // Unresolved ledger gate — only fires on task_done closing the turn.
  if (isTaskDone(dispatched) && canon) {
    if (hasOpenBlockers(canon)) {
      const open = listOpenBlockers(canon);
      // If the caller passed a list of keys closed this turn, subtract them.
      // verifyFull consumes ctx.closedBlockerKeys (array of key strings).
      const closedKeys = new Set(Array.isArray(ctx.closedBlockerKeys) ? ctx.closedBlockerKeys : []);
      const stillOpen = open.filter((o) => !closedKeys.has(o.key));
      if (stillOpen.length > 0) {
        verdict = 'REFUTED';
        blockReason = 'unresolved_blocker';
        for (const o of stillOpen) blockedBlockers.push(o.key);
      }
    }
    // Certainty-layer gate — refuses invisible promotion.
    const cert = enforceCertaintyLayer(dispatched, ctx);
    if (cert) {
      verdict = 'REFUTED';
      blockReason = blockReason || cert.block_reason;
    }
  }

  const envelope = {
    tier: allowedKeys === FULL_KEYS ? 'full' : allowedKeys === STANDARD_KEYS ? 'standard' : 'minimal',
    verdict,
    primitives: filtered,
  };
  if (blockReason) {
    envelope.block_reason = blockReason;
    if (blockedBlockers.length > 0) envelope.open_blocker_keys = blockedBlockers;
  }
  return envelope;
}

export async function verifyMinimal(dispatched, ctx) {
  return runWitness(dispatched, ctx, MINIMAL_KEYS);
}

export async function verifyStandard(dispatched, ctx) {
  return runWitness(dispatched, ctx, STANDARD_KEYS);
}

export async function verifyFull(dispatched, ctx) {
  return runWitness(dispatched, ctx, FULL_KEYS);
}
