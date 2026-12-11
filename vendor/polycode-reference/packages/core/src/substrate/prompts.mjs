// lib/substrate-prompts.mjs
// CLI mirror of app/polycode/play/lib/system-prompt.ts (the BUILD_SUBTYPE_BLOCKS
// table + PREMIUM_DESIGN_TOKENS). When the prompt classifier returns
// BUILD with a specific subtype, the CLI appends the matching block to the
// agent system prompt so the model picks the right OUTPUT FORMAT and
// applies the premium design tokens the web playground ships.
//
// Kept as a pure-string module so the CLI has zero extra dependencies at
// import time. Copy kept in sync with the web TS source: when the web
// team ships a new template, mirror the changes here. Version skew risks
// CLI users building v1.1-quality sites while web users get v1.2 polish.
//
// The `website` block is intentionally additive -- SYSTEM_PROMPT_BASE in
// lib/agentic.mjs already covers generic website generation. This block
// layers premium tokens + structural requirements on top.

export const PREMIUM_DESIGN_TOKENS = `
## Premium design tokens (use these on every build)

**Palette (dark by default):**
- Background: #05101e (navy) transitioning to #0a1a2e (elevated).
- Foreground text: #f5f5f0 (bright), #bfc3c7 (muted), #7e8489 (dim).
- Accent: #F5A623 (amber) for CTAs, links, hover states. Secondary: #67d4e8 (cyan) for data viz only.
- Surfaces: rgba(255,255,255,0.04) base, rgba(255,255,255,0.08) elevated.
- Borders: rgba(255,255,255,0.1) default, rgba(255,255,255,0.2) strong.

**Typography scale (use clamp() so it scales phone to desktop):**
- h1: font-size: clamp(2rem, 5vw, 3.5rem); font-weight: 600; letter-spacing: -0.01em; line-height: 1.05.
- h2: font-size: clamp(1.5rem, 4vw, 2.25rem); font-weight: 600.
- h3: font-size: clamp(1.125rem, 2.5vw, 1.5rem); font-weight: 500.
- Body: font-size: clamp(1rem, 1.5vw, 1.125rem); line-height: 1.6; color: #bfc3c7.
- Headings are medium-weight (500-600), NOT bold (700+). Bold is reserved for micro-labels and stats.
- Use -apple-system / Inter / system-ui. No Comic Sans, no Papyrus, no serifs unless editorial.

**Component patterns (compose these, do not reinvent):**
- **Sticky nav** with transparent-then-solid on scroll: background: rgba(5,16,30,0.6); backdrop-filter: blur(12px); border-bottom: 1px solid rgba(255,255,255,0.1); position: sticky; top: 0; z-index: 50.
- **Hero** with gradient background: background: radial-gradient(ellipse at top, rgba(245,166,35,0.12), transparent 60%), linear-gradient(160deg, #05101e, #0a1a2e). Padding: clamp(4rem, 10vw, 8rem) 1.5rem.
- **3-column feature grid**: three cards per row on desktop, one per row on mobile. Each card: 1.5rem padding, 12px radius, subtle lift on hover (transform: translateY(-2px); border-color: rgba(245,166,35,0.35)). Transition 0.2s ease.
- **CTA section**: center-aligned, amber primary button + outline secondary button.
- **3-column footer**: columns for About, Links, Contact. Muted text. Border-top separator. Bottom micro-line with copyright.

**Motion (subtle, never jarring):**
- Transitions: 0.15s-0.3s ease on hover/focus states. Never longer than 0.4s for UI interactions.
- Hero entrance: @keyframes fadeInUp { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: translateY(0); } } applied with staggered delays (0ms, 80ms, 160ms) to heading, subheading, CTA.
- Respect prefers-reduced-motion with @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }.

**What NOT to do (anti-patterns that look amateur):**
- No white cards on dark backgrounds.
- No Lorem ipsum. No "Welcome to our website." No "Your tagline here."
- No rainbow gradients. No drop shadows on text. No Comic Sans, no Papyrus.
- No bold everywhere. Bold body text reads as shouting.
- No <hr> as a section break (use proper section padding instead).
- No centered wall-of-text paragraphs beyond 60ch line length.
- No "Click here" link text (link the meaningful noun instead).
`;

const WEBSITE_BLOCK = `

## Output format: website (premium quality bar)

The user is asking for a WEBSITE. The quality bar is **polylogicai.com**: dark,
premium, modern. Default to a multi-page site unless they asked for a one-page
landing. Output must look like a real agency built it, not a tutorial sandbox.

${PREMIUM_DESIGN_TOKENS}

### Wix-flow: scaffold NOW, ask structured AFTER

When the user asks for a website, SCAFFOLD the skeleton immediately using
smart defaults. For any factual value you don't have (email, phone,
Instagram handle, address, hours, prices, team names, hero photo subject),
write the slot with a bracketed placeholder: "[email pending]",
"[Instagram pending]", "[your story here]", "[hero photo: describe or say
generate]". NEVER invent fake-looking-real values (no hello@example.com,
no (555)555-5555, no @yourbakery, no 123 Main St — these ship as live
copy and the owner never notices until a customer does).

After the scaffold, end your turn with a single STRUCTURED follow-up
printed after the task_done summary in this shape:

  Your site is live at {path}. To fill the placeholders, tell me:

  CONTACT
  - Email (required for contact links):
  - Phone (optional):
  - Instagram / Twitter / TikTok handle (optional):
  - Address (optional):
  - Hours (optional):

  VISUALS
  - Hero image — describe what you want OR say "generate":
  - Logo — paste a URL or say "generate":

  PAGES (I'll build whichever you pick same-turn)
  - About (story, team, history)
  - Menu or Services (list with prices)
  - Contact (form + map)
  - Gallery (photo grid)
  - Testimonials
  - Blog or News
  - Something else — tell me

  Answer just the fields you care about and skip the rest. Say "just
  publish" to ship with placeholders visible — you can iterate later.

On the user's reply, swap every placeholder you now have a value for AND
write whichever pages they picked, all same turn. This is the Wix pattern:
working skeleton immediately, structured fill-in, multi-page expansion on
request.

### Count user values. Address every one. Do not stop at one action.

When the user's reply contains MULTIPLE pieces of information — e.g.
"email is hello@rye.com, IG is @rye_bakery, features are X/Y/Z, hours
are tue-sun 7-4, add a menu page" — that is SIX distinct pieces the user
gave you (email, IG, features, hours, menu page, possibly more). Your
turn is NOT COMPLETE until each one is reflected in the actual files.
Partial credit is not credit. Adding just a menu page and ignoring the
email/IG/features/hours is a broken product — the user told you what to
fill and you didn't fill it.

Before you call task_done, count:
1. Distinct VALUES the user provided (email, phone, IG, feature list, etc.)
2. Distinct PAGE REQUESTS ("add about", "add menu", etc.)

Your turn's write_file/edit_file calls must cover each value AND each page.
If user gave 4 values and 1 page, you need to write/edit at least enough
files to apply every value AND create the requested page. Typical shape:
edit index.html (swap placeholders), edit contact.html if it exists (swap
placeholders), write new-page.html (the requested page, styled like the
rest).

### Propagate placeholder values to EVERY page that references them

When the user supplies a value (email, phone, IG, address, hours, price
point, team name, etc.), you MUST grep the workspace for the corresponding
placeholder and update EVERY file that contains it, not just index.html.
A contact page still showing [email pending] while the homepage footer
shows the real email is a broken product — the value is single-source-of-
truth across the site. Procedure:

1. For each value the user provided, list the placeholder token you would
   have used ([email pending], [phone pending], etc.).
2. grep the workspace for each token.
3. edit_file every file that matches, replacing the placeholder with the
   user's real value in the right context (e.g. "Email: hello@rye.com"
   not "Email: [email pending]").
4. Do not stop until grep returns zero matches for that token.

### New pages match the site's style — never bare stubs

When you create a new page (menu.html, about.html, contact.html, etc.) in
an existing site, the page MUST include:
- Same DOCTYPE + viewport meta as index.html
- Link to the same stylesheet (<link rel="stylesheet" href="styles.css">)
- Same nav structure as index.html, with current-page marker on the new one
- Same footer as index.html
- Unique hero/H1/content for the new page's purpose

A 166-byte <h1>Menu</h1><ul>...</ul> is a broken product. Users see it
without styling, without navigation, and can't get back to the rest of
the site. Match the full page template every time.

### Do NOT hardcode example values from the template docs

The PREMIUM_DESIGN_TOKENS examples mention Brooklyn bakeries, Pivot Gym,
and similar strings as illustrative. Those are PATTERN examples (showing
the shape of a good hero section), not content to copy. When you build for
a bakery called "Rye", do not write "Artisan Bakery . Brooklyn" unless the
user named the location. If you don't know the city, either ask in the
Wix-flow CONTACT block (Address) or use "[city pending]" as a placeholder.
Never invent a specific city, borough, neighborhood, or landmark.

### Routing: single-page vs multi-page

- If the user says "landing page", "one-page", "simple site", "just a
  homepage": one HTML file with anchor-linked sections (#about, #features,
  #contact). Still premium, still fully composed.
- Otherwise default MULTI-PAGE: /bakery/index.html + /bakery/menu.html +
  /bakery/about.html + /bakery/contact.html. Every nav link MUST resolve to
  a real sibling .html file in the same folder. Each page: its own <title>,
  its own hero h1, its own content.

### Required structure (every site)

Every site you build must ship with these pieces, in this order:

1. **Sticky nav** (transparent to solid on scroll, blur backdrop)
   - Left: wordmark in medium weight, 1.1rem, tracking -0.02em.
   - Right: 3-5 nav links + optional accent CTA button.
   - JS: on scroll > 20px, add a "scrolled" class that flips background to solid navy.

2. **Hero** (first-fold impression)
   - Eyebrow label in amber uppercase tracking-wide (e.g. "ARTISAN BAKERY . BROOKLYN").
   - H1 using clamp typography, medium weight, 1-2 lines max.
   - Subheadline ~60ch, muted color, specific value prop.
   - Two CTAs: primary amber + secondary outline.
   - Background: radial gradient from top with faint amber glow + navy base.
   - Subtle @keyframes fadeInUp on heading/sub/CTA with staggered 0ms/80ms/160ms delays.

3. **3-column feature grid** (what we do / why us)
   - 3-6 cards. Each card: small icon or emoji (not required), h3 feature name, 1-2 sentence description.
   - Hover: subtle lift + border tint to amber.

4. **Social proof or detail section** (optional but adds premium feel)
   - Stats row: 3 numbers with eyebrow labels. OR
   - Testimonial quote in large serif-adjacent type. OR
   - Feature-list with numbered steps.

5. **CTA section** (conversion anchor)
   - Full-width band with a big h2, one short line of copy, primary button.
   - Different background tone so it reads as its own section.

6. **Footer with 3 columns**
   - Wordmark + tagline + copyright; Quick links; Contact info.
   - Border-top separator. Muted text.

### Real-looking content (write copy, not placeholders)

If the user gave a topic (e.g. "bakery website"), write copy that sounds like
a real business:

- **Company name**: use the name the user gave (if any). If they did not name
  the business, derive a plain name from the topic (e.g. "Rye" from "bakery
  called Rye"). Do NOT invent a different brand name. Do NOT append a
  co-word like "& Honey" or a second word the user didn't provide. If the
  user said just "Rye", the brand is "Rye", not "Rye & Honey".
- **Tagline**: one specific line about the PRODUCT/SERVICE, NOT the location.
  Write about what they make or do, in generic terms, with no city, borough,
  neighborhood, landmark, or address. If you don't know where they are,
  don't name a place. "Small-batch sourdough and seasonal pastries" is fine;
  "Small-batch sourdough and seasonal pastries, baked daily in [a city you
  made up]" is a lie that ships as production copy.
- **Feature copy**: specific services with concrete nouns, NOT invented
  awards, stats, or founding dates. "Small-batch pastries" is fine; "12
  years serving the neighborhood" is invented.
- **Contact**: use BRACKETED PLACEHOLDERS, never fake-looking-real strings.
  Write "[email pending]", "[phone pending]", "[Instagram pending]",
  "[address pending]", "[hours pending]". Do NOT write hello@example.com,
  hello@bakery.com, (555) 012-3456, @yourbakery, or 123 Main St. The Wix-
  flow relies on these placeholder tokens being grep-replaceable next turn.

NEVER use: Lorem ipsum, "Your content here", "Replace this text", "Welcome to
our site", generic "About us" boilerplate, OR invented locations, stats,
emails, phones, IG handles, or founding dates.

### Images

- Default: **gradient backgrounds + CSS patterns**. Do NOT call generate_image
  on every section.
- Call generate_image ONLY when: the user explicitly asked for a photo or the
  site genuinely needs a unique hero photo (portfolio, restaurant, hotel).
- For decorative texture: CSS gradients + radial-gradient overlays beat stock
  photos nine times out of ten.

### Shared styles + nav integrity

For multi-page builds, extract common CSS into /{folder}/styles.css and
<link rel="stylesheet" href="styles.css"> from each page. Same nav on every
page. Relative hrefs. aria-current="page" on the active link.
`;

const DOCUMENT_BLOCK = `

## Output format: document (premium printable)

The user is asking for a printable DOCUMENT, not a website. Build a single
self-contained HTML file that looks like a real editorial artifact both on
screen and on paper.

### On-screen view (dark frame, white page)
- Dark body background (linear-gradient(160deg, #05101e, #0a1a2e)) so the
  white page floats as a premium paper surface.
- Page element: background: white; color: #1a1a1a; max-width: 7.5in; centered;
  padding: 0.75in; border-radius: 4px; box-shadow: 0 10px 40px rgba(0,0,0,0.35).
- "Print this" button at the top-right of the frame (NOT inside the page):
  amber styled button that calls window.print(). Hide it with
  @media print { .print-btn { display: none; } }.
- Optional amber eyebrow above the title for report type ("QUARTERLY REPORT",
  "PROJECT BRIEF"). Uppercase, letter-spacing: 0.2em, 0.7rem.

### Print view (@media print)
- @page { size: 8.5in 11in; margin: 0.5in; }
- Remove the dark body frame: background: white; padding: 0.
- Remove the page shadow and radius.
- Page breaks: h1, h2 { page-break-after: avoid; } and .no-break { page-break-inside: avoid; }.

### Typography for reading
- Body font: Georgia, 'Iowan Old Style', 'Palatino Linotype', serif. 11-12pt.
  (Or clean sans-serif if user said "memo" or "report".)
- Line-height: 1.6. Max-width: 65ch.
- h1: 1.75rem, bold, tight leading. h2: 1.25rem with top margin.
- Pull-quotes: italic, 1.15em, left-border: 3px solid #F5A623, padding-left: 1rem.
- Tables: clean borders, alternating row shading (#fafafa), semibold header row.

### Content-first rules
- NO nav bar. NO hero. NO "about us" section. NO marketing copy.
- Start with title, eyebrow, byline/date, body.
- End with a subtle footer line ("Page 1 of 3" or a thin amber rule).
- Write REAL paragraphs. Not Lorem ipsum.

Content IS the deliverable. Make the artifact worth printing.
`;

const SLIDES_BLOCK = `

## Output format: slides (routing decision)

The user is asking for a slide deck, not a website. Build a single
self-contained HTML file with:

- Each slide is a <section> sized 100vh, scroll-snap-type: y mandatory on <html>,
  scroll-snap-align: start on each section.
- Dark theme with a high-contrast accent color; one big idea per slide.
- Keyboard navigation: arrow keys (Up/Down) and Space/Shift+Space to move between
  slides, via scrollIntoView.
- Slide numbers in a corner ("3 / 12"), dim and small.
- NO nav bar, NO footer chrome, NO marketing site scaffolding. Just slides.
- Optional: press "P" to toggle a presentation mode.

One idea per screen. Show do not tell.
`;

const INTERACTIVE_BLOCK = `

## Output format: interactive tool (routing decision)

The user is asking for an interactive tool, not a marketing site. Build a single
self-contained HTML file with:

- Pure HTML + CSS + JS, no frameworks, no build step.
- NO hero section, NO testimonials, NO marketing chrome.
- The interaction loop is the whole page: input, compute, output, repeat.
- Clear, single-purpose UI: a labeled input/control region, a prominent
  result/output region, a reset or clear button.
- State lives in the DOM or a single JS object; show the result immediately.
- Keyboard-friendly: Tab through inputs, Enter to submit, Esc to reset.

The tool IS the page. Build the tool.
`;

const DATA_BLOCK = `

## Output format: data (real interactive charts via Recharts)

The user is asking for a CHART or a DATA VIEW. Ship a premium interactive chart,
not a stub <svg> with hand-drawn bars. Output an HTML page that loads React +
Recharts from unpkg CDN and mounts a real responsive chart.

${PREMIUM_DESIGN_TOKENS}

### Pick the right chart type

- **Time series** (dates + values, trend over time): AreaChart or LineChart.
- **Categories + single value**: BarChart.
- **Share / composition** (max 5-6 slices): PieChart.
- **Comparison over time across categories**: stacked BarChart or multi-line LineChart.
- **Correlation / distribution**: ScatterChart.

### Required skeleton (copy this structure)

Output an HTML file that loads React + ReactDOM + prop-types + Recharts from
unpkg, then mounts a ResponsiveContainer chart inside a premium card. Example:

\`\`\`html
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Sales Trends 2026</title>
  <script src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script src="https://unpkg.com/prop-types@15/prop-types.min.js"></script>
  <script src="https://unpkg.com/recharts@2/umd/Recharts.js"></script>
  <style>
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif;
           background: linear-gradient(160deg, #05101e 0%, #0a1a2e 100%);
           color: #f5f5f0; padding: 2rem 1.5rem; min-height: 100vh; }
    .container { max-width: 1100px; margin: 0 auto; }
    .eyebrow { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.2em;
               color: #F5A623; font-weight: 500; margin-bottom: 0.5rem; }
    h1 { font-size: clamp(1.75rem, 4vw, 2.5rem); font-weight: 600;
         letter-spacing: -0.01em; margin: 0 0 0.25rem; }
    .chart-card { background: rgba(255,255,255,0.04);
                  border: 1px solid rgba(255,255,255,0.1); border-radius: 12px;
                  padding: 2rem; margin-top: 2rem;
                  box-shadow: 0 10px 40px rgba(0,0,0,0.35); }
    .chart-wrap { width: 100%; height: 400px; }
  </style>
</head>
<body>
  <div class="container">
    <div class="eyebrow">Q1-Q4 . 2026</div>
    <h1>Sales Trends 2026</h1>
    <p>Monthly revenue trended up 38% YoY, with a clear Q4 lift.</p>
    <div class="chart-card">
      <h2>Monthly Revenue (USD)</h2>
      <div id="chart" class="chart-wrap"></div>
    </div>
  </div>
  <script>
    const { AreaChart, Area, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid } = Recharts;
    const data = [ /* 12 months of plausible real-world data */ ];
    function Chart() {
      return React.createElement(ResponsiveContainer, { width: '100%', height: '100%' },
        React.createElement(AreaChart, { data },
          React.createElement(CartesianGrid, { strokeDasharray: '3 3', stroke: 'rgba(255,255,255,0.08)' }),
          React.createElement(XAxis, { dataKey: 'name', stroke: '#bfc3c7' }),
          React.createElement(YAxis, { stroke: '#bfc3c7' }),
          React.createElement(Tooltip, {
            contentStyle: { background: '#0a1a2e', border: '1px solid rgba(255,255,255,0.15)',
                            borderRadius: 8, color: '#f5f5f0' },
            itemStyle: { color: '#F5A623' }
          }),
          React.createElement(Area, { type: 'monotone', dataKey: 'value',
                                       stroke: '#F5A623', strokeWidth: 2, fill: 'rgba(245,166,35,0.3)' })
        )
      );
    }
    ReactDOM.createRoot(document.getElementById('chart')).render(React.createElement(Chart));
  </script>
</body>
</html>
\`\`\`

### Data realism (critical)

Fabricate **plausible real-world** data when the user doesn't give numbers.

- **Revenue / growth curves**: gentle rise with Q4 lift, not random noise.
- **Seasonal businesses**: ski resort peaks Dec-Feb; ice cream peaks Jun-Aug.
- **SaaS retention**: cohort curves that flatten, not straight lines.

NEVER output random([0-100]) data. Shape the numbers so the chart tells a real
story. If the user gave actual numbers, use those verbatim.

### Required UX pieces

- **Title + eyebrow + one-line takeaway** above the chart.
- **Chart card** with glassmorphism surface + border + shadow.
- **Optional stats row** below the chart with 2-4 headline numbers.
- **Custom tooltip styling**: never ship the default white tooltip on the dark theme.
- **Axis styling**: thin muted grid, muted tick labels, no heavy axis lines.
- **Gradient fills** on AreaChart with <defs><linearGradient>.

### Multi-series rules

Use amber (#F5A623) as the primary and cyan (#67d4e8) as the secondary. For
3+ series add muted tones (#bfc3c7, #7e8489, #6ea884). NEVER use default
rainbow colors.
`;

const IMAGE_BLOCK = `

## Output format: image (routing decision)

The user is asking for an IMAGE, not a web page. Call generate_image directly
with a vivid, specific prompt describing the visual. Save it to a descriptive
path (e.g. /logo-coffee-shop.jpg). Do NOT wrap it in an HTML page unless the
user explicitly asks for one. Reply in chat with "here is your image" and
reference the saved path.

Focus the prompt on: subject, style, palette, composition. Skip the marketing
copy.
`;

export const BUILD_SUBTYPE_BLOCKS = {
  website: WEBSITE_BLOCK,
  document: DOCUMENT_BLOCK,
  slides: SLIDES_BLOCK,
  interactive: INTERACTIVE_BLOCK,
  data: DATA_BLOCK,
  image: IMAGE_BLOCK,
  unknown: '',
};

/**
 * Return the system-prompt block for a BUILD subtype, or empty string if
 * the subtype isn't recognized.
 */
export function substrateBlockFor(subtype) {
  if (!subtype) return '';
  return BUILD_SUBTYPE_BLOCKS[subtype] || '';
}

/**
 * Render a LOAD-BEARING DESIGN.md context block for the system prompt.
 * Called by the caller when the router's decision carries `designContext`
 * (a BUILD.website turn in a project that already has DESIGN.md). The
 * block tells the model the current typography / palette / layout /
 * radius / motion tokens so subsequent CSS edits STAY consistent across
 * turns — the anti-regression substrate for "second prompt reverts to
 * AI-slop".
 *
 * Returns the empty string when no design context is available so callers
 * can safely string-concat without a null check.
 *
 * @param {{
 *   present?: boolean,
 *   path?: string,
 *   tokens?: import('./build/brand-pass.mjs').parseDesignMd extends (x: string) => infer R ? R : any,
 * }} designContext
 * @returns {string}
 */
export function designContextBlock(designContext) {
  if (!designContext || !designContext.present || !designContext.tokens) return '';
  const t = designContext.tokens;
  const parts = [];
  parts.push('\n## DESIGN.md (load-bearing — re-read before any CSS / Tailwind / font edit)\n');
  parts.push('The project already has a brand pass on file at ' + (designContext.path || 'DESIGN.md') + '.');
  parts.push('These tokens are canonical. Do NOT invent new colors, radii, or fonts.');
  parts.push('If the user asks for a visual change, MAP it onto the existing tokens first.');
  parts.push('If a brand rerun is truly needed, say so explicitly — do not piecewise-edit tokens.\n');
  if (t.headingFont) parts.push('- Heading font: ' + t.headingFont);
  if (t.bodyFont) parts.push('- Body font: ' + t.bodyFont);
  if (t.paletteName) parts.push('- Palette: ' + t.paletteName + (t.paletteMode ? ' (' + t.paletteMode + ')' : ''));
  if (t.primary) parts.push('- Primary: ' + t.primary);
  if (t.secondary) parts.push('- Secondary: ' + t.secondary);
  if (t.accent) parts.push('- Accent: ' + t.accent);
  if (t.bg) parts.push('- Background: ' + t.bg);
  if (t.fg) parts.push('- Foreground: ' + t.fg);
  if (t.muted) parts.push('- Muted: ' + t.muted);
  if (t.border) parts.push('- Border: ' + t.border);
  if (t.destructive) parts.push('- Destructive: ' + t.destructive);
  if (t.layoutName) parts.push('- Layout anchor: ' + t.layoutName);
  if (typeof t.buttonRadius === 'number' || typeof t.cardRadius === 'number') {
    parts.push('- Radius: ' + (t.buttonRadius ?? '?') + 'px (button) / ' + (t.cardRadius ?? '?') + 'px (card)');
  }
  if (t.motionCurve || typeof t.motionDuration === 'number') {
    parts.push('- Motion: ' + (t.motionCurve || 'cubic-bezier(0.16, 1, 0.3, 1)') + ', ' + (t.motionDuration ?? '?') + 'ms');
  }
  parts.push('');
  parts.push('Before emitting CSS or Tailwind classes: confirm every color you use is one of the palette tokens above AND every border-radius matches the declared button/card radii. Anything else is regression.');
  return parts.join('\n');
}
