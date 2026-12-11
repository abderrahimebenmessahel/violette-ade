// lib/user-values-parser.mjs
// Extracts structured key-value pairs from a user message so polycode can
// apply them to workspace placeholders WITHOUT sending them through the
// LLM. Paradigm shift from v1.4.7: mechanical placeholder-swap is a DATA
// operation, not a model decision. The LLM does creative work (new pages,
// copy); polycode does the swap deterministically.
//
// Parser is conservative: only extracts patterns with a strong "user is
// providing a value" shape. Ambiguous input (e.g. plain URLs without
// context) is left for the LLM.

const EMAIL_RE = /\b(?:email|e-?mail|contact)\s*(?:is|:|=)?\s*([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/i;
const BARE_EMAIL_RE = /\b([\w.+-]+@[\w-]+(?:\.[\w-]+)+)\b/;

const PHONE_RE = /\b(?:phone|tel|telephone|number|call)\s*(?:is|:|=)?\s*([+()\d\s.-]{7,25})/i;

const INSTAGRAM_RE = /\b(?:ig|insta(?:gram)?)\s*(?:is|:|=|handle)?\s*@?([a-zA-Z0-9_.]+)/i;
const TWITTER_RE = /\b(?:twitter|x(?:\s*handle)?)\s*(?:is|:|=)?\s*@?([a-zA-Z0-9_.]+)/i;
const TIKTOK_RE = /\b(?:tiktok|tt)\s*(?:is|:|=|handle)?\s*@?([a-zA-Z0-9_.]+)/i;

const ADDRESS_RE = /\b(?:address|located|location)\s*(?:is|at|:)?\s*([^.\n]{5,120})/i;
const HOURS_RE = /\b(?:hours?|open)\s+(?:are|is|:)?\s*([^.\n]{3,60})/i;

// "features are X, Y, and Z" / "we sell X, Y, Z" / "our products are X, Y, Z"
const FEATURES_RE =
  /\b(?:features?|services?|products?|offerings?|we\s+(?:sell|offer|make)|specialt(?:y|ies))\s+(?:are|is|:|include)?\s*([^.\n]{5,200})/i;

// "my name is X" / "business is called X" / "called X"
const BRAND_RE = /\b(?:my\s+(?:business|store|shop|bakery|company)\s+(?:name\s+)?is|called)\s+([A-Z][\w&' ]{1,40})/;

// Segment splitter — comma OR " and " OR period OR semicolon. Each
// segment then gets matched independently so "features are A/B, hours
// are 7-4, add a menu" doesn't spill one field into the next.
const SEGMENT_SPLIT_RE = /\s*,\s*|\s+and\s+|\s*;\s*|\s*\.\s+/i;

// Feature-list is special: the FEATURE segment can contain an internal
// "and" ("sourdough and seasonal pastries") — so when we match features
// we split on a narrower separator.
const FEATURE_ITEM_SPLIT_RE = /\s*,\s*|\s+and\s+|\s+\/\s+|\s*\|\s*/i;

function firstMatch(segments, regex) {
  for (const seg of segments) {
    const m = seg.match(regex);
    if (m && m[1]) return m[1].trim();
  }
  return null;
}

export function parseUserValues(message) {
  if (!message || typeof message !== 'string') return {};
  const out = {};
  const segments = message.split(SEGMENT_SPLIT_RE).map((s) => s.trim()).filter(Boolean);

  const email = firstMatch(segments, EMAIL_RE) || firstMatch(segments, BARE_EMAIL_RE);
  if (email) out.email = email;

  const phone = firstMatch(segments, PHONE_RE);
  if (phone) {
    const cleaned = phone.replace(/\s+/g, ' ').trim();
    if (/\d{3}/.test(cleaned)) out.phone = cleaned;
  }

  const ig = firstMatch(segments, INSTAGRAM_RE);
  if (ig) out.instagram = '@' + ig.replace(/^@/, '');

  const tw = firstMatch(segments, TWITTER_RE);
  if (tw) out.twitter = '@' + tw.replace(/^@/, '');

  const tt = firstMatch(segments, TIKTOK_RE);
  if (tt) out.tiktok = '@' + tt.replace(/^@/, '');

  const addr = firstMatch(segments, ADDRESS_RE);
  if (addr) out.address = addr;

  const hrs = firstMatch(segments, HOURS_RE);
  if (hrs) out.hours = hrs;

  // Features — scan segments; when one matches the feature trigger, take
  // the tail of that segment plus any immediately-following segments that
  // don't match another keyed trigger. Short-circuit on the next keyed
  // segment so we don't swallow "hours" or "add a menu page".
  const featTriggerRe = FEATURES_RE;
  const otherTriggers = [EMAIL_RE, PHONE_RE, INSTAGRAM_RE, TWITTER_RE, TIKTOK_RE, ADDRESS_RE, HOURS_RE];
  for (let i = 0; i < segments.length; i++) {
    const m = segments[i].match(featTriggerRe);
    if (!m) continue;
    const items = [];
    if (m[1]) {
      for (const x of m[1].split(FEATURE_ITEM_SPLIT_RE)) {
        const t = x.trim();
        if (t && t.length > 1 && t.length < 80) items.push(t);
      }
    }
    // Pull tail segments that don't look like another field or a page request
    for (let j = i + 1; j < segments.length; j++) {
      if (otherTriggers.some((re) => re.test(segments[j]))) break;
      if (/\b(?:add|make|build|create)\s+a?\s*(page|section|form|chart)/i.test(segments[j])) break;
      const t = segments[j].trim();
      if (t && t.length > 1 && t.length < 80) items.push(t);
    }
    if (items.length > 0) {
      out.features = items;
      break;
    }
  }

  const brand = firstMatch(segments, BRAND_RE);
  if (brand) out.brand = brand;

  return out;
}

// For each known value, list the placeholder tokens polycode would have
// written in the scaffold. Case-insensitive match at swap time.
const TOKEN_MAP = {
  email: ['[email pending]', '[your email]', '[email]'],
  phone: ['[phone pending]', '[your phone]', '[phone]'],
  instagram: ['[Instagram pending]', '[IG pending]', '[instagram pending]', '[@ig]', '[your IG]'],
  twitter: ['[Twitter pending]', '[twitter pending]', '[X pending]'],
  tiktok: ['[TikTok pending]', '[tiktok pending]'],
  address: ['[address pending]', '[your address]', '[city pending]', '[location pending]'],
  hours: ['[hours pending]', '[your hours]'],
  brand: ['[brand pending]', '[business name pending]'],
};

// Catch-all tokens the scaffold commonly emits when the model doesn't
// split contact info into typed fields. These expand to a full multi-
// line block using whatever values the user provided. Live-observed
// 2026-04-17: scaffold writes "[contact info pending]" even when the
// prompt suggests typed tokens.
export const CATCHALL_CONTACT_TOKENS = [
  '[contact info pending]',
  '[contact pending]',
  '[contact details pending]',
  '[contact information pending]',
  '[get in touch pending]',
  '[reach us pending]',
];

export const CATCHALL_FEATURES_TOKENS = [
  '[features pending]',
  '[feature 1 pending]',
  '[feature 2 pending]',
  '[feature 3 pending]',
  '[feature list pending]',
  '[our features pending]',
  '[services pending]',
  '[products pending]',
];

export const CATCHALL_HERO_TOKENS = [
  '[hero photo pending]',
  '[hero photo: describe or say generate]',
  '[hero image pending]',
];

export function tokensFor(key) {
  return TOKEN_MAP[key] || [];
}
