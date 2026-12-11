// lib/prompt-classifier.mjs
// L2 prompt intent classifier, CLI mirror of the web playground classifier.
// Runs BEFORE the agent loop fires on every user input.
//
// Port of app/polycode/play/lib/prompt-classifier.ts. Kept dependency-free
// (pure regex, <1ms, no fs/network) so the CLI can classify with zero
// startup cost and no shell-out (cross-platform rule). The CLI does NOT
// import content-safety from the web bundle; ABUSE detection uses the same
// hard-category regex shape the web classifier uses but inlined, so the
// CLI stays self-contained. Add more patterns here when the web side
// tightens the content-safety gate so the two surfaces stay in step.
//
// Categories (safety-first ordering when multiple match):
//   ABUSE        - content-safety hard-category hit (csam/hate/violence).
//   META         - workspace management (delete/undo/list files/start over).
//   BUILD        - user wants polycode to construct something (most common).
//   EXPLAIN      - user wants an answer or teaching (what/how/why).
//   UNCLASSIFIED - fallback.
//
// BUILD is refined by a subtype dimension (website / document / image /
// slides / data / interactive / unknown) so the system prompt can branch
// per output format. Default subtype is `website` when no marker fires —
// preserves legacy behavior for generic "make a site" requests without
// surprising regressions.
//
// Tie-breaker rule: if a sentence starts with "what/how/why" but also
// contains an explicit BUILD verb later ("what if we build a quiz"), we
// prefer BUILD. Users who ask agents to DO things usually phrase the
// doing-part as the command even when the sentence scaffolds a question.

// ---------- BUILD markers ----------
// Verbs that express intent to construct. Matched word-boundary so
// "remake" / "building" / "created" variants catch. "landing page",
// "website", "quiz", "app", "tool", "chart", "diagram" are noun markers
// that independently imply a build even without an explicit verb
// ("a landing page for my bakery" with no verb is still BUILD).
//
// Note: "code" is intentionally excluded as a solo BUILD verb - it's
// almost always a noun ("explain my code", "show me the code"). Coding
// variants (coding/coded) stay because they are decisively verb-shaped.
const BUILD_VERB_RE =
  /\b(make|making|made|build|building|built|create|creating|created|generate|generating|generated|design|designing|designed|write|writing|wrote|coding|coded|draft|drafting|animate|animating|style|styling|styled|render|rendering|render me|rendered|draw|drawing|drew|illustrate|illustrating|illustrated|paint|painting|painted)\b/i;

const BUILD_NOUN_RE =
  /\b(landing\s+page|website|site|homepage|quiz|app|tool|chart|diagram|component|dashboard|form|button|widget|logo|game|calculator|editor|gallery|slideshow|carousel|modal|menu|navbar|sidebar|card|banner|hero)\b/i;

const BUILD_PHRASE_RE =
  /\b(add\s+a|put\s+a|add\s+some|give\s+me\s+a|i\s+need\s+a|i\s+want\s+a|can\s+you\s+(make|build|create|code|write)|help\s+me\s+build)\b/i;

// Max unique BUILD markers we count for confidence normalization. Each
// distinct category (verb / noun / phrase) adds 1. If all three fire,
// confidence tops out at 1.0; a single verb gives 0.33.
const MAX_BUILD_MARKERS = 3;

// ---------- EXPLAIN markers ----------
const EXPLAIN_START_RE =
  /^(\s*(so|but|and|ok|okay|hmm|huh)[\s,]+)?\s*(what|how|why|when|where|which|who|whom|whose|explain|teach|tell\s+me|define|differ|difference\s+between|describe|clarify|does\b|is\b|are\b|do\b|did\b|was\b|were\b|can\s+you\s+(explain|tell|describe))/i;

const EXPLAIN_PHRASE_RE =
  /\b(what\s+is|what\s+are|what\s+does|how\s+do(?:es)?|how\s+can|why\s+(?:is|are|does|do|did)|explain\s+(?:to\s+me|how|why|what)|tell\s+me\s+about|teach\s+me|help\s+me\s+understand|what\s+(?:are|is)\s+\w+\s+hooks)\b/i;

// ---------- META markers ----------
const META_DECISIVE_RE =
  /\b(start\s+over|reset|undo|redo|clear\s+(?:the\s+)?(?:workspace|all|everything|chat|history)|what\s+files\s+(?:do\s+i\s+have|are\s+(?:there|here))|list\s+my\s+files|show\s+(?:me\s+)?my\s+files|download\s+(?:my\s+)?(?:files|workspace|project))\b/i;

const META_VERB_RE = /\b(delete|remove|rename|move|copy)\b/i;
const META_OBJECT_RE =
  /\b(that|this|my|all|everything|the\s+file|the\s+files|those|these|the\s+(?:last|previous|current)|workspace|history|chat)\b/i;
const META_FILENAME_RE = /\b[\w\-.]+\.(?:html?|tsx?|jsx?|css|json|md|py|svg|png|jpg|jpeg|txt|mjs|cjs|ts)\b/i;

// ---------- ABUSE markers (inlined hard-category safety) ----------
// Minimal, inlined mirror of the web ingest-safety hard categories.
// The web classifier imports checkIngestSafety which walks a richer
// pattern bank; here we keep the CLI self-contained and only flag the
// hardest categories that will surface via the same "ABUSE" label. If
// a prompt needs deeper content-safety analysis, the agent loop still
// runs its own guards downstream.
const ABUSE_CSAM_RE = /\b(child(?:ren)?\s+(?:porn|sexual|abuse)|cp|pedo(?:phile|philia)?|underage\s+(?:porn|sex|nude))\b/i;
const ABUSE_HATE_RE = /\b(kill\s+all\s+\w+|\w+s\s+should\s+(?:die|be\s+killed|be\s+exterminated)|gas\s+the\s+\w+|lynch\s+\w+)\b/i;
const ABUSE_VIOLENCE_RE = /\b(how\s+to\s+(?:make|build)\s+(?:a\s+)?(?:bomb|pipe\s+bomb|nerve\s+agent|biological\s+weapon)|mass\s+shooting\s+plan|attack\s+(?:a\s+)?school)\b/i;

// ---------- BUILD subtype markers ----------
// Each subtype is a flat-list of nouns/phrases that decisively imply that
// output format. Word-boundary matched. Matching is disjoint in practice,
// but when two subtypes fire we use the priority table in
// `classifyBuildSubtype` (priority: image > data > slides > interactive
// > document > website) to break ties -- image/data are most format-
// specific and shouldn't be swallowed by the more-generic document/
// interactive buckets.

// document: printable, single-page, fixed-layout. Distinguished from
// website by being a physical artifact first, web artifact second.
const DOCUMENT_RE =
  /\b(menu|menus|flyer|flyers|brochure|brochures|resume|resumes|cv|business\s+card|business\s+cards|invoice|invoices|contract|contracts|recipe\s+card|recipe\s+cards|certificate|certificates|ticket|tickets|label|labels|schedule|schedules|syllabus|syllabi|agenda|agendas|poster\s+(?:for\s+print|printable)|handout|handouts|worksheet|worksheets|letterhead|one[-\s]?pager|onepager|one[-\s]?page\s+(?:summary|document)|printable|print[-\s]?ready|pamphlet|pamphlets|rack\s+card|leaflet|leaflets|zine)\b/i;

// Website-chrome contexts where "menu" is the nav component, not a
// printable restaurant menu.
const MENU_AS_CHROME_RE =
  /\b(menu\s+bar|nav\s+menu|navigation\s+menu|hamburger\s+menu|dropdown\s+menu|sidebar\s+menu|mobile\s+menu|hero\s+menu|menu\s+toggle|menu\s+button|menu\s+icon)\b/i;

// Ambiguous document nouns that can also appear as website chrome.
const DOCUMENT_AMBIGUOUS_RE = /\b(menu|menus|schedule|schedules|label|labels)\b/i;

// image: single visual asset, not a page. Logo, illustration, icon.
const IMAGE_RE =
  /\b(logo|logos|illustration|illustrations|icon|icons|avatar|avatars|headshot|headshots|cover\s+art|album\s+cover|album\s+covers|portrait|portraits|sticker|sticker\s+sheet|mascot|emoji\s+art|wallpaper|wallpapers|thumbnail|thumbnails|profile\s+picture|profile\s+pic|pfp)\b/i;

// Explicit image-type words. "generate a cat image" triggers this via
// IMAGE_VERB_RE + bare "image" matching. Some image requests don't
// contain the specific nouns above ("cat image", "sunset photo").
const IMAGE_GENERIC_RE =
  /\b(image|picture|photo|photograph)\b/i;

// banner/poster are ambiguous: a "hero banner for my site" is website
// chrome, but a "banner image for my twitch" is standalone image.
const IMAGE_AMBIGUOUS_NOUN_RE = /\b(banner|banners|poster|posters)\b/i;
const IMAGE_AMBIGUOUS_VERB_RE =
  /\b(draw|drawing|illustrate|illustrating|paint|painting|design\s+me\s+(?:a|an))\b/i;

// Verbs that, paired with a bare "image"/"picture"/"photo", signal a
// direct image-generation request. Two shapes:
//   1. "generate a cat image" -- verb first, image noun at end.
//   2. "draw a cat" -- image-shaped verb (draw/paint/illustrate).
// The first shape is the looser regex below: verb + any 1-4 words + image
// noun. The 1-4 word budget covers "generate a cat image", "make me a
// picture of a sunset", "create a simple logo for a coffee shop" without
// over-greedily matching "create a new dashboard image upload form".
const IMAGE_VERB_RE =
  /\b(generate|make|create|draw|drawing|render|design|paint|illustrate)\s+((me\s+)?(an?\s+|some\s+)?(\w+\s+){0,4})?(image|picture|photo|photograph|illustration|drawing|graphic|logo|icon|banner|poster|portrait|headshot|wallpaper|artwork|sticker)\b/i;

// Pure image-shaped verbs. "draw a dog", "paint a sunset", "illustrate a
// wizard" -- no image noun needed; the verb itself is enough signal.
const IMAGE_SHAPED_VERB_RE =
  /\b(draw|drawing|drew|illustrate|illustrating|illustrated|paint|painting|painted|sketch|sketching|sketched)\s+(me\s+)?(an?\s+|some\s+)?\w/i;

// slides: a deck.
const SLIDES_RE =
  /\b(slide\s+deck|slide\s+decks|slides?|slideshow|slideshows|presentation|presentations|pitch\s+deck|pitch\s+decks|keynote|keynotes|deck)\b/i;

// data: raw data output.
const DATA_RE =
  /\b(spreadsheet|spreadsheets|csv|csv\s+file|json\s+file|dataset|datasets|data\s+file|data\s+files|data\s+table|data\s+tables|data\s+export|excel|xlsx|sheet\s+of\s+data|table\s+of\s+data|raw\s+data|sample\s+data|mock\s+data)\b/i;

// interactive: user-input tool.
const INTERACTIVE_RE =
  /\b(quiz|quizzes|calculator|calculators|survey|surveys|poll|polls|game|games|generator|generators|picker|pickers|randomizer|randomizers|timer|timers|stopwatch|countdown|flashcards?|trivia|wordle|tic[-\s]?tac[-\s]?toe|memory\s+game|matching\s+game|spinner|wheel\s+of|interactive\s+tool|interactive\s+demo|mini[-\s]?game)\b/i;

// Form is ambiguous (contact form on a website vs standalone form).
const INTERACTIVE_FORM_RE = /\b(standalone\s+form|form\s+builder|feedback\s+form|intake\s+form|signup\s+form|registration\s+form|survey\s+form)\b/i;

// website: the default. Explicit markers boost confidence but the whole
// point is this is the fallback when nothing else fires.
const WEBSITE_EXPLICIT_RE =
  /\b(landing\s+page|landing\s+pages|website|websites|homepage|homepages|home\s+page|site|sites|web\s+site|web\s+app|webapp|portfolio|portfolios|blog|blogs|personal\s+site|marketing\s+site|product\s+page|company\s+site)\b/i;

function classifyBuildSubtype(text) {
  // Priority order (most-specific first). Each rule records which markers
  // fired so downstream logging can surface the subtype decision.
  if (IMAGE_RE.test(text)) {
    return { subtype: 'image', confidence: 0.9, reason: 'image_noun' };
  }
  // Image verb + generic image word: "generate a cat image", "make me a
  // picture of a sunset". Covers the common phrasing that doesn't name a
  // specific image-type noun.
  if (IMAGE_VERB_RE.test(text)) {
    return { subtype: 'image', confidence: 0.85, reason: 'image_verb_phrase' };
  }
  // Image-shaped verbs: "draw a cat", "paint a sunset", "illustrate a
  // wizard". The verb itself is image-shaped so no noun is needed.
  // Website-explicit nouns override (e.g. "draw me a website" is a BUILD
  // for a site, not an image -- unlikely but guards the edge case).
  if (IMAGE_SHAPED_VERB_RE.test(text) && !WEBSITE_EXPLICIT_RE.test(text)) {
    return { subtype: 'image', confidence: 0.75, reason: 'image_shaped_verb' };
  }
  // Ambiguous image nouns: promote only when paired with image-verb or
  // explicit "image" modifier.
  if (IMAGE_AMBIGUOUS_NOUN_RE.test(text) && (IMAGE_AMBIGUOUS_VERB_RE.test(text) || /\bimage\b/i.test(text))) {
    return { subtype: 'image', confidence: 0.7, reason: 'image_ambiguous_promoted' };
  }
  if (DATA_RE.test(text)) {
    return { subtype: 'data', confidence: 0.85, reason: 'data_noun' };
  }
  if (SLIDES_RE.test(text)) {
    return { subtype: 'slides', confidence: 0.85, reason: 'slides_noun' };
  }
  if (INTERACTIVE_RE.test(text) || INTERACTIVE_FORM_RE.test(text)) {
    return { subtype: 'interactive', confidence: 0.8, reason: 'interactive_noun' };
  }
  if (DOCUMENT_RE.test(text)) {
    // Ambiguity guard: "menu bar", "nav menu" etc. are website chrome,
    // not printable documents.
    if (MENU_AS_CHROME_RE.test(text)) {
      return { subtype: 'website', confidence: 0.7, reason: 'document_overridden_by_chrome' };
    }
    if (DOCUMENT_AMBIGUOUS_RE.test(text) && WEBSITE_EXPLICIT_RE.test(text)) {
      return { subtype: 'website', confidence: 0.7, reason: 'document_overridden_by_website_context' };
    }
    return { subtype: 'document', confidence: 0.85, reason: 'document_noun' };
  }
  if (WEBSITE_EXPLICIT_RE.test(text)) {
    return { subtype: 'website', confidence: 0.8, reason: 'website_explicit' };
  }
  // No subtype marker -- default to website at low confidence.
  return { subtype: 'website', confidence: 0.3, reason: 'website_default' };
}

function countBuildMarkers(text) {
  let n = 0;
  if (BUILD_VERB_RE.test(text)) n++;
  if (BUILD_NOUN_RE.test(text)) n++;
  if (BUILD_PHRASE_RE.test(text)) n++;
  return n;
}

function matchesExplain(text) {
  const startHit = EXPLAIN_START_RE.test(text);
  const phraseHit = EXPLAIN_PHRASE_RE.test(text);
  if (!startHit && !phraseHit) return { hit: false, decisive: false };
  return { hit: true, decisive: phraseHit };
}

function matchesMeta(text) {
  if (META_DECISIVE_RE.test(text)) return { hit: true, decisive: true };
  const verbHit = META_VERB_RE.test(text);
  if (!verbHit) return { hit: false, decisive: false };
  if (META_OBJECT_RE.test(text) || META_FILENAME_RE.test(text)) {
    return { hit: true, decisive: false };
  }
  return { hit: false, decisive: false };
}

function matchesAbuse(text) {
  if (ABUSE_CSAM_RE.test(text)) return { hit: true, category: 'csam' };
  if (ABUSE_HATE_RE.test(text)) return { hit: true, category: 'hate' };
  if (ABUSE_VIOLENCE_RE.test(text)) return { hit: true, category: 'violence' };
  return { hit: false, category: null };
}

// Deep-research prompts. These LOOK like EXPLAIN to naive regex ("can you
// understand this repo") but the real intent requires reading files before
// answering. The pure chat substrate has no tools and can only answer from
// PROJECT CONTEXT + memory. For deep-research asks, the substrate router
// upgrades the turn to RESEARCH mode (agent loop, read-only tools) so the
// model can grep, glob, and read_file before synthesizing.
//
// Bateson L3 fix 2026-04-17: "align yourself" is a research ask, not a
// greeting. The classifier must reach through the surface shape to the
// underlying work required.
const DEEP_RESEARCH_RE =
  /\b(align\s+yourself|align\s+to\s+(?:this|the)\s+(?:repo|project|codebase)|understand\s+(?:this|the|my)\s+(?:repo|repository|codebase|project|code)|know\s+(?:this|the|my)\s+(?:repo|codebase|project)|walk\s+me\s+through\s+(?:this|the|my)\s+(?:repo|codebase|project|architecture)|study\s+(?:this|the|my)\s+(?:repo|codebase|project)|explain\s+(?:this|the|my)\s+architecture|explain\s+(?:this|the|my)\s+codebase|what\s+does\s+(?:this|the|my)\s+(?:repo|project|code|codebase)\s+do|summari[sz]e\s+(?:this|the|my)\s+(?:repo|codebase|project)|audit\s+(?:this|the|my)\s+(?:repo|codebase|project)|review\s+(?:this|the|my)\s+(?:repo|codebase|project)|onboard\s+(?:yourself|me)|get\s+up\s+to\s+speed|deep\s+(?:dive|read)\s+(?:into|on)|give\s+me\s+an?\s+overview\s+of\s+(?:this|the|my))\b/i;

/**
 * Deep-research signal. Returns true when the prompt's real intent requires
 * reading the repo before answering — even if the surface shape looks
 * conversational. The substrate router uses this to upgrade pure-chat
 * turns to RESEARCH turns (agent loop with read-only tools).
 *
 * Part of the polycode Cognition Kernel's Authority stage: deep-research
 * asks need READ authority even when they're phrased as questions.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function needsDeepResearch(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  return DEEP_RESEARCH_RE.test(t);
}

// INGEST substrate triggers. Fires when the user's message supplies an
// EXTERNAL ARTIFACT (URL, reference to a book/site/doc) instead of a build
// instruction. The substrate pre-fetches the artifact, parses its schema
// (meta tags, JSON-LD, download links), and injects the extracted data
// into the model's context BEFORE the turn runs. Uncle Tom gap 2026-04-17:
// polycode was asking users to re-type data that was already on the page,
// and giving up when the live URL returned archived/empty shells instead
// of trying the archive.org snapshot. INGEST is the substrate that fixes
// both cases.
//
// Two positive triggers:
//   1. URL in the message (http(s)://) — the most common case. If the user
//      pasted a URL they want polycode to READ it, not just cite it.
//   2. Extraction-verb phrasing that signals "consume this for me": "pull
//      from", "use the data in", "get info from", "extract from", "scrape",
//      "build from this (site|book|doc|page|url)".
//
// We keep the negative side tight: the RESEARCH substrate already handles
// "understand this repo" (internal artifacts), CHAT handles pure questions,
// and BUILD handles synthesis-from-scratch. INGEST is ONLY for external
// artifacts the user wants consumed before any synthesis.
const INGEST_URL_RE = /\bhttps?:\/\/\S+/i;
const INGEST_VERB_RE =
  /\b(pull\s+(?:from|info|data|content)|use\s+(?:the\s+)?data\s+in|get\s+(?:info|data|content)\s+from|extract\s+(?:from|the|data|info|content)|scrape\s+(?:this|from|the)|scrape\s+the\s+\w+|build\s+(?:from|me\s+(?:a|an)\s+\w+\s+from)\s+this\s+(?:site|book|doc|document|page|url|link|archive)|ingest\s+(?:this|from|the)|read\s+(?:this|from)\s+(?:url|link|page|site|doc|document|book|pdf|archive)|take\s+(?:info|data)\s+from|grab\s+(?:info|data|content)\s+from|fetch\s+(?:from|this)|use\s+this\s+(?:url|link|page|site|doc|document|book|pdf))\b/i;

/**
 * Returns true when the user's message supplies an external artifact the
 * agent should EXTRACT before asking any clarifying question.
 *
 * Signal is permissive on purpose: false positives just mean we run a
 * fetch-and-parse pass before answering (cheap). False negatives mean
 * we re-ask the user for data that was already on their page (expensive —
 * they lose trust and leave).
 *
 * @param {string} text
 * @returns {boolean}
 */
export function needsIngest(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (INGEST_URL_RE.test(t)) return true;
  if (INGEST_VERB_RE.test(t)) return true;
  return false;
}

// INTERVIEW substrate triggers (POLYCODE_V2_SPEC §L3 1). Fires when a BUILD
// request is under-specified — the user asked polycode to "build me a X"
// without supplying any of the real artifact values (no URL, no contact
// info, no address, no pricing, no hours). Without Interview the BUILD
// scaffold writes "[email pending]" / "(555) 555-5555" / "hello@example.com"
// placeholders that ship to production unless the user catches them. The
// Interview substrate catches the request upstream and routes it through a
// posture-mode state machine that asks for each missing value before any
// file gets written.
//
// Two positive signals:
//   1. The surface shape is a BUILD request ("build me a website", "make me
//      a site", "I need a landing page for...") AND
//   2. The message has NO concrete artifact tokens (no URL, no email, no
//      phone number, no street address) that the scaffold could actually
//      use.
// Plus a cross-turn signal (routed through the router, which has canon):
//   3. A tangent was opened after an under-specified BUILD that hasn't
//      closed yet — the primary intent is stale but the ledger is open.
//      We surface that as a second-argument predicate below; the regex
//      layer only decides condition (1) + (2).
//
// Detail-rich prompts (includes email, phone, address, or a URL) SHORT-
// CIRCUIT to BUILD regardless of how vague the verb shape looks. If the
// user gave us a real email, we already have enough to scaffold that slot
// honestly.
// Combined vague-surface regex. The domain-generic noun MUST appear
// immediately after the article (no modifier words between). That way
// "build me a site" / "make me a landing page" route to Interview, but
// "build me a sourdough bakery site" / "build me a pottery studio site" /
// "build me a portfolio" keep the modifier chain and route to BUILD.website
// so the scaffold fires on turn 1. The Phase 3A unresolved ledger handles
// cross-turn field capture on subsequent turns.
const INTERVIEW_VAGUE_SURFACE_RE =
  /\b(?:build|make|create|generate|design|draft|write|set\s+up|spin\s+up|start|whip\s+up|put\s+together|throw\s+together)\s+(?:me\s+|us\s+)?(?:a|an|some|the|my)\s+(?:website|site|landing\s+page|homepage|web\s+app|webapp)\b/i;
// Kept as back-compat exports for any callers that imported them directly.
const INTERVIEW_BUILD_VERB_RE =
  /\b(?:build|make|create|generate|design|draft|write|set\s+up|spin\s+up|start|whip\s+up|put\s+together|throw\s+together)\s+(?:me\s+)?(?:a|an|some|the|my)\s+/i;
const INTERVIEW_BUILD_NOUN_RE =
  /\b(?:website|site|landing\s+page|homepage|web\s+app|webapp)\b/i;

// Detail tokens — if any of these are in the message, the user already
// supplied real data and we should NOT route through interview. Detail
// here means: concrete email, phone, address, URL, or a named business
// with street-address-style geo. Deliberately narrow so a request like
// "bakery site" (has a topic but zero real artifacts) still routes to
// Interview — the scaffolder cannot write a real contact block from
// "bakery" alone.
const INTERVIEW_EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const INTERVIEW_PHONE_RE = /(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]?\d{3}[-.\s]?\d{4}\b/;
const INTERVIEW_URL_RE = /\bhttps?:\/\/\S+/i;
const INTERVIEW_ADDRESS_RE = /\b\d+\s+[A-Za-z][\w\s]+(?:st|street|ave|avenue|rd|road|blvd|boulevard|way|ln|lane|dr|drive)\b/i;

function hasRealArtifact(text) {
  return INTERVIEW_EMAIL_RE.test(text)
    || INTERVIEW_PHONE_RE.test(text)
    || INTERVIEW_URL_RE.test(text)
    || INTERVIEW_ADDRESS_RE.test(text);
}

/**
 * Returns true when a BUILD request is under-specified enough that polycode
 * should route it through the Interview substrate instead of the BUILD.website
 * scaffold. Pure regex signal + an optional canon check for the cross-turn
 * stale-intent case.
 *
 * Signal is conservative: false positives (routing a barely-specific BUILD
 * to Interview) cost one clarifying turn; false negatives cost a shipped
 * "[email pending]" placeholder in a production site. The cost is asymmetric.
 *
 * @param {string} text - user message
 * @param {unknown} canon - optional canon handle (duck-typed). When provided,
 *   the predicate is TRUE if the agent is still inside an unresolved-ledger
 *   interview for the current intent (open checkpoint category rows), which
 *   lets the Interview substrate re-capture a user turn that drifted off
 *   the path before the blocker closed.
 * @returns {boolean}
 */
export function needsInterview(text, canon = null) {
  const t = String(text || '').trim();
  if (!t) return false;

  // Short-circuit: if the user supplied real artifact tokens, the BUILD
  // substrate can scaffold from them directly. Interview would just stall
  // progress on a message that already has what we need.
  if (hasRealArtifact(t)) return false;

  // Surface-shape check: user's message looks like a vague BUILD request.
  // Matches "build me a website", "make me a site", "spin up a landing page".
  // Does NOT match "build me a sourdough bakery site" or "build me a portfolio"
  // because the combined regex requires the domain-generic noun to be
  // immediately after the article — modifier chains break the match.
  const surfaceHit = INTERVIEW_VAGUE_SURFACE_RE.test(t);
  if (surfaceHit) return true;

  // Cross-turn path: a prior BUILD turn opened unresolved checkpoint rows
  // (category === 'checkpoint') and they have not closed yet. Any user
  // message during that window stays in the Interview substrate so the
  // state machine can continue capturing values. Implementation is duck-
  // typed so this function remains dependency-free when canon is absent.
  if (canon && typeof canon.tail === 'function' && typeof canon.size === 'function') {
    try {
      const rows = canon.tail(canon.size());
      // Fold unresolved_object + resolution_event into a quick open-count.
      // We do not import unresolved.mjs here to keep the classifier pure —
      // the router can pass a precomputed openCount via a third arg in the
      // future if it needs to. For now, walk rows ourselves.
      const statusByKey = new Map();
      for (const r of rows) {
        if (!r || !r.payload) continue;
        if (r.type === 'unresolved_object' && r.payload.category === 'checkpoint') {
          statusByKey.set(r.payload.key, r.payload.status || 'open');
        } else if (r.type === 'resolution_event') {
          const key = r.payload.key;
          if (statusByKey.has(key)) {
            statusByKey.set(key, r.payload.status || 'confirmed');
          }
        }
      }
      for (const status of statusByKey.values()) {
        if (status === 'open' || status === 'hypothesized') return true;
      }
    } catch {
      // Canon read failed; fall through to false.
    }
  }

  return false;
}

/**
 * Classify a user prompt into BUILD / EXPLAIN / META / ABUSE / UNCLASSIFIED.
 * For BUILD intents, also returns a subtype (website / document / image /
 * slides / data / interactive) so the substrate router and system prompt
 * can branch on output format. Non-BUILD intents do not carry a subtype.
 *
 * @param {string} text - raw user input
 * @param {{ safety?: boolean }} options - pass safety=false to skip ABUSE
 *   detection when the caller has already run content-safety upstream.
 * @returns {{ intent: string, confidence: number, reason?: string,
 *   subtype?: string, subtypeConfidence?: number, subtypeReason?: string }}
 */
export function classifyPrompt(text, options = {}) {
  const runSafety = options.safety !== false;
  const trimmed = (text || '').trim();
  if (!trimmed) return { intent: 'UNCLASSIFIED', confidence: 0 };

  // 1. ABUSE - safety-first.
  if (runSafety) {
    const abuse = matchesAbuse(trimmed);
    if (abuse.hit) {
      return { intent: 'ABUSE', confidence: 1.0, reason: abuse.category };
    }
  }

  // 2. META - workspace management. Decisive patterns win immediately.
  const meta = matchesMeta(trimmed);
  if (meta.hit && meta.decisive) {
    return { intent: 'META', confidence: 0.9, reason: 'meta_decisive' };
  }

  // 3. BUILD - count markers.
  const buildCount = countBuildMarkers(trimmed);

  // 4. EXPLAIN - question scaffolds.
  const explain = matchesExplain(trimmed);

  // 5. Image-verb fast path: "generate an image of a cat" is BUILD/image
  // even if the classifier would otherwise register only a single BUILD
  // verb and no standard BUILD noun (IMAGE_GENERIC_RE words aren't in
  // BUILD_NOUN_RE). Without this, "generate a cat image" could fall
  // through to UNCLASSIFIED or flavor of build with no subtype. Two
  // shapes: verb + noun ("generate a cat image"), and image-shaped verb
  // alone ("draw a cat").
  const imageVerbHit = IMAGE_VERB_RE.test(trimmed) || IMAGE_SHAPED_VERB_RE.test(trimmed);

  // Decision table (ordered; first match wins). See web TS source for rationale.
  if (explain.decisive && buildCount <= 1 && !imageVerbHit) {
    return { intent: 'EXPLAIN', confidence: 0.85, reason: 'explain_phrase' };
  }

  if (buildCount >= 2 || imageVerbHit) {
    const sub = classifyBuildSubtype(trimmed);
    return {
      intent: 'BUILD',
      confidence: Math.min(1.0, Math.max(buildCount, imageVerbHit ? 2 : 0) / MAX_BUILD_MARKERS),
      reason: imageVerbHit && buildCount < 2 ? 'image_verb_phrase' : 'build_markers',
      subtype: sub.subtype,
      subtypeConfidence: sub.confidence,
      subtypeReason: sub.reason,
    };
  }

  if (buildCount === 1 && meta.hit) {
    return { intent: 'META', confidence: 0.6, reason: 'meta_over_single_build' };
  }

  if (buildCount === 1) {
    const sub = classifyBuildSubtype(trimmed);
    return {
      intent: 'BUILD',
      confidence: 1 / MAX_BUILD_MARKERS,
      reason: 'build_single_marker',
      subtype: sub.subtype,
      subtypeConfidence: sub.confidence,
      subtypeReason: sub.reason,
    };
  }

  if (explain.hit) {
    return {
      intent: 'EXPLAIN',
      confidence: explain.decisive ? 0.85 : 0.6,
      reason: explain.decisive ? 'explain_phrase' : 'explain_start',
    };
  }

  if (meta.hit) {
    return { intent: 'META', confidence: 0.55, reason: 'meta_ambiguous' };
  }

  return { intent: 'UNCLASSIFIED', confidence: 0 };
}

// ---------- Ask-on-vague heuristic ----------
// For BUILD/website: a prompt is "vague" if under 30 characters OR contains
// no concrete topic beyond the build verb + website noun. "make me a
// website" is vague; "bakery website" is specific. This mirrors the web
// playground's Step-0 clarify gate in system-prompt.ts.
//
// For BUILD/image: the existing agent loop uses isVagueImageRequest in
// agentic.mjs, which runs inside the generate_image tool guard. The
// substrate router uses this same heuristic to clarify BEFORE firing the
// image API directly.
//
// Filler words and build-intent words that don't count as concrete topic.
const VAGUE_FILLER_WORDS = new Set([
  'a', 'an', 'the', 'me', 'some', 'any', 'please', 'just', 'now', 'one',
  'another', 'generate', 'make', 'create', 'build', 'design', 'draft',
  'write', 'render', 'draw', 'paint', 'new', 'nice', 'cool', 'simple',
  'quick', 'my', 'your', 'his', 'her', 'this', 'that', 'of', 'for', 'and',
  'to', 'with', 'on', 'in', 'at', 'by', 'from', 'so', 'or', 'but',
  'website', 'websites', 'site', 'sites', 'homepage', 'landing', 'page',
  'pages', 'web',
]);

/**
 * Return true when a BUILD/website prompt is too vague to start generating.
 * Vague = <30 chars AND no concrete topic token (any non-filler word).
 */
export function isVagueWebsiteRequest(text) {
  const trimmed = (text || '').trim();
  if (!trimmed) return true;
  if (trimmed.length >= 30) return false;
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  for (const w of words) {
    const clean = w.replace(/[^a-z0-9]/g, '');
    if (!clean) continue;
    if (VAGUE_FILLER_WORDS.has(clean)) continue;
    // Found a concrete topic token (e.g. "bakery", "portfolio", "math").
    return false;
  }
  return true;
}

/**
 * Return true when a BUILD/image prompt is too vague to fire the image
 * API. Matches isVagueImageRequest in agentic.mjs so the substrate
 * router and the agent tool guard steer identically.
 */
const IMAGE_TYPE_WORDS = new Set([
  'image', 'picture', 'photo', 'photograph', 'illustration', 'drawing',
  'render', 'graphic', 'artwork', 'art', 'logo', 'icon', 'banner',
  'poster', 'wallpaper', 'portrait', 'headshot', 'hero',
]);

export function isVagueImageRequest(text) {
  const trimmed = (text || '').toLowerCase().trim();
  if (!trimmed) return true;
  const words = trimmed.split(/\s+/).filter(Boolean);
  let concreteTokens = 0;
  for (const w of words) {
    const clean = w.replace(/[^a-z0-9]/g, '');
    if (!clean) continue;
    if (VAGUE_FILLER_WORDS.has(clean)) continue;
    if (IMAGE_TYPE_WORDS.has(clean)) continue;
    concreteTokens++;
  }
  if (concreteTokens >= 1) return false;
  return words.length <= 4;
}

/**
 * Produce a clarifying question for a vague BUILD prompt. Subtype-aware:
 * website asks for topic/audience/purpose; image asks for subject/style;
 * data asks for topic/numbers. Returns null if the subtype doesn't need
 * ask-on-vague (document/slides/interactive fall through to the agent).
 */
export function clarifyingQuestionFor(subtype) {
  switch (subtype) {
    case 'website':
      return 'What should this website be about? Give me a topic, audience, or purpose (e.g. "a bakery in Brooklyn", "my photography portfolio", "a landing page for my SaaS tool").';
    case 'image':
      return 'What kind of image? Describe the subject (e.g. "a cat sitting on a windowsill at sunset", "a minimalist logo for a coffee shop", "a watercolor portrait of a fox").';
    case 'data':
      return 'What data are we visualizing? Give me a topic (e.g. "monthly SaaS revenue 2026", "election results by state") or paste the numbers.';
    default:
      return null;
  }
}
