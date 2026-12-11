// packages/core/src/tools/evaluate-service.mjs
// Polycode tool wrapper for the warehouse trust oracle at
// https://x402.asalvocreative.com/tools/evaluate ($0.005 USDC per call,
// Base mainnet). This is the first paid tool polycode calls on its own
// behalf — the pattern every future a2a paid call will follow.
//
// Output shape — stable contract for lib/agentic.mjs callers and the tests:
//   {
//     trust_score:    number   — 0..100
//     grade:          string   — 'A' | 'B' | 'C' | 'D' | 'F'
//     explanation:    string   — markdown summary from the warehouse
//     payment_proof:  PaymentProof   (see x402-client.mjs)
//     endpoint:       string   — resource that was evaluated
//     mock:           boolean  — true when no real payment fired
//   }
//
// Modes. `mockMode: true` returns a synthetic evaluation + mock proof. This
// is the default in dev because live calls burn real USDC. To fire live:
// set POLYCODE_X402_LIVE=1 AND POLYCODE_X402_WALLET_KEY. The auto-select
// below makes the safe choice when the caller does not pass an explicit
// mockMode flag.

import { callPaidTool } from './x402-client.mjs';

const WAREHOUSE_EVALUATE_ENDPOINT = 'https://x402.asalvocreative.com/tools/evaluate';
const PRICE_USD = 0.005;
const DEFAULT_CHAIN = 'base';

// Auto-pick mockMode when the caller did not say. Live mode requires BOTH a
// user-set opt-in flag (POLYCODE_X402_LIVE=1) AND a configured wallet env.
// Anything else collapses to mockMode so a stray tool call never bills.
function resolveMockMode({ mockMode, walletEnvVar = 'POLYCODE_X402_WALLET_KEY' }) {
  if (typeof mockMode === 'boolean') return mockMode;
  const liveFlag = String(process.env.POLYCODE_X402_LIVE || '').trim();
  const walletSet = Boolean(process.env[walletEnvVar]);
  if (liveFlag === '1' && walletSet) return false;
  return true;
}

// Grade a 0-100 score into A-F. Matches the warehouse's 6-dimension cap
// semantics when the raw score lives in the same scale.
function gradeFromScore(score) {
  const s = Number(score);
  if (!Number.isFinite(s)) return 'F';
  if (s >= 90) return 'A';
  if (s >= 80) return 'B';
  if (s >= 70) return 'C';
  if (s >= 60) return 'D';
  return 'F';
}

// Deterministic mock trust score: hash the target string and project onto
// 60..95. Gives tests a stable value per input without calling the network.
function mockTrustScore(target) {
  const s = String(target || '');
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return 60 + (h % 36); // 60..95
}

export async function evaluateService({ target, reason, mockMode, walletEnvVar } = {}) {
  const targetStr = String(target || '').trim();
  if (!targetStr) throw new Error('evaluate_service: target required');

  const mock = resolveMockMode({ mockMode, walletEnvVar });
  const url = new URL(WAREHOUSE_EVALUATE_ENDPOINT);
  url.searchParams.set('server_url', targetStr);
  if (reason) url.searchParams.set('task_context', String(reason).slice(0, 500));

  const { response, proof } = await callPaidTool({
    endpoint: url.toString(),
    method: 'GET',
    priceUsd: PRICE_USD,
    chain: DEFAULT_CHAIN,
    walletEnvVar: walletEnvVar || 'POLYCODE_X402_WALLET_KEY',
    mockMode: mock,
  });

  // Mock path: synthesize a plausible trust evaluation so the downstream
  // receipt / canon / tests see the real shape. Live path: prefer the
  // warehouse's parsed fields when present, else parse the result markdown.
  let trust_score;
  let explanation;
  if (mock) {
    trust_score = mockTrustScore(targetStr);
    explanation = `# MCP Service Trust Evaluation (mock)\n\n` +
      `**Target**: ${targetStr}\n` +
      `**Trust Score**: ${trust_score}/100\n` +
      `**Recommendation**: ${trust_score >= 80 ? 'PROCEED' : trust_score >= 60 ? 'CAUTION' : 'HIGH RISK'}\n\n` +
      `Synthetic evaluation. No real payment fired. Set POLYCODE_X402_LIVE=1 and POLYCODE_X402_WALLET_KEY for a live call.`;
  } else {
    const result = (response && (response.result || response.evaluation || response.raw)) || '';
    const match = /(?:Trust Score|Overall(?: Trust)? Score)[^0-9]*([0-9]+(?:\.[0-9]+)?)\s*\/\s*100/i.exec(String(result));
    trust_score = match ? Number(match[1]) : Number(response?.score ?? 0);
    if (!Number.isFinite(trust_score)) trust_score = 0;
    explanation = typeof result === 'string' && result.trim()
      ? result
      : JSON.stringify(response).slice(0, 2000);
  }

  return {
    trust_score,
    grade: gradeFromScore(trust_score),
    explanation,
    payment_proof: proof,
    endpoint: url.toString(),
    mock,
  };
}

export const EVALUATE_SERVICE_PRICE_USD = PRICE_USD;
export const EVALUATE_SERVICE_ENDPOINT = WAREHOUSE_EVALUATE_ENDPOINT;
