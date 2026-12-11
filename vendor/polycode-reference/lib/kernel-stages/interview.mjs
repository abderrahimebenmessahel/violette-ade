// lib/kernel-stages/interview.mjs
// Interview kernel-stage config (POLYCODE_V2_SPEC §L3 1). Routes
// under-specified BUILD requests through a posture-mode state machine so the
// agent ASKS for the values it needs before fabricating placeholders. The
// alternative failure mode — "[email pending]", "(555) 555-5555",
// "hello@example.com" — is what the Wix-flow scaffold quietly produces when
// no real data exists. Interview catches the request upstream and turns
// those holes into explicit unresolved-ledger checkpoints the user must
// close.
//
// Six postures, eight moves, pure state machine. All state lives in canon:
//   - posture_transition rows track current posture at each turn boundary,
//   - move rows record which of the 8 moves fired this turn (exactly one),
//   - hypothesis rows carry agent-inferred keys the user has not confirmed,
//   - checkpoint_resolution rows close ledger entries when user answers land,
//   - unresolved_object rows (from Phase 3A) open the actual checkpoints,
//   - resolution_event rows (from Phase 3A) close them.
//
// Cross-turn state reconstruction lives in Phase 3A (reconstructUnresolvedAt).
// This stage READS from that reconstruction; it never re-implements it.
//
// The Answerability gate hooks into verifyFull via the existing unresolved-
// ledger check. Interview adds no new gate at the Verify layer. The single
// additional rule Interview imposes is: task_done cannot fire in the same
// turn that emitted a MOVE_OPEN_DISCOVER / MOVE_TARGETED_CLARIFY — if the
// agent asked a question this turn, it has not answered itself yet.

import {
  createUnresolvedObject,
  appendUnresolved,
  appendResolution,
  reconstructUnresolvedAt,
  listOpenBlockers,
} from '../../packages/core/src/canon/unresolved.mjs';
import {
  getActiveIntent,
  getPrimaryFrame,
} from '../../packages/core/src/canon/intent.mjs';

// ---- enums -----------------------------------------------------------------

export const INTERVIEW_POSTURES = Object.freeze({
  EXPLORATION: 'Exploration',
  ARTIFACT_GROUNDING: 'Artifact Grounding',
  VERIFICATION: 'Verification',
  EXTRACTION: 'Extraction',
  ALIGNMENT_CHECKPOINT: 'Alignment Checkpoint',
  RECOVERY: 'Recovery',
});

export const INTERVIEW_MOVES = Object.freeze({
  OPEN_DISCOVER: 'MOVE_OPEN_DISCOVER',
  REFLECT_VERIFY: 'MOVE_REFLECT_VERIFY',
  TARGETED_CLARIFY: 'MOVE_TARGETED_CLARIFY',
  ALIGNMENT_CHECKPOINT: 'MOVE_ALIGNMENT_CHECKPOINT',
  SCOPE_REFRAME: 'MOVE_SCOPE_REFRAME',
  NUANCE_PROBE: 'MOVE_NUANCE_PROBE',
  PRESERVE_UNKNOWN: 'MOVE_PRESERVE_UNKNOWN',
  RECOVERY_RESET: 'MOVE_RECOVERY_RESET',
});

const VALID_POSTURES = new Set(Object.values(INTERVIEW_POSTURES));
const VALID_MOVES = new Set(Object.values(INTERVIEW_MOVES));

// Default checkpoint keys a vague "build me a website" request MUST answer
// before the BUILD scaffold produces real copy. These are the same slots
// the Wix-flow template writes as "[email pending]" / "[phone pending]" —
// the interview substrate lifts them up into the ledger instead.
const DEFAULT_WEBSITE_CHECKPOINTS = [
  'business_name',
  'contact_email',
  'contact_phone',
  'hours',
  'address',
];

// Tokens that, in a user turn, plausibly supply the value for each default
// checkpoint. "email is foo@bar" closes contact_email; "open 7-4" closes
// hours; etc. Deliberate under-specification — the stage falls back to
// MOVE_OPEN_DISCOVER when no key matches.
const KEY_VALUE_PATTERNS = {
  contact_email: /[\w.+-]+@[\w-]+\.[\w.-]+/,
  contact_phone: /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/,
  hours: /\b(?:mon|tue|wed|thu|fri|sat|sun|weekday|weekend|open|hour|am|pm|\d{1,2}(?::\d{2})?\s*-\s*\d{1,2}(?::\d{2})?)\b/i,
  address: /\b\d+\s+[A-Za-z][\w\s]+(?:st|street|ave|avenue|rd|road|blvd|boulevard|way|ln|lane|dr|drive)\b/i,
  business_name: /\b(?:bakery|cafe|studio|shop|store|gym|salon|clinic|agency|brand|company|business|restaurant|firm|llc|inc)\b/i,
};

// Contradiction markers — when the user says "wait, actually X", "I meant Y",
// or "scratch that" we treat it as a recovery trigger and reset posture
// regardless of the current one.
const CONTRADICTION_RE = /\b(?:wait[, ]+|actually[, ]+|i\s+meant|i\s+mean|scratch\s+that|nevermind|never\s+mind|let\s+me\s+start\s+over|start\s+over|change\s+(?:my\s+mind|it|that)|different\s+(?:brand|business|idea|concept)|instead[, ]|on\s+second\s+thought)/i;

// ---- classifyMove ---------------------------------------------------------

/**
 * Pick the next move given the current posture, the unresolved-ledger state,
 * and the user's message. Pure + deterministic.
 *
 * Decision order:
 *   1. Contradiction in user message  -> MOVE_RECOVERY_RESET.
 *   2. User's message supplies a value matching any open checkpoint key
 *      -> MOVE_REFLECT_VERIFY (agent reads it back).
 *   3. No open blockers AND no newly-opened checkpoints this turn
 *      -> MOVE_ALIGNMENT_CHECKPOINT (summarize what's resolved).
 *   4. Open blockers exist AND we've already seeded the ledger
 *      -> MOVE_TARGETED_CLARIFY (ask about a specific open object).
 *   5. First turn of interview (no ledger entries yet)
 *      -> MOVE_OPEN_DISCOVER (open-ended question).
 *   6. Fallback -> MOVE_TARGETED_CLARIFY.
 *
 * ctx is { canon, userMessage, posture, checkpointKeys }. checkpointKeys lets
 * the caller override the default key set; it defaults to
 * DEFAULT_WEBSITE_CHECKPOINTS.
 */
export function classifyMove(ctx) {
  const {
    canon,
    userMessage = '',
    posture = INTERVIEW_POSTURES.EXPLORATION,
    checkpointKeys = DEFAULT_WEBSITE_CHECKPOINTS,
  } = ctx || {};
  const text = String(userMessage || '');
  const trimmed = text.trim();

  // 1. Contradiction short-circuit. If the user says "wait, actually..." or
  // "I meant..." we reset the posture — even if they also provide data in
  // the same turn, we give them the Exploration re-entry first.
  if (CONTRADICTION_RE.test(trimmed)) {
    return {
      move: INTERVIEW_MOVES.RECOVERY_RESET,
      targetedKey: null,
      reason: 'contradiction_detected',
    };
  }

  const ledgerState = canon ? reconstructUnresolvedAt(canon, canon.size() - 1) : new Map();
  const openBlockers = canon ? listOpenBlockers(canon) : [];
  const openCheckpointKeys = new Set(openBlockers.map((b) => b.key));

  // 2. Value detection — if the user message contains a value for any open
  // checkpoint key, emit MOVE_REFLECT_VERIFY and mark the matched key.
  for (const key of checkpointKeys) {
    if (!openCheckpointKeys.has(key)) continue;
    const pattern = KEY_VALUE_PATTERNS[key];
    if (pattern && pattern.test(trimmed)) {
      return {
        move: INTERVIEW_MOVES.REFLECT_VERIFY,
        targetedKey: key,
        reason: 'value_detected',
      };
    }
  }

  // 3. No outstanding blockers — Alignment Checkpoint.
  if (ledgerState.size > 0 && openBlockers.length === 0) {
    return {
      move: INTERVIEW_MOVES.ALIGNMENT_CHECKPOINT,
      targetedKey: null,
      reason: 'all_resolved',
    };
  }

  // 4. First turn, ledger has NO entries yet — seed with OPEN_DISCOVER so
  // the next turn's ctx sees the checkpoints.
  if (ledgerState.size === 0) {
    return {
      move: INTERVIEW_MOVES.OPEN_DISCOVER,
      targetedKey: null,
      reason: 'first_turn_no_ledger',
    };
  }

  // 5. Ledger seeded, blockers present — pick one and ask about it.
  const firstOpenKey = openBlockers[0] ? openBlockers[0].key : null;
  return {
    move: INTERVIEW_MOVES.TARGETED_CLARIFY,
    targetedKey: firstOpenKey,
    reason: 'targeted_from_ledger',
  };
}

// ---- transitionPosture ----------------------------------------------------

/**
 * Apply a move to the current posture; return the next posture. Pure fn.
 *
 * State machine (compact):
 *   Any -> Recovery          on MOVE_RECOVERY_RESET
 *   Recovery -> Exploration  always (Recovery is a single-turn reset)
 *   Exploration -> ArtifactGrounding on MOVE_TARGETED_CLARIFY
 *   ArtifactGrounding -> Verification on MOVE_REFLECT_VERIFY
 *   Verification -> ArtifactGrounding on MOVE_TARGETED_CLARIFY
 *   * -> AlignmentCheckpoint on MOVE_ALIGNMENT_CHECKPOINT
 *   * -> Extraction          on MOVE_PRESERVE_UNKNOWN
 *   MOVE_NUANCE_PROBE / MOVE_SCOPE_REFRAME / MOVE_OPEN_DISCOVER keep posture.
 */
export function transitionPosture(current, move /* , ctx */) {
  const cur = VALID_POSTURES.has(current) ? current : INTERVIEW_POSTURES.EXPLORATION;
  if (!VALID_MOVES.has(move)) return cur;

  if (move === INTERVIEW_MOVES.RECOVERY_RESET) {
    return INTERVIEW_POSTURES.RECOVERY;
  }
  if (cur === INTERVIEW_POSTURES.RECOVERY) {
    return INTERVIEW_POSTURES.EXPLORATION;
  }
  if (move === INTERVIEW_MOVES.ALIGNMENT_CHECKPOINT) {
    return INTERVIEW_POSTURES.ALIGNMENT_CHECKPOINT;
  }
  if (move === INTERVIEW_MOVES.PRESERVE_UNKNOWN) {
    return INTERVIEW_POSTURES.EXTRACTION;
  }
  if (move === INTERVIEW_MOVES.TARGETED_CLARIFY) {
    return INTERVIEW_POSTURES.ARTIFACT_GROUNDING;
  }
  if (move === INTERVIEW_MOVES.REFLECT_VERIFY) {
    return INTERVIEW_POSTURES.VERIFICATION;
  }
  // OPEN_DISCOVER / NUANCE_PROBE / SCOPE_REFRAME keep posture.
  return cur;
}

// ---- helpers --------------------------------------------------------------

// Walk canon backwards to find the most-recent posture_transition row,
// returning its `to` posture. Defaults to Exploration when none found.
function currentPosture(canon) {
  if (!canon || typeof canon.tail !== 'function') {
    return INTERVIEW_POSTURES.EXPLORATION;
  }
  const n = typeof canon.size === 'function' ? canon.size() : 0;
  if (n === 0) return INTERVIEW_POSTURES.EXPLORATION;
  const rows = canon.tail(n);
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (r && r.type === 'posture_transition' && r.payload && r.payload.to) {
      return r.payload.to;
    }
  }
  return INTERVIEW_POSTURES.EXPLORATION;
}

// Seed the unresolved ledger with the default website checkpoints when the
// first interview turn fires. Skips keys that already have an unresolved_object
// row so re-invocation is idempotent.
function seedDefaultCheckpoints(canon, checkpointKeys) {
  if (!canon) return [];
  const existing = reconstructUnresolvedAt(canon, canon.size() - 1);
  const seeded = [];
  for (const key of checkpointKeys) {
    if (existing.has(key)) continue;
    const obj = createUnresolvedObject({
      key,
      category: 'checkpoint',
      options: [],
      certainty_layer: 'UNKNOWN',
    });
    appendUnresolved(canon, obj);
    seeded.push(key);
  }
  return seeded;
}

// Compose the system-prompt slice for this interview turn. The slice tells
// the downstream model the current posture, which move to emit, which key
// (if any) to target, and what open blockers remain. The model's job is
// then to phrase the move in natural language; the state-machine has
// already decided WHAT the turn accomplishes.
function buildPromptSlice({ posture, move, targetedKey, openBlockers, reason }) {
  const lines = [
    '=== INTERVIEW SUBSTRATE ACTIVE ===',
    `posture: ${posture}`,
    `move: ${move}`,
    targetedKey ? `target_key: ${targetedKey}` : 'target_key: (none)',
    `rationale: ${reason || 'n/a'}`,
  ];
  if (openBlockers && openBlockers.length > 0) {
    lines.push(`open_blockers: ${openBlockers.map((b) => b.key).join(', ')}`);
  } else {
    lines.push('open_blockers: (none)');
  }
  lines.push('');
  lines.push('Interview rules this turn:');
  if (move === INTERVIEW_MOVES.OPEN_DISCOVER) {
    lines.push('- Ask ONE open-ended discovery question.');
    lines.push('- Do NOT start building. Do NOT write files.');
    lines.push('- Do NOT invent placeholder values like "[email pending]" or "(555) 555-5555".');
  } else if (move === INTERVIEW_MOVES.TARGETED_CLARIFY) {
    lines.push(`- Ask specifically about the open checkpoint: ${targetedKey}.`);
    lines.push('- One specific question per turn. Do NOT write files.');
  } else if (move === INTERVIEW_MOVES.REFLECT_VERIFY) {
    lines.push(`- Read back the value the user just provided for: ${targetedKey}.`);
    lines.push('- Confirm the spelling / format; do NOT yet write files.');
  } else if (move === INTERVIEW_MOVES.ALIGNMENT_CHECKPOINT) {
    lines.push('- Summarize what is now resolved and what (if anything) remains.');
    lines.push('- If everything is resolved, offer to proceed with the build.');
  } else if (move === INTERVIEW_MOVES.RECOVERY_RESET) {
    lines.push('- Acknowledge the user changed direction.');
    lines.push('- Re-open the discovery: ask what the new target actually is.');
  } else if (move === INTERVIEW_MOVES.PRESERVE_UNKNOWN) {
    lines.push(`- Record ${targetedKey || 'the value'} as UNKNOWN and continue.`);
  } else if (move === INTERVIEW_MOVES.SCOPE_REFRAME) {
    lines.push('- Propose a narrower or wider scope than what the user described.');
  } else if (move === INTERVIEW_MOVES.NUANCE_PROBE) {
    lines.push('- Probe a specific constraint or edge case.');
  }
  lines.push('');
  lines.push('No em dashes. Plain prose. One message. Do not fabricate user-owned details.');
  return lines.join('\n');
}

// ---- runInterviewStage ----------------------------------------------------

/**
 * Kernel stage entry. Picks the next move, writes the canonical rows for
 * this turn (posture_transition when posture changes, move, any seeded
 * checkpoints, resolution_event on MOVE_REFLECT_VERIFY), and returns the
 * system-prompt slice the caller appends to the downstream inference call.
 *
 * ctx: { canon, userMessage, cwd, checkpointKeys? }
 * Returns: {
 *   posture: <new posture string>,
 *   move: <move string>,
 *   targetedKey: <string | null>,
 *   systemPromptSlice: <string>,
 *   seededKeys: <string[]>,
 *   closedKeys: <string[]>,
 *   openBlockers: <{key, ...}[]>,
 * }
 */
export async function runInterviewStage(ctx = {}) {
  const canon = ctx.canon || null;
  const userMessage = String(ctx.userMessage || ctx.prompt || '');
  const checkpointKeys = Array.isArray(ctx.checkpointKeys) && ctx.checkpointKeys.length > 0
    ? ctx.checkpointKeys
    : DEFAULT_WEBSITE_CHECKPOINTS;

  const priorPosture = currentPosture(canon);
  const turnId = ctx.turnId || `turn_interview_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  // Seed default checkpoints on the very first interview turn (ledger empty).
  // Done BEFORE classifyMove so classifyMove sees the seeded ledger and can
  // pick MOVE_TARGETED_CLARIFY on subsequent evaluations. The first turn
  // still emits MOVE_OPEN_DISCOVER because classifyMove reads the ledger
  // BEFORE seeding fires this turn — we seed after the classify decision
  // to keep the first-turn OPEN_DISCOVER semantics deterministic.
  const preClassifyLedgerSize = canon
    ? reconstructUnresolvedAt(canon, canon.size() - 1).size
    : 0;

  const decision = classifyMove({
    canon,
    userMessage,
    posture: priorPosture,
    checkpointKeys,
  });

  // On the first turn (no ledger) seed the checkpoints AFTER we've decided
  // the move. That way:
  //   - Turn 1: ledger empty -> OPEN_DISCOVER -> we seed the checkpoints
  //     so turn 2 sees open blockers.
  //   - Turn 2+: ledger already seeded -> classifyMove returns
  //     TARGETED_CLARIFY / REFLECT_VERIFY as appropriate.
  let seededKeys = [];
  if (canon && preClassifyLedgerSize === 0) {
    seededKeys = seedDefaultCheckpoints(canon, checkpointKeys);
  }

  // Close the targeted checkpoint on REFLECT_VERIFY — the user supplied a
  // value that matched the pattern, so we fire a resolution_event. The
  // Verify stage will count this via closedBlockerKeys when task_done is
  // asserted later in the session.
  const closedKeys = [];
  if (canon && decision.move === INTERVIEW_MOVES.REFLECT_VERIFY && decision.targetedKey) {
    appendResolution(canon, decision.targetedKey, { status: 'confirmed', choice: userMessage.trim() });
    closedKeys.push(decision.targetedKey);
  }

  // Write the move row. Exactly one move per turn.
  if (canon) {
    canon.append('move', {
      move_name: decision.move,
      posture: priorPosture,
      targeted_key: decision.targetedKey || null,
      turn_id: turnId,
      reason: decision.reason || null,
    });
  }

  // Apply the transition. Record posture_transition only if posture changed.
  const nextPosture = transitionPosture(priorPosture, decision.move, ctx);
  if (canon && nextPosture !== priorPosture) {
    canon.append('posture_transition', {
      from: priorPosture,
      to: nextPosture,
      reason: decision.reason || `${decision.move} transition`,
      turn_id: turnId,
    });
  }

  // Alignment Checkpoint writes a checkpoint_resolution row so the Verify
  // stage can see the gate was formally closed this turn. This is the
  // "blocker-close moment" the spec refers to — from this turn forward,
  // task_done is allowable because the Interview substrate formally
  // resolved the alignment gate, and the unresolved-ledger check in
  // verifyFull will pass any still-open decision-category items (only
  // checkpoints block by default).
  if (canon && decision.move === INTERVIEW_MOVES.ALIGNMENT_CHECKPOINT) {
    const ledger = reconstructUnresolvedAt(canon, canon.size() - 1);
    const remaining = Array.from(ledger.values())
      .filter((o) => (o.status === 'open' || o.status === 'hypothesized'));
    canon.append('checkpoint_resolution', {
      checkpoint_key: 'interview_alignment_gate',
      outcome: remaining.length === 0 ? 'all_resolved' : 'partial',
      remaining_keys: remaining.map((o) => o.key),
      turn_id: turnId,
    });
  }

  const openBlockers = canon ? listOpenBlockers(canon) : [];
  const systemPromptSlice = buildPromptSlice({
    posture: nextPosture,
    move: decision.move,
    targetedKey: decision.targetedKey,
    openBlockers,
    reason: decision.reason,
  });

  // Surface active-intent + primary-frame for downstream stages that
  // need the frame of the ongoing conversation — the interview does
  // not itself mutate intent DAG state, it only reads it.
  const activeIntent = canon ? getActiveIntent(canon) : null;
  const primaryFrame = canon ? getPrimaryFrame(canon) : null;

  return {
    substrate: 'interview',
    posture: nextPosture,
    move: decision.move,
    targetedKey: decision.targetedKey,
    seededKeys,
    closedKeys,
    openBlockers,
    systemPromptSlice,
    turnId,
    activeIntentId: activeIntent ? activeIntent.intent_id : null,
    primaryIntentId: primaryFrame ? primaryFrame.intent_id : null,
    reason: decision.reason || null,
  };
}
