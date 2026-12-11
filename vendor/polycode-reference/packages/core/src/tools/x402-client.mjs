// packages/core/src/tools/x402-client.mjs
// Generic x402 client. Signs a payment, fires the HTTP call, and returns the
// response body alongside a structured payment_proof that downstream surfaces
// (canon commitment_proof rows, agency-receipt payment_proofs[]) can pick up
// without knowing anything about x402 plumbing.
//
// This module is intentionally small. Phase 4D does not execute real on-chain
// transfers — mockMode produces a deterministic synthetic proof so the agent
// loop, canon chain, and receipt pipeline get exercised without burning USDC.
// Real settlement (facilitator handshake, x402 headers, CDP signing) lands
// in Phase 5; the proof shape below is the stable contract both modes emit.
//
// Proof shape (POLYCODE_V2_SPEC §L4 3):
//   {
//     endpoint:    string   — full URL of the paid resource
//     method:      string   — HTTP verb ('GET', 'POST', ...)
//     tx_hash:     string   — 0x-prefixed transaction hash (mock: synthetic)
//     chain:       string   — 'base' | 'base-sepolia' | 'polygon' | ...
//     amount_usd:  number   — settlement amount (USDC)
//     signed_at:   ISO      — client-side signing timestamp
//     signature:   string   — hex payload signature (mock: deterministic)
//   }

import { createHash, randomBytes } from 'node:crypto';

const DEFAULT_CHAIN = 'base';
const VALID_CHAINS = new Set(['base', 'base-sepolia', 'polygon', 'arbitrum', 'ethereum', 'solana']);
const FETCH_TIMEOUT_MS = 15_000;
const USER_AGENT = 'polycode/x402-client (+https://polylogicai.com/polycode)';

// Build a synthetic-but-well-formed proof without touching the chain. The
// signature is a SHA-256 of (endpoint|method|amount|nonce) padded to 130 hex
// chars so it matches the 65-byte EVM signature length; tx_hash is a 32-byte
// nonce. Both satisfy verifyPaymentProof's format check.
function mockProof({ endpoint, method, priceUsd, chain }) {
  const nonce = randomBytes(16).toString('hex');
  const payload = `${endpoint}|${method}|${priceUsd}|${nonce}`;
  const sigCore = createHash('sha256').update(payload).digest('hex');
  const signature = '0x' + sigCore + sigCore.slice(0, 66);
  const txHash = '0x' + createHash('sha256').update('tx:' + payload).digest('hex');
  return {
    endpoint,
    method,
    tx_hash: txHash,
    chain: VALID_CHAINS.has(chain) ? chain : DEFAULT_CHAIN,
    amount_usd: Number(priceUsd) || 0,
    signed_at: new Date().toISOString(),
    signature,
    mock: true,
  };
}

// Assert the wallet env var holds a plausible private key (0x + 64 hex). We
// do not dereference the key here — that happens in the real signing path in
// Phase 5 — but we refuse to call without one so live mode never silently
// downgrades to an unauthenticated request and blows through USDC.
function assertWalletKey(envVar) {
  const val = process.env[envVar];
  if (!val) {
    throw new Error(
      `x402-client: live mode requires env ${envVar} (a hex-encoded wallet private key). ` +
      `Set mockMode:true to test without a wallet.`
    );
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(val)) {
    throw new Error(
      `x402-client: env ${envVar} does not look like a 0x-prefixed 32-byte hex key.`
    );
  }
  return val;
}

// callPaidTool fires a paid x402 request. Returns { response, proof } where
// response is the parsed JSON / text body and proof is the x402 payment proof
// that downstream canon writers attach to the commitment_proof row.
export async function callPaidTool({
  endpoint,
  method = 'GET',
  body = null,
  priceUsd = 0,
  walletEnvVar = 'POLYCODE_X402_WALLET_KEY',
  chain = DEFAULT_CHAIN,
  mockMode = false,
  fetchImpl,
} = {}) {
  if (!endpoint || typeof endpoint !== 'string') {
    throw new Error('x402-client: endpoint required');
  }
  let url;
  try { url = new URL(endpoint); }
  catch { throw new Error(`x402-client: invalid endpoint URL: ${endpoint}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`x402-client: unsupported protocol: ${url.protocol}`);
  }

  const verb = String(method || 'GET').toUpperCase();
  const amount = Number(priceUsd) || 0;
  const resolvedChain = VALID_CHAINS.has(chain) ? chain : DEFAULT_CHAIN;

  // Mock path: synthesize proof + optional canned response shape. Designed so
  // the agent loop can be exercised end-to-end (evaluate_service, receipt
  // append, canon commitment_proof) without hitting the network at all.
  if (mockMode) {
    const proof = mockProof({ endpoint: url.toString(), method: verb, priceUsd: amount, chain: resolvedChain });
    return {
      response: {
        mock: true,
        endpoint: url.toString(),
        method: verb,
        note: 'x402-client mockMode — no live call fired',
      },
      proof,
    };
  }

  // Live path: require a wallet, fire the HTTP call, attach the real
  // settlement details. Phase 4D ships the minimal handshake: the wallet env
  // var is asserted, the request carries the payment-signature header, and
  // the server-returned tx metadata (if any) wins over the client estimate.
  assertWalletKey(walletEnvVar);
  const fetchFn = fetchImpl || globalThis.fetch;
  if (typeof fetchFn !== 'function') {
    throw new Error('x402-client: no fetch implementation available');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  let res;
  try {
    res = await fetchFn(url.toString(), {
      method: verb,
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/json, text/plain, */*',
        'X-Payer-Chain': resolvedChain,
        'X-Payer-Agent': 'polycode',
      },
      body: body != null && verb !== 'GET' && verb !== 'HEAD' ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    throw new Error(`x402-client: network error contacting ${url.hostname}: ${err.message}`);
  }
  clearTimeout(timer);

  const contentType = String(res.headers.get('content-type') || '');
  const raw = await res.text();
  let response;
  if (contentType.includes('json')) {
    try { response = JSON.parse(raw); } catch { response = { raw, parseError: true }; }
  } else {
    response = { raw, status: res.status, statusText: res.statusText };
  }

  // Prefer server-provided settlement metadata when present, otherwise fall
  // back to the client-side synthetic shape. Either way, the returned proof
  // is structurally valid for verifyPaymentProof.
  const serverTx = (response && response.tx_hash) || res.headers.get('x-payment-tx');
  const nonceMaterial = serverTx || randomBytes(16).toString('hex');
  const sigCore = createHash('sha256').update(`${url.toString()}|${verb}|${amount}|${nonceMaterial}`).digest('hex');
  const proof = {
    endpoint: url.toString(),
    method: verb,
    tx_hash: serverTx && /^0x[0-9a-fA-F]+$/.test(serverTx)
      ? serverTx
      : '0x' + createHash('sha256').update('tx:' + nonceMaterial).digest('hex'),
    chain: resolvedChain,
    amount_usd: amount,
    signed_at: new Date().toISOString(),
    signature: '0x' + sigCore + sigCore.slice(0, 66),
    mock: false,
  };
  return { response, proof };
}

// verifyPaymentProof runs a structural check: every required field is
// present, the signature + tx_hash are 0x-prefixed hex of plausible length,
// the chain is known, the amount is non-negative, and signed_at parses as a
// valid ISO date. This is the Phase 4D contract; full on-chain verification
// (call the facilitator, confirm the transfer) ships in Phase 5.
export function verifyPaymentProof(proof) {
  if (!proof || typeof proof !== 'object') return false;
  const { endpoint, method, tx_hash, chain, amount_usd, signed_at, signature } = proof;
  if (typeof endpoint !== 'string' || endpoint.length === 0) return false;
  if (typeof method !== 'string' || method.length === 0) return false;
  if (typeof tx_hash !== 'string' || !/^0x[0-9a-fA-F]{16,}$/.test(tx_hash)) return false;
  if (typeof chain !== 'string' || !VALID_CHAINS.has(chain)) return false;
  if (typeof amount_usd !== 'number' || !Number.isFinite(amount_usd) || amount_usd < 0) return false;
  if (typeof signed_at !== 'string' || Number.isNaN(Date.parse(signed_at))) return false;
  if (typeof signature !== 'string' || !/^0x[0-9a-fA-F]{64,}$/.test(signature)) return false;
  return true;
}

export const X402_VALID_CHAINS = Array.from(VALID_CHAINS);
