// packages/core/src/substrate/build/site.mjs
// Locked default stack for BUILD.website new-project scaffolds.
//
// Runs ONCE per project — the first time a BUILD.website turn fires in an
// empty cwd. Emits a Next.js app-router + Tailwind + shadcn/ui + TypeScript
// scaffold, then calls the brand pass and writes DESIGN.md. From that turn
// onward, the project has a stack, DESIGN.md sits at the root, and every
// subsequent edit re-reads DESIGN.md before touching styles.
//
// What "locked" means here: the stack choice is NOT negotiated on every
// turn. The model does not re-pick between Next.js, Remix, Astro, plain
// HTML, etc., per-prompt. It ALWAYS gets Next.js app-router. This is the
// exact same pattern shadcn's CLI uses — you don't tell it what framework
// to target; it presumes Next.js + Tailwind + TS because that's the stack
// it can guarantee output quality on. We're doing the same thing for
// polycode.
//
// What "locked" does NOT mean: we never touch the stack. If the user asks
// "convert this to Astro" we honor it. But the FIRST build is deterministic:
// always Next.js app-router, always Tailwind, always TS, always shadcn/ui,
// always next/font. That guarantee is what lets the brand-pass + DESIGN.md
// persistence actually work — the tokens all map cleanly to a known
// Tailwind config + globals.css structure.
//
// Side-effect profile:
//   - Reads: fs.existsSync(cwd), a couple of readdirSync() calls to decide
//     "is this empty?"
//   - Writes: 10 scaffold files + DESIGN.md.
//   - Network: none. next.config/next/font/tailwind deps get INSTALLED
//     later by the user; this module only emits the files.
//
// Tests live in test/locked-stack.test.mjs (T33).

import {
  existsSync,
  readdirSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  statSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { pickBrand, renderDesignMd, parseDesignMd } from './brand-pass.mjs';

/**
 * Files the scaffold MUST write on every run. Test T33 asserts each of
 * these ten is present — the spec calls these "the 10 expected files"
 * and DESIGN.md is the eleventh guaranteed artifact.
 */
export const SCAFFOLD_FILES = [
  'package.json',
  'next.config.ts',
  'tailwind.config.ts',
  'postcss.config.cjs',
  'tsconfig.json',
  'components.json',
  '.env.local.example',
  'app/layout.tsx',
  'app/page.tsx',
  'app/globals.css',
];

/**
 * Files the scaffold additionally writes (nice-to-haves that ship out of
 * the box — OpenGraph stub, sitemap, robots). Kept separately so the
 * core contract (10 files + DESIGN.md) stays clear. Tests verify these
 * are also emitted but under a softer shape so future refactors can move
 * them without breaking the core promise.
 */
export const SCAFFOLD_EXTRA_FILES = [
  'app/opengraph-image.tsx',
  'app/sitemap.ts',
  'app/robots.ts',
];

/**
 * Decide whether a cwd qualifies as "empty enough" for a fresh scaffold.
 * We allow hidden files (.git, .DS_Store), README.md, LICENSE, and an empty
 * directory — anything else means the user has an existing project and we
 * must not clobber it. In particular: if package.json or next.config.* is
 * present, the scaffold is skipped and the substrate keeps the existing
 * stack.
 *
 * @param {string} cwd
 * @returns {boolean}
 */
export function isScaffoldableCwd(cwd) {
  if (!existsSync(cwd)) return false;
  let s;
  try {
    s = statSync(cwd);
  } catch {
    return false;
  }
  if (!s.isDirectory()) return false;

  let entries;
  try {
    entries = readdirSync(cwd);
  } catch {
    return false;
  }

  // Blockers: presence of any of these means "existing project, leave alone"
  const BLOCK = new Set([
    'package.json',
    'next.config.js',
    'next.config.ts',
    'next.config.mjs',
    'astro.config.mjs',
    'vite.config.ts',
    'vite.config.js',
    'remix.config.js',
    'svelte.config.js',
    'nuxt.config.ts',
    'angular.json',
    'index.html', // plain HTML site — keep stack
    'DESIGN.md',  // already scaffolded once
  ]);
  for (const e of entries) {
    if (BLOCK.has(e)) return false;
  }
  return true;
}

/**
 * Detect whether a non-empty cwd already has a DESIGN.md from a previous
 * brand pass. Used on subsequent turns so the substrate router can load
 * the tokens into the system prompt without re-scaffolding.
 *
 * @param {string} cwd
 * @returns {boolean}
 */
export function hasDesignMd(cwd) {
  try {
    return existsSync(join(cwd, 'DESIGN.md'));
  } catch {
    return false;
  }
}

/**
 * Read DESIGN.md and return the parsed token object. Returns null if the
 * file is missing or unreadable. The router uses this to inject the brand
 * into the system prompt on every subsequent BUILD.website turn.
 *
 * @param {string} cwd
 * @returns {ReturnType<typeof parseDesignMd> | null}
 */
export function readDesignTokens(cwd) {
  try {
    const path = join(cwd, 'DESIGN.md');
    if (!existsSync(path)) return null;
    const content = readFile(path);
    if (!content) return null;
    return parseDesignMd(content);
  } catch {
    return null;
  }
}

// Tiny wrapper around readFileSync so the parse path is isolated from the
// import graph; tests can stub the behavior by passing their own content.
function readFile(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Compute a sensible slug from the user's prompt. "Build me a pottery
 * portfolio" → "pottery-portfolio". Falls back to "site" if the prompt is
 * empty / non-alphabetic. Used for the package.json "name" field.
 *
 * @param {string} prompt
 * @returns {string}
 */
export function slugFromPrompt(prompt) {
  const raw = String(prompt || '').toLowerCase();
  // Strip common build verbs so the slug reads like a noun.
  const stripped = raw.replace(
    /\b(build|make|create|generate|design|write|code|ship|render|draft|help|i\s+want|i\s+need|me\s+a|me\s+an|me\s+some|can\s+you)\b/g,
    ' ',
  );
  const words = stripped
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 4);
  const slug = words.join('-');
  return slug || 'site';
}

/**
 * Render the 10 scaffold files + DESIGN.md given a brand-pass result.
 * Pure function — does NOT touch the filesystem. The writer function below
 * takes this record and persists it.
 *
 * @param {{
 *   prompt: string,
 *   brand: ReturnType<typeof pickBrand>,
 *   slug: string,
 * }} args
 * @returns {Record<string, string>} path → content
 */
export function renderScaffoldFiles({ prompt, brand, slug }) {
  const files = {};

  // ---------- package.json ----------
  // Pin Next 15 + React 19 — the app-router generation the scaffold assumes.
  // shadcn/ui + tailwind-merge + clsx so the agent can drop in shadcn
  // components on subsequent turns without a separate install turn. Supabase
  // ssr + js shipped out of the box; most polycode sites end up needing auth
  // or a DB within the first 3 turns.
  files['package.json'] = JSON.stringify(
    {
      name: slug,
      version: '0.1.0',
      private: true,
      scripts: {
        dev: 'next dev',
        build: 'next build',
        start: 'next start',
        lint: 'next lint',
      },
      dependencies: {
        next: '^15.0.0',
        react: '^19.0.0',
        'react-dom': '^19.0.0',
        '@supabase/supabase-js': '^2.45.0',
        '@supabase/ssr': '^0.5.0',
        clsx: '^2.1.1',
        'tailwind-merge': '^2.5.0',
        'class-variance-authority': '^0.7.0',
        'lucide-react': '^0.468.0',
      },
      devDependencies: {
        typescript: '^5.6.0',
        '@types/node': '^22.0.0',
        '@types/react': '^19.0.0',
        '@types/react-dom': '^19.0.0',
        tailwindcss: '^3.4.0',
        postcss: '^8.4.0',
        autoprefixer: '^10.4.0',
        'tailwindcss-animate': '^1.0.7',
      },
    },
    null,
    2,
  ) + '\n';

  // ---------- next.config.ts ----------
  files['next.config.ts'] =
    `import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Scaffold emits next/image stubs — enabling remote patterns by default
  // keeps future hero-image swaps working without needing a config edit.
  images: {
    remotePatterns: [
      { protocol: 'https', hostname: '**' },
    ],
  },
  experimental: {
    typedRoutes: true,
  },
};

export default nextConfig;
`;

  // ---------- tailwind.config.ts ----------
  // Tokens are pinned to CSS variables declared in globals.css so DESIGN.md
  // stays the single source of truth. If the user reruns the brand pass
  // only the CSS variables need to change; the Tailwind config is stable.
  files['tailwind.config.ts'] =
    `import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: 'class',
  content: [
    './app/**/*.{ts,tsx}',
    './components/**/*.{ts,tsx}',
    './lib/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      colors: {
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        border: 'hsl(var(--border))',
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
      },
      borderRadius: {
        sm: 'calc(var(--radius-button) - 2px)',
        md: 'var(--radius-button)',
        lg: 'var(--radius-card)',
        xl: 'calc(var(--radius-card) + 4px)',
      },
      fontFamily: {
        heading: 'var(--font-heading)',
        body: 'var(--font-body)',
        sans: 'var(--font-body)',
      },
      transitionTimingFunction: {
        brand: 'var(--motion-curve)',
      },
      transitionDuration: {
        brand: 'var(--motion-duration)',
      },
    },
  },
  plugins: [require('tailwindcss-animate')],
};

export default config;
`;

  // ---------- postcss.config.cjs ----------
  files['postcss.config.cjs'] =
    `module.exports = {
  plugins: {
    tailwindcss: {},
    autoprefixer: {},
  },
};
`;

  // ---------- tsconfig.json ----------
  files['tsconfig.json'] = JSON.stringify(
    {
      compilerOptions: {
        target: 'ES2022',
        lib: ['dom', 'dom.iterable', 'esnext'],
        allowJs: false,
        skipLibCheck: true,
        strict: true,
        forceConsistentCasingInFileNames: true,
        noEmit: true,
        esModuleInterop: true,
        module: 'esnext',
        moduleResolution: 'bundler',
        resolveJsonModule: true,
        isolatedModules: true,
        jsx: 'preserve',
        incremental: true,
        plugins: [{ name: 'next' }],
        paths: { '@/*': ['./*'] },
      },
      include: [
        'next-env.d.ts',
        '**/*.ts',
        '**/*.tsx',
        '.next/types/**/*.ts',
      ],
      exclude: ['node_modules'],
    },
    null,
    2,
  ) + '\n';

  // ---------- components.json (shadcn registry) ----------
  files['components.json'] = JSON.stringify(
    {
      $schema: 'https://ui.shadcn.com/schema.json',
      style: 'default',
      rsc: true,
      tsx: true,
      tailwind: {
        config: 'tailwind.config.ts',
        css: 'app/globals.css',
        baseColor: 'neutral',
        cssVariables: true,
      },
      aliases: {
        components: '@/components',
        utils: '@/lib/utils',
      },
    },
    null,
    2,
  ) + '\n';

  // ---------- .env.local.example ----------
  files['.env.local.example'] =
    `# Supabase (server + public). Rotate via the Supabase dashboard.
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_ANON_KEY=
SUPABASE_SERVICE_ROLE_KEY=

# Site metadata
NEXT_PUBLIC_SITE_URL=http://localhost:3000
`;

  // ---------- app/layout.tsx ----------
  // Uses next/font to load the brand pair so we never ship bare Google Fonts
  // <link> tags (third-party CLS hit). next/font inlines + subsets at build
  // time. The CSS variables on <body> feed tailwind.config.ts.
  const heading = brand.typePair.headingFont;
  const body = brand.typePair.bodyFont;
  files['app/layout.tsx'] =
    `import type { Metadata } from 'next';
import { ${fontImport(heading)}, ${fontImport(body)} } from 'next/font/google';
import './globals.css';

const heading = ${fontImport(heading)}({
  subsets: ['latin'],
  variable: '--font-heading',
  weight: ['500', '600', '700'],
  display: 'swap',
});

const body = ${fontImport(body)}({
  subsets: ['latin'],
  variable: '--font-body',
  weight: ['400', '500', '600'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: ${JSON.stringify(titleFromSlug(slug))},
  description: ${JSON.stringify(descriptionFromPrompt(prompt))},
  metadataBase: new URL(process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'),
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en" className={\`\${heading.variable} \${body.variable}\`}>
      <body className="min-h-screen bg-background text-foreground font-body antialiased">
        {children}
      </body>
    </html>
  );
}
`;

  // ---------- app/page.tsx ----------
  // Keep the home page minimal — the FIRST turn writes the scaffold and
  // DESIGN.md, the SECOND turn (with DESIGN.md loaded into the prompt) fills
  // out the hero with real copy using the chosen layout anchor. Shipping a
  // busy landing page on first turn invites the model to invent stats and
  // testimonials. A small, honest placeholder is the right L1 default.
  files['app/page.tsx'] =
    `export default function HomePage() {
  return (
    <main className="flex min-h-screen flex-col">
      <section className="flex flex-1 flex-col items-center justify-center px-6 py-24 text-center">
        <p className="mb-3 text-xs font-medium uppercase tracking-[0.18em] text-primary">
          Scaffold ready
        </p>
        <h1 className="max-w-3xl font-heading text-4xl font-semibold leading-tight tracking-tight sm:text-5xl md:text-6xl">
          ${escapeJsx(titleFromSlug(slug))}
        </h1>
        <p className="mt-4 max-w-xl text-base leading-relaxed text-muted-foreground sm:text-lg">
          ${escapeJsx(descriptionFromPrompt(prompt))}
        </p>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
          <button className="rounded-md bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground transition-brand duration-brand hover:opacity-90">
            Primary action
          </button>
          <button className="rounded-md border border-border bg-background px-5 py-2.5 text-sm font-medium text-foreground transition-brand duration-brand hover:bg-muted">
            Secondary action
          </button>
        </div>
      </section>
    </main>
  );
}
`;

  // ---------- app/globals.css ----------
  // Tokens -> CSS variables. The brand-pass HSL-encodes the palette primary/
  // secondary/etc. so Tailwind can combine them with opacity modifiers
  // (bg-primary/60). Radius + motion live here too.
  const darkClass = brand.palette.mode === 'dark' ? 'dark' : 'light';
  files['app/globals.css'] =
    `@tailwind base;
@tailwind components;
@tailwind utilities;

@layer base {
  :root {
    --background: ${toHsl(brand.palette.bg)};
    --foreground: ${toHsl(brand.palette.fg)};

    --primary: ${toHsl(brand.palette.primary)};
    --primary-foreground: ${toHsl(pickForeground(brand.palette.primary))};

    --secondary: ${toHsl(brand.palette.secondary)};
    --secondary-foreground: ${toHsl(brand.palette.fg)};

    --accent: ${toHsl(brand.palette.accent)};
    --accent-foreground: ${toHsl(brand.palette.fg)};

    --muted: ${toHsl(brand.palette.muted)};
    --muted-foreground: ${toHsl(brand.palette.muted)};

    --border: ${toHsl(neutralizeBorder(brand.palette.border, brand.palette.fg))};
    --destructive: ${toHsl(brand.palette.destructive)};
    --destructive-foreground: 0 0% 100%;

    --radius-button: ${brand.radius.button}px;
    --radius-card: ${brand.radius.card}px;

    --motion-curve: ${brand.motion.curve};
    --motion-duration: ${brand.motion.duration}ms;
  }

  .dark {
    --background: ${toHsl(brand.palette.mode === 'dark' ? brand.palette.bg : invertHex(brand.palette.bg))};
    --foreground: ${toHsl(brand.palette.mode === 'dark' ? brand.palette.fg : invertHex(brand.palette.fg))};
  }

  html {
    color-scheme: ${brand.palette.mode};
  }

  html.${darkClass} body {
    background: hsl(var(--background));
    color: hsl(var(--foreground));
  }

  body {
    font-feature-settings: 'rlig' 1, 'calt' 1;
  }

  h1, h2, h3, h4 {
    font-family: var(--font-heading);
    letter-spacing: -0.01em;
  }
}

@media (prefers-reduced-motion: reduce) {
  *, *::before, *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
}
`;

  // ---------- app/opengraph-image.tsx ----------
  // ImageResponse stub — the model fills in real OG imagery on a later turn.
  // We keep it here so social previews don't 404 before the user has time
  // to design a real one.
  files['app/opengraph-image.tsx'] =
    `import { ImageResponse } from 'next/og';

export const runtime = 'edge';
export const contentType = 'image/png';
export const size = { width: 1200, height: 630 };

export default async function OgImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: ${JSON.stringify(brand.palette.bg)},
          color: ${JSON.stringify(brand.palette.fg)},
          fontSize: 72,
          fontWeight: 600,
          letterSpacing: '-0.02em',
        }}
      >
        ${escapeJsx(titleFromSlug(slug))}
      </div>
    ),
    size,
  );
}
`;

  // ---------- app/sitemap.ts ----------
  files['app/sitemap.ts'] =
    `import type { MetadataRoute } from 'next';

export default function sitemap(): MetadataRoute.Sitemap {
  const base = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000';
  return [
    {
      url: base,
      lastModified: new Date(),
      changeFrequency: 'weekly',
      priority: 1,
    },
  ];
}
`;

  // ---------- app/robots.ts ----------
  files['app/robots.ts'] =
    `import type { MetadataRoute } from 'next';

export default function robots(): MetadataRoute.Robots {
  const base = process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000';
  return {
    rules: [{ userAgent: '*', allow: '/' }],
    sitemap: \`\${base}/sitemap.xml\`,
  };
}
`;

  // ---------- DESIGN.md ----------
  files['DESIGN.md'] = renderDesignMd(brand, { userPrompt: prompt, projectName: slug });

  return files;
}

/**
 * Persist a record of path → content into cwd. Creates any missing parent
 * directories. Returns the list of paths written (relative to cwd).
 *
 * @param {string} cwd
 * @param {Record<string, string>} files
 * @returns {string[]}
 */
export function writeScaffoldFiles(cwd, files) {
  const written = [];
  for (const [rel, content] of Object.entries(files)) {
    const abs = resolve(cwd, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
    written.push(rel);
  }
  return written;
}

/**
 * Top-level entry point for BUILD.website in an empty cwd. Skips silently
 * and returns `{ scaffolded: false, reason }` when the cwd is NOT
 * scaffoldable so the caller (substrate router) can fall through to the
 * existing-project path.
 *
 * @param {string} userPrompt
 * @param {string} cwd
 * @returns {{
 *   scaffolded: boolean,
 *   reason?: string,
 *   brand?: ReturnType<typeof pickBrand>,
 *   files?: string[],
 *   designMd?: string,
 * }}
 */
export function scaffoldNewSite(userPrompt, cwd) {
  if (!isScaffoldableCwd(cwd)) {
    return { scaffolded: false, reason: 'cwd-not-scaffoldable' };
  }
  const brand = pickBrand(userPrompt);
  const slug = slugFromPrompt(userPrompt);
  const files = renderScaffoldFiles({ prompt: userPrompt, brand, slug });
  const written = writeScaffoldFiles(cwd, files);
  return {
    scaffolded: true,
    brand,
    files: written,
    designMd: files['DESIGN.md'],
  };
}

// ---------- helpers ----------

/**
 * next/font/google accepts font names with hyphens replacing spaces, but the
 * import name drops them. "Space Grotesk" → import Space_Grotesk from
 * 'next/font/google'. We normalize consistently here so the scaffold always
 * compiles on the first `npm run dev`.
 */
function fontImport(name) {
  return String(name).replace(/\s+/g, '_').replace(/[^A-Za-z0-9_]/g, '');
}

function titleFromSlug(slug) {
  return String(slug || 'site')
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function descriptionFromPrompt(prompt) {
  const p = String(prompt || '').trim();
  if (!p) return 'Scaffold ready — replace this description with your pitch.';
  // One-sentence-cap the prompt, leaving bracketed placeholders intact so
  // the user or agent can fill them next turn.
  return p.length > 160 ? p.slice(0, 157) + '…' : p;
}

/**
 * Escape JSX-significant characters in a literal string that gets written
 * directly into a .tsx file. We're not running this through a real parser;
 * the scaffold only expects ASCII + standard punctuation so a hand-rolled
 * escape covers the known cases.
 */
function escapeJsx(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/{/g, '&#123;')
    .replace(/}/g, '&#125;');
}

/**
 * Convert a hex color (#rrggbb) to "H S% L%" — the HSL triple Tailwind v3
 * + shadcn consume via `hsl(var(--token))`. Non-hex inputs (rgba(…)) are
 * passed through to a best-effort "0 0% 50%" fallback so the scaffold still
 * compiles rather than breaking the build. Borders are the only expected
 * non-hex surface here.
 *
 * @param {string} hex
 * @returns {string}
 */
export function toHsl(hex) {
  const raw = String(hex || '').trim();
  if (!raw.startsWith('#') || raw.length !== 7) {
    return '0 0% 50%';
  }
  const r = parseInt(raw.slice(1, 3), 16) / 255;
  const g = parseInt(raw.slice(3, 5), 16) / 255;
  const b = parseInt(raw.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  const d = max - min;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  const sp = Math.round(s * 100);
  const lp = Math.round(l * 100);
  return `${h} ${sp}% ${lp}%`;
}

/**
 * Pick a legible foreground color against a given background. Used for
 * --primary-foreground so button text on the primary color has AA contrast
 * without the designer having to specify it.
 */
function pickForeground(hex) {
  const raw = String(hex || '').trim();
  if (!raw.startsWith('#') || raw.length !== 7) return '#ffffff';
  const r = parseInt(raw.slice(1, 3), 16) / 255;
  const g = parseInt(raw.slice(3, 5), 16) / 255;
  const b = parseInt(raw.slice(5, 7), 16) / 255;
  // Relative luminance (Rec 709). Threshold 0.55 so mid-tones still pair
  // with white text unless they're genuinely pale.
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.55 ? '#1a1a1a' : '#ffffff';
}

/**
 * Borders in the palette are rgba() — Tailwind via `hsl(var(--border))`
 * wants a hex-rooted HSL triple. Fall back to the fg color with low alpha
 * encoded as a neutral grey so borders still render.
 */
function neutralizeBorder(border, fg) {
  if (typeof border === 'string' && border.startsWith('#')) return border;
  // Fall back: use fg hex but desaturated. The actual alpha stays in
  // tailwind utility use (border/60 etc.) — we only need an HSL triple.
  return typeof fg === 'string' && fg.startsWith('#') ? fg : '#888888';
}

function invertHex(hex) {
  const raw = String(hex || '').trim();
  if (!raw.startsWith('#') || raw.length !== 7) return raw;
  const r = 255 - parseInt(raw.slice(1, 3), 16);
  const g = 255 - parseInt(raw.slice(3, 5), 16);
  const b = 255 - parseInt(raw.slice(5, 7), 16);
  return `#${r.toString(16).padStart(2, '0')}${g.toString(16).padStart(2, '0')}${b.toString(16).padStart(2, '0')}`;
}
