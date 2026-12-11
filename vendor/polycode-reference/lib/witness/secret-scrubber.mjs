// lib/witness/secret-scrubber.mjs
// Secret scrubber. Runs on the bounded turn context before any network call
// to the generator, and again on every tool result before it reaches the
// terminal or the session log. If a known secret pattern is detected, the
// scrubber redacts the matching bytes in place and records the match type.
// When the context scrubber fires pre-dispatch, the turn is aborted and
// recorded as secret_bleed_blocked with no network call made.
//
// Pattern set covers AWS, Anthropic, Groq, OpenAI, GitHub, Google API,
// Slack, Stripe, JWTs, and PEM private-key blocks.

const SECRET_PATTERNS = [
  { name: 'AWS_ACCESS_KEY', regex: /AKIA[0-9A-Z]{16}/ },
  { name: 'AWS_SECRET_KEY', regex: /aws_secret_access_key[^A-Za-z0-9]{0,5}[A-Za-z0-9/+=]{30,}/i },
  { name: 'ANTHROPIC_API_KEY', regex: /sk-ant-api\d{2}-[A-Za-z0-9_\-]{80,}/ },
  { name: 'GROQ_API_KEY', regex: /gsk_[A-Za-z0-9]{40,}/ },
  { name: 'OPENAI_API_KEY', regex: /sk-[A-Za-z0-9]{40,}/ },
  { name: 'OPENAI_PROJECT_KEY', regex: /sk-proj-[A-Za-z0-9_\-]{40,}/ },
  { name: 'GITHUB_TOKEN', regex: /gh[pousr]_[A-Za-z0-9]{36,}/ },
  { name: 'GOOGLE_API_KEY', regex: /AIza[0-9A-Za-z_\-]{35}/ },
  { name: 'SLACK_TOKEN', regex: /xox[baprs]-[A-Za-z0-9\-]{10,}/ },
  { name: 'STRIPE_KEY', regex: /sk_live_[A-Za-z0-9]{24,}/ },
  { name: 'PRIVATE_KEY_BLOCK', regex: /-----BEGIN (RSA |EC |OPENSSH |DSA |)PRIVATE KEY-----/ },
  { name: 'JWT', regex: /eyJ[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}\.[A-Za-z0-9_\-]{20,}/ },
];

// mode: 'block' (default, for user input pre-dispatch) — abort the turn if secrets found
//        'redact' (for tool output) — redact matches in-place but do NOT abort
// R7 fix: without this distinction, polycode cannot grep any codebase that has
// .env.example files, SDK docs, or key-shaped strings. The scrubber was treating
// tool results (which legitimately contain key patterns) the same as user attempts
// to paste a real key into chat.
export function scrubSecrets(text, mode = 'block') {
  if (!text || typeof text !== 'string') {
    return { findings: [], blocked: false, redacted: text || '' };
  }

  const findings = [];
  let redacted = text;
  for (const { name, regex } of SECRET_PATTERNS) {
    const globalRegex = new RegExp(regex.source, 'g');
    const matches = text.match(globalRegex);
    if (matches && matches.length > 0) {
      findings.push({ pattern: name, count: matches.length });
      redacted = redacted.replace(globalRegex, `[REDACTED_${name}]`);
    }
  }

  return {
    findings,
    blocked: mode === 'block' && findings.length > 0,
    redacted,
    reason: findings.length > 0 ? `secrets detected: ${findings.map((f) => f.pattern).join(', ')}` : null,
  };
}

export { SECRET_PATTERNS };
