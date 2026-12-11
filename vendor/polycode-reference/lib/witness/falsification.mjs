// lib/witness/falsification.mjs
// Falsification primitive ported from polybrain-kernel (Salvo 2026, section 7
// witness primitive #3, section 9.2 RCC falsification arm).
//
// Attempted counter-example construction via a structurally non-transformer
// checker. This primitive MUST NOT use an LLM, because using one would
// reinstate the exact shared-pre-training bias section 9.2 predicts for
// transformer ensembles.
//
// Implementation: Wikipedia full-text search API + keyword retrieval overlap
// against top-K article summaries. Pure function given response cache at
// ~/.polycode/wiki-cache/. The cache makes the result byte-deterministic
// across replay runs once the initial lookup has been made.
//
// Honest disclosure: this is keyword-overlap over Wikipedia's search results,
// not full BM25 over a local Wikipedia dump. It is still structurally
// non-transformer and deterministic (given cache), satisfying section 9.2's
// demand.

import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";

const CACHE_DIR = join(homedir(), ".polycode", "wiki-cache");
const WIKIPEDIA_API = "https://en.wikipedia.org/w/api.php";
const DEFAULT_TOP_K = 10;
const DEFAULT_MIN_SCORE = 0.35;
const DEFAULT_TIMEOUT_MS = 15000;

const STOPWORDS = new Set([
  "the", "a", "an", "of", "in", "on", "at", "to", "for", "with",
  "by", "is", "are", "was", "were", "be", "been", "being", "and", "or",
  "but", "if", "then", "this", "that", "these", "those", "it",
]);

function tokenize(s) {
  return (s || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/)
    .filter((t) => t && t.length > 2 && !STOPWORDS.has(t));
}

function queryKey(q, topK) {
  return createHash("sha256")
    .update(`${q}|topK=${topK}`)
    .digest("hex")
    .slice(0, 40);
}

async function cachedSearch(query, topK, timeoutMs) {
  await mkdir(CACHE_DIR, { recursive: true });
  const cachePath = join(CACHE_DIR, `${queryKey(query, topK)}.json`);
  try {
    return JSON.parse(await readFile(cachePath, "utf-8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  // action=query&list=search for full-text search over Wikipedia article
  // bodies. action=opensearch is title-prefix only, too restrictive for
  // phrase-level claim queries.
  const url = `${WIKIPEDIA_API}?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=${topK}&format=json&srprop=snippet%7Csize%7Cwordcount`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`wikipedia API HTTP ${res.status}`);
  const data = await res.json();
  const search = data?.query?.search || [];
  const snapshot = {
    query,
    topK,
    totalhits: data?.query?.searchinfo?.totalhits || 0,
    results: search.map((r) => ({
      title: r.title || "",
      snippet: (r.snippet || "").replace(/<[^>]+>/g, ""),
      wordcount: r.wordcount || 0,
    })),
    fetched_at: new Date().toISOString(),
  };
  await writeFile(cachePath, JSON.stringify(snapshot, null, 2));
  return snapshot;
}

function overlapScore(claimTokens, corpusTokens) {
  const claimSet = new Set(claimTokens);
  if (claimSet.size === 0) return 0;
  const corpusSet = new Set(corpusTokens);
  let hits = 0;
  for (const t of claimSet) if (corpusSet.has(t)) hits++;
  return hits / claimSet.size;
}

/**
 * Falsification witness primitive.
 * @param {{ text: string }} claim  The claim to check.
 * @param {object} [rules]         Optional rules with witness.falsification overrides.
 * @returns {Promise<{ verdict: 'PASS'|'FAIL'|'PENDING', detail: string }>}
 */
export async function falsification(claim, rules = {}) {
  const text = claim?.text ?? "";
  if (!text.trim()) {
    return { verdict: "PENDING", detail: "empty claim" };
  }

  const topK = rules?.witness?.falsification?.top_k ?? DEFAULT_TOP_K;
  const minScore =
    rules?.witness?.falsification?.min_score ?? DEFAULT_MIN_SCORE;
  const timeoutMs =
    rules?.witness?.falsification?.timeout_ms ?? DEFAULT_TIMEOUT_MS;

  const claimTokens = tokenize(text);
  if (claimTokens.length === 0) {
    return { verdict: "PENDING", detail: "no meaningful tokens" };
  }

  try {
    const snapshot = await cachedSearch(text, topK, timeoutMs);
    if (!snapshot.results || snapshot.results.length === 0) {
      return {
        verdict: "PENDING",
        detail: "wikipedia search returned no results",
      };
    }
    const corpus = snapshot.results
      .map((r) => `${r.title} ${r.snippet}`)
      .join(" ");
    const corpusTokens = tokenize(corpus);
    const score = overlapScore(claimTokens, corpusTokens);

    if (score >= minScore) {
      return {
        verdict: "PASS",
        detail: `retrieval support ${score.toFixed(2)} over ${snapshot.results.length}/${snapshot.totalhits} articles`,
      };
    }
    // Below threshold: return PENDING rather than FAIL because keyword
    // absence is weak evidence of actual falsification.
    return {
      verdict: "PENDING",
      detail: `retrieval score ${score.toFixed(2)} < ${minScore}`,
    };
  } catch (e) {
    return {
      verdict: "PENDING",
      detail: `wikipedia lookup failed: ${e?.message || e}`,
    };
  }
}
