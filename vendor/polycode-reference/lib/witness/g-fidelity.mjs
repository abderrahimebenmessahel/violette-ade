// lib/witness/g-fidelity.mjs
// G_fidelity. The fifth witness primitive. Checks whether the generator's output
// is grounded in the canon. Produces a scalar in [0, 1] plus a verdict.
//
// Method: extract content tokens from the claim, compute recall against the
// substrate of the compiled packet plus recent canon rows within the active
// intent. If recall is high, G_fidelity is high, and the composer upgrades
// the commitment toward VERIFIED. If recall is low, G_fidelity is low, and
// the composer downgrades the commitment toward PENDING or REFUTED.
//
// The multiplicative composition `I = V_witness × G_fidelity` lives in the
// composer (lib/witness/index.mjs). This file only computes the scalar.

const RECALL_STRONG = 0.8;
const RECALL_WEAK = 0.5;

const STOPWORDS = new Set([
  'the','a','an','of','in','on','at','to','for','with','by','is','are','was','were','be','been','being',
  'and','or','but','if','then','this','that','these','those','it','as','from','into','over','under','than',
  'so','such','not','no','yes','also','can','will','would','could','should','may','might','do','does','did',
  'has','have','had','i','you','he','she','we','they','them','his','her','their','our','my','your',
  'about','here','there','now','any','all','some','one','two','three','four','five',
]);

function tokenize(s) {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9.\-_/ ]+/g, ' ')
    .split(/\s+/)
    .filter((t) => t && t.length > 2 && !STOPWORDS.has(t));
}

export function gFidelity({ claim, packet, canon, intentId }) {
  if (!claim || typeof claim !== 'string') {
    return { verdict: 'PENDING', detail: 'no claim to check', scalar: 0.5 };
  }

  const claimTokens = tokenize(claim);
  if (claimTokens.length === 0) {
    return { verdict: 'PENDING', detail: 'no checkable tokens in claim', scalar: 0.5 };
  }

  const substrateParts = [];
  if (packet && typeof packet === 'string') substrateParts.push(packet);
  if (canon && intentId) {
    const rows = canon.queryByIntent(intentId, 30);
    for (const r of rows) {
      if (r.type === 'witnessed_commitment' && r.payload) {
        substrateParts.push(String(r.payload.claim || ''));
        substrateParts.push(String(r.payload.tool_result_snippet || ''));
      } else if (r.type === 'user_turn' && r.payload) {
        substrateParts.push(String(r.payload.message || ''));
      } else if (r.type === 'user_intent' && r.payload) {
        substrateParts.push(String(r.payload.text || ''));
      }
    }
  }
  const substrate = substrateParts.join(' ');

  if (!substrate.trim()) {
    return { verdict: 'PENDING', detail: 'no substrate available', scalar: 0.5 };
  }

  const substrateTokens = new Set(tokenize(substrate));
  let present = 0;
  const claimSet = new Set(claimTokens);
  for (const t of claimSet) if (substrateTokens.has(t)) present++;
  const scalar = present / claimSet.size;

  // v1.1 policy: g_fidelity never FAILs on token overlap alone, because interactive
  // agent messages frequently contain meta-phrasing ("let me write the file",
  // "I'll check the path") that has low overlap with any concrete substrate. A
  // FAIL here would over-refute legitimate commitments. We emit PASS above the
  // strong threshold and PENDING otherwise, reserving FAIL for future v1.2
  // typed-claim-graph checks (where claim triples can be structurally refuted).
  if (scalar >= RECALL_STRONG) {
    return { verdict: 'PASS', detail: `g_fidelity ${scalar.toFixed(2)} >= ${RECALL_STRONG}`, scalar };
  }
  return { verdict: 'PENDING', detail: `g_fidelity ${scalar.toFixed(2)} < ${RECALL_STRONG}`, scalar };
}
