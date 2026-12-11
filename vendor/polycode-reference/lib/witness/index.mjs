// lib/witness/index.mjs
// Verification layer. Every tool call and final message runs through a small
// set of pure-Node checks before being recorded to the session log. The checks
// are deterministic and have no network dependencies of their own. If any
// check fails, the record is marked REFUTED and the agent is told to try a
// different approach. If none fail, the record is marked VERIFIED.
//
// Checks in this release:
//   conservativity  token overlap and numeric consistency vs the tool output
//   ground_truth    file existence, URL resolution, tool exit code
//   rule_compliance forbidden libraries, commands, and patterns
//   g_fidelity      generator output grounding vs the compiled context

import { conservativity } from './conservativity.mjs';
import { groundTruth } from './ground-truth.mjs';
import { ruleCompliance } from './rule-compliance.mjs';
import { gFidelity } from './g-fidelity.mjs';
import { falsification } from './falsification.mjs';
import { proseFunctionLeak } from './prose-function-leak.mjs';
import { siblingLinkIntegrity } from './sibling-link-integrity.mjs';
import { capabilityClaim } from './capability-claim.mjs';
import { templateInheritance } from './template-inheritance.mjs';
import { editIntentCompliance } from './edit-intent-compliance.mjs';

export async function witness({
  claim,
  substrate,
  toolName,
  toolArgs,
  toolResult,
  cwd,
  packet,
  canon,
  intentId,
  rules,
  mtimeBefore,
  filesTouched,
  bashMutated,
  userMessage,
}) {
  const primitives = {};

  primitives.conservativity = conservativity({
    claim,
    substrate: substrate || (typeof toolResult === 'string' ? toolResult : ''),
  });

  primitives.ground_truth = await groundTruth({
    toolName,
    toolArgs,
    toolResult,
    cwd,
    mtimeBefore,
    filesTouched,
    bashMutated,
  });

  // Factory round 3 / P6 guard: when no tool fired AND content contains
  // literal <function>...</function> prose, the commitment is a
  // hallucinated success. This primitive is structurally non-LLM — pure
  // regex — so the generator cannot route around it.
  primitives.prose_function_leak = proseFunctionLeak({ claim, toolName });

  // v1.4.9 structural guards for website-builder use:
  // - sibling_link_integrity: at task_done, scan all HTML in cwd for
  //   nav anchors pointing at missing sibling pages. #1 user-visible
  //   bug (clicked "About" → 404). Pure fs check, no LLM.
  // - capability_claim: at task_done, reject summaries that claim
  //   external-world state (server running, deployed, pushed) without
  //   a corresponding bash / action tool call this turn.
  primitives.sibling_link_integrity = await siblingLinkIntegrity({ toolName, cwd });
  primitives.capability_claim = capabilityClaim({ toolName, toolArgs, toolResult, filesTouched, bashMutated });
  // v1.4.9 — new sibling HTML pages must carry same stylesheet + nav +
  // footer as canonical index.html. Catches 166-byte bare stubs.
  primitives.template_inheritance = await templateInheritance({ toolName, cwd });
  // v1.4.10 — refute task_done when user asked an edit-intent change
  // ("change the colors") with existing user files but the agent
  // shipped 0 file mutations this turn. Catches the tutorial-instead-
  // of-edit failure mode.
  primitives.edit_intent_compliance = await editIntentCompliance({
    toolName,
    toolArgs,
    toolResult,
    filesTouched,
    bashMutated,
    userMessage,
    cwd,
  });

  primitives.rule_compliance = ruleCompliance({
    claim,
    toolName,
    toolArgs,
    toolResult,
    rules,
  });

  primitives.g_fidelity = gFidelity({
    claim,
    packet,
    canon,
    intentId,
  });

  primitives.falsification = await falsification(
    typeof claim === 'string' ? { text: claim } : claim,
    rules,
  );

  const verdicts = Object.values(primitives).map((p) => p.verdict);
  const hasFail = verdicts.some((v) => v === 'FAIL');
  const hasPass = verdicts.some((v) => v === 'PASS');

  let verdict;
  if (hasFail) verdict = 'REFUTED';
  else if (hasPass) verdict = 'VERIFIED';
  else verdict = 'PENDING';

  return { verdict, primitives };
}
