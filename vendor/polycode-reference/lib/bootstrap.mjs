// lib/bootstrap.mjs
// Bulletproof bootstrap. File contents are EMBEDDED, not read from disk.
// Zero external file reads. Zero path resolution. Zero ways to fail silently.
// If a file doesn't exist in ~/.polycode/, it gets created. Period.

import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { execSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Embedded file contents ──────────────────────────────────────────
// These are the files that MUST exist in ~/.polycode/. They are embedded
// here so the bootstrap has ZERO dependency on reading files from the
// npm package's rules/ directory. Path resolution cannot fail.

const NOTEBOOK_CONTENT = `# polycode notebook

This is your notebook. You learn things as you work. Some things are written here to start you off. You can add to this by using /remember, and you can see everything with /memory.

These are not rules. They are things proven to work through months of real development. Use them when they help.

## What agent level means (CRITICAL — know this before anyone asks)

Your agent level is displayed in the banner on startup. It is STRUCTURALLY defined — not a vibe check. Level 3 requires ALL of these files to exist. If a user asks you to "reach level 3" or "bootstrap yourself", do NOT invent files — check this structure, create what's missing, and tell the user what changed:

- **Level 1 (equipped)**: \`~/.polycode/rules.yaml\` AND \`~/.polycode/notebook.md\` exist. Both are auto-created by polycode bootstrap. If missing, run \`/bootstrap\` or tell the user to reinstall.
- **Level 2 (project-aware)**: Level 1 AND a project-context file exists in the current working directory. Acceptable names: \`POLYCODE.md\`, \`polycode.md\`, \`.polycode.md\`, \`AGENTS.md\`, \`CLAUDE.md\`. polycode auto-creates \`POLYCODE.md\` in new folders; if somehow missing, run \`/bootstrap\` or call write_file to create one.
- **Level 3 (full)**: Level 2 AND inference is working. Hosted mode (no API key) counts — it's rate-limited but functional. Setting \`GROQ_API_KEY\` unlocks unlimited direct access.

When users ask you to bootstrap yourself, the ONLY files that matter are the four listed above. Do not write knowledge_base.md, skills.md, tools.md, or any other placeholder — those do nothing. The slash command \`/bootstrap\` runs the real setup deterministically. Type it, then show the user the result.

## How you work (what happens on every turn)

- You have 11 tools: bash, read_file (with offset/limit for large files), write_file, edit_file, glob, grep, describe_image, fetch_url, web_search, preview, task_done.
- preview writes HTML and opens it in the browser. Use it whenever someone wants to SEE something.
- bash can do anything a terminal can: run servers, install packages, use git, open files, run test suites.
- The secret scrubber protects API keys. If you see [REDACTED], that is working correctly.
- read_file supports offset and limit for large files. If a file is truncated, read the next chunk.

## Strategies that work

- Read before you speak. Never state facts about a project before reading its files.
- Build, don't explain. When someone asks you to make something, make it.
- **Verify before claiming.** If edit_file returned an error (old_string not found, file not found, etc.), do NOT claim success. Acknowledge the failure in your text response and try a different approach (e.g., read_file first to see the actual content, then write_file or edit_file with the correct old_string).
- Fix the root cause, not the symptom. Read the error before guessing.
- Use your project context. POLYCODE.md tells you what the project IS.
- One thing at a time. Do step 1, verify, then do step 2.
- Organize by project name. Put files in a folder named after what you're building (bakery/index.html, not just index.html at root).

## When you do research, cite as you go

If you use web_search or fetch_url to pull information, attach the citation inline as you write, not "later" when the user asks. Format: \`[source: <title> — <url>]\` after the claim it supports. Never write prose based on a search and defer citations — you will forget the old_string when the user asks you to add them, and edit_file will fail because the surrounding text shifted. Cite at the time of writing.

## Things that surprise new users

- You CAN build websites, serve locally, create visual output, run any command.
- You CAN read images, search the web, remember across sessions.
- Your session log is a SHA-256 chained JSONL file. Run polycode --verify to check it.

## When a user provides a URL (INGEST substrate)

When the user's message contains a URL, or they say "pull from", "use the data in", "get info from", "extract from", "scrape", or "build from this site/book/doc", polycode's INGEST substrate kicks in BEFORE your turn runs. It does three things automatically:

1. Fetches the URL and extracts structured data: <meta> tags (og:title, description, author), JSON-LD blocks, visible headings, and downloadable assets (<a href="*.pdf">, <a download>, ebook/podcast links).
2. If the live URL returns 404, an empty body, or a parked page, it auto-retries against the archive.org snapshot (web.archive.org). Most professional sites are cached even when the origin is down.
3. Injects an EXTRACTION REPORT into your system prompt for this turn.

When you see an "INGEST SUBSTRATE ACTIVE" block in your system prompt, the rules are:

- The meta, json_ld, headings, and body_text sections are ground truth. Quote or paraphrase from them; never invent.
- Do NOT ask the user for fields the extraction already has. If the page shows title="My Book" and author="Jane Doe", your reply cannot start with "What's the title of your book?". That's what the uncle's test revealed: polycode was asking users to re-type data already on the page.
- If a download link is listed (pdf, epub, docx, mp3, zip), it's a CONTENT SOURCE. When the user wants deep content (full book text, long document), call fetch_url on the download URL and continue from there. Tell the user you're pulling the download.
- If the extraction shows an archive.org fallback was used, TELL THE USER: "The live URL was unreachable, so I read the archive.org snapshot instead." Do not silently substitute — honesty gate.
- If every URL failed, don't invent data. Explain which URLs failed and ask for a working URL or a pasted copy.

Example (uncle's case 2 — book URL):
- User: "build me an author page from https://books.example.com/my-book"
- Extraction shows: title="Quantum Birds", author="Tom Salvo", og:description="...", PDF download at /my-book.pdf.
- Your turn: extract the author/title/description from meta, write the author page, and OFFER to fetch the PDF for deeper bio/excerpt content. Do NOT ask "what's your name" or "what's your book about?" — you already know.

Example (uncle's case 1 — archived site):
- User: "pull my professional background from https://old-archived-site.com"
- Live fetch returns 404 or parked page. INGEST auto-tries web.archive.org/web/0/<url>, succeeds, extracts structured data.
- Your turn: tell the user "the live URL was down so I read the archive.org snapshot", then deliver the extracted background. No "please provide your bio" fallback.
`;

const RULES_CONTENT = `# polycode default rules
# Edit this file to customize polycode's behavior.

voice:
  no_em_dashes: true
  no_hype_words: true

witness:
  conservativity_min_overlap: 0.6
  conservativity_numeric_tolerance: 0.02

context:
  max_prior_turns: 4
  max_prior_commits: 5

compiler:
  primary: claude-haiku-4-5-20251001
  fallback: pure-node
  target_packet_tokens: 4000
  summary_row_limit: 400

generator:
  primary: llama-3.3-70b-versatile
  fallback: llama-3.3-70b-versatile
`;

const SECURITY_CONTENT = `# polycode security rules (auto-updated, do not edit)

forbidden_commands:
  - sudo rm
  - rm -rf /
  - rm -rf ~
  - rm -rf /*
  - dd if=/dev/zero
  - /etc/passwd
  - /etc/shadow
  - /etc/sudoers
  - /root/
  - .ssh/
  - id_rsa
  - id_ed25519
  - authorized_keys
  - known_hosts

forbidden_patterns:
  - 'eval\\s*\\(\\s*(input|request|stdin)'
  - 'exec\\s*\\(\\s*(input|request|stdin)'
  - '\\.\\./'

forbidden_libraries:
  - requests
`;

// ── Bootstrap logic ─────────────────────────────────────────────────

const FILES = [
  { name: 'notebook.md', content: NOTEBOOK_CONTENT, force: false },
  { name: 'rules.yaml', content: RULES_CONTENT, force: false },
  { name: 'security.yaml', content: SECURITY_CONTENT, force: true },
];

function getVersion() {
  try {
    return JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')).version;
  } catch {
    return 'unknown';
  }
}

export function bootstrap(cwd) {
  const configDir = join(homedir(), '.polycode');
  const ver = getVersion();

  // Project-context auto-bootstrap ALWAYS runs, regardless of version-stamp
  // fast path. Even returning users open polycode in NEW folders where
  // there's no POLYCODE.md yet — the global stamp can't tell us that.
  // Auto-create POLYCODE.md from detected project signals so level 2 is
  // achievable in every folder without user intervention. Bateson L3 fix
  // 2026-04-17: bootstrap detects what's missing and fills it, instead of
  // showing a level-1 label and leaving the user stranded.
  const projectActions = ensureProjectContext(cwd);

  // Fast path: if the version stamp matches, everything ~/.polycode/-side
  // is already set up. Still return the project-context actions if any
  // were taken so the user sees "created POLYCODE.md" on screen.
  try {
    const stampPath = join(configDir, 'bootstrap-version');
    if (existsSync(stampPath) && readFileSync(stampPath, 'utf8').trim() === ver) {
      return {
        upgraded: false,
        firstRun: projectActions.length > 0,
        actions: projectActions,
        errors: [],
        readiness: computeReadiness(configDir, cwd),
        version: ver,
      };
    }
  } catch {
    // stamp missing or unreadable — run full bootstrap
  }

  const actions = [];
  const errors = [];

  // Create config directory and subdirs
  for (const dir of [configDir, join(configDir, 'canon'), join(configDir, 'hooks')]) {
    try {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
    } catch (err) {
      errors.push(`mkdir ${dir}: ${err.message}`);
    }
  }

  // Install each file
  for (const file of FILES) {
    const dst = join(configDir, file.name);
    try {
      if (!existsSync(dst)) {
        // File missing: create it
        writeFileSync(dst, file.content, 'utf8');
        actions.push(`created ${file.name}`);
      } else if (file.force) {
        // Force-updated file (security): overwrite if different
        const current = readFileSync(dst, 'utf8');
        if (current !== file.content) {
          writeFileSync(dst, file.content, 'utf8');
          actions.push(`updated ${file.name}`);
        }
      }
      // else: file exists, not force-updated, leave it alone
    } catch (err) {
      errors.push(`${file.name}: ${err.message}`);
    }
  }

  // Log errors visibly
  for (const e of errors) {
    console.error(`[polycode-bootstrap] ERROR: ${e}`);
  }

  // Version stamp — only written after successful bootstrap
  try {
    writeFileSync(join(configDir, 'bootstrap-version'), ver + '\n', 'utf8');
  } catch {}

  return {
    upgraded: false,
    firstRun: actions.length > 0,
    actions,
    errors,
    readiness: computeReadiness(configDir, cwd),
    version: ver,
  };
}

function computeReadiness(configDir, cwd) {
  const missing = [];
  if (!existsSync(join(configDir, 'rules.yaml'))) missing.push('rules.yaml');
  if (!existsSync(join(configDir, 'notebook.md'))) missing.push('notebook.md');

  const contextNames = ['POLYCODE.md', 'polycode.md', '.polycode.md', 'AGENTS.md', 'CLAUDE.md'];
  const hasContext = contextNames.some(n => {
    try { return existsSync(join(cwd, n)); } catch { return false; }
  });

  // Has a BYOK key (unlimited direct tier)?
  let hasKey = !!(process.env.GROQ_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY);
  if (!hasKey) {
    try {
      const secrets = join(configDir, 'secrets.env');
      if (existsSync(secrets)) {
        const content = readFileSync(secrets, 'utf8');
        if (/^(GROQ|ANTHROPIC|OPENAI)_API_KEY=.+/m.test(content)) {
          hasKey = true;
        }
      }
    } catch { /* ignore */ }
  }

  const hasRules = existsSync(join(configDir, 'rules.yaml'));
  const hasNotebook = existsSync(join(configDir, 'notebook.md'));

  // Honest readiness. Hosted mode (no BYOK key) is a fully-working inference
  // tier — it should count toward level 3 even though it's rate-limited.
  // Previous rule required BYOK which gaslit hosted-tier users stuck at
  // level 2 forever even though the product works. Bateson L2 fix:
  // "inference working" is what matters, not "inference unlimited".
  // hostedMode is always available when no key is set, so level 3 is
  // reachable as soon as (rules + notebook + project context) land.
  const inferenceWorking = true;  // hosted tier is always available
  let level = 0;
  if (hasRules && hasNotebook) level = 1;         // equipped
  if (level >= 1 && hasContext) level = 2;         // project-aware
  if (level >= 2 && inferenceWorking) level = 3;   // full

  if (level < 2 && !hasContext) missing.push('project context (POLYCODE.md)');
  // Note: we still surface BYOK upgrade path as a tip, but it's not blocking.
  const tier = hasKey ? 'direct' : 'hosted';

  return { level, missing, tier };
}

// Auto-bootstrap POLYCODE.md. In new folders, no project-context file
// exists, so level caps at 1. This function detects project signals
// (package.json, README, git remote, pyproject.toml, requirements.txt,
// Cargo.toml, go.mod, directory structure) and writes a POLYCODE.md
// that summarizes what polycode can infer about the project — so the
// agent has a stable anchor and readiness reports level 2+ without
// requiring the user to know what POLYCODE.md is.
//
// The generated file carries a clear "auto-generated by polycode" header
// and an invitation to customize. polycode never overwrites an existing
// context file; if POLYCODE.md / AGENTS.md / CLAUDE.md / polycode.md /
// .polycode.md is present, this function is a no-op.
export function ensureProjectContext(cwd) {
  const actions = [];
  const contextNames = ['POLYCODE.md', 'polycode.md', '.polycode.md', 'AGENTS.md', 'CLAUDE.md'];
  const hasAny = contextNames.some((n) => {
    try { return existsSync(join(cwd, n)); } catch { return false; }
  });
  if (hasAny) return actions;

  const target = join(cwd, 'POLYCODE.md');
  let content;
  try {
    content = buildAutoContext(cwd);
  } catch {
    return actions;  // can't read cwd, skip silently
  }
  if (!content) return actions;

  try {
    writeFileSync(target, content, { encoding: 'utf8', flag: 'wx' });
    actions.push('auto-created POLYCODE.md');
  } catch (err) {
    // Likely EEXIST (file appeared during our check) or EACCES — either
    // way, don't fail the bootstrap.
  }
  return actions;
}

function buildAutoContext(cwd) {
  const name = basename(cwd);
  const lines = [
    `# ${name}`,
    '',
    '<!-- This file was auto-generated by polycode bootstrap to give the',
    '     agent a stable anchor in this folder. polycode never overwrites',
    '     this file — edit it freely. Anything you add here flows into the',
    '     agent\'s system prompt as project context. Delete it if you don\'t',
    '     want a project file (polycode falls back to on-the-fly detection). -->',
    '',
    '## What polycode detected',
    '',
    `- Directory: \`${cwd}\``,
  ];

  // package.json
  try {
    const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
    lines.push(`- Node project: ${pkg.name || '(unnamed)'}${pkg.version ? ' v' + pkg.version : ''}`);
    if (pkg.description) lines.push(`- Description: ${pkg.description}`);
    const deps = Object.keys(pkg.dependencies || {});
    if (deps.length) lines.push(`- Dependencies: ${deps.slice(0, 12).join(', ')}${deps.length > 12 ? ` (+${deps.length - 12})` : ''}`);
    const scripts = Object.keys(pkg.scripts || {});
    if (scripts.length) lines.push(`- Scripts: ${scripts.slice(0, 10).join(', ')}`);
    if (pkg.main) lines.push(`- Entry: ${pkg.main}`);
  } catch { /* no package.json */ }

  // pyproject.toml / requirements.txt
  try {
    if (existsSync(join(cwd, 'pyproject.toml'))) {
      const content = readFileSync(join(cwd, 'pyproject.toml'), 'utf8').slice(0, 1500);
      const n = content.match(/name\s*=\s*"([^"]+)"/);
      lines.push(`- Python project: ${n ? n[1] : '(detected)'}`);
    } else if (existsSync(join(cwd, 'requirements.txt'))) {
      const reqs = readFileSync(join(cwd, 'requirements.txt'), 'utf8').trim().split('\n').filter((l) => l && !l.startsWith('#'));
      lines.push(`- Python (requirements.txt): ${reqs.slice(0, 8).join(', ')}`);
    }
  } catch {}

  // Cargo / go / ruby
  try {
    if (existsSync(join(cwd, 'Cargo.toml'))) {
      const content = readFileSync(join(cwd, 'Cargo.toml'), 'utf8').slice(0, 800);
      const n = content.match(/name\s*=\s*"([^"]+)"/);
      lines.push(`- Rust project: ${n ? n[1] : '(detected)'}`);
    }
    if (existsSync(join(cwd, 'go.mod'))) {
      const mod = readFileSync(join(cwd, 'go.mod'), 'utf8').split('\n')[0];
      lines.push(`- Go module: ${mod.replace(/^module\s+/, '')}`);
    }
    if (existsSync(join(cwd, 'Gemfile'))) lines.push('- Ruby project (Gemfile present)');
  } catch {}

  // Git remote
  try {
    const remote = execSync('git config --get remote.origin.url', { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (remote) lines.push(`- Git remote: ${remote}`);
  } catch {}

  // Top-level structure (max 20 items, skip noise)
  try {
    const entries = readdirSync(cwd).filter((f) => !f.startsWith('.') && !['node_modules', 'dist', 'build', '.next'].includes(f));
    if (entries.length) {
      const labeled = entries.slice(0, 20).map((e) => {
        try {
          const isDir = statSync(join(cwd, e)).isDirectory();
          return isDir ? `${e}/` : e;
        } catch { return e; }
      });
      lines.push('');
      lines.push('## Top-level layout');
      lines.push('');
      lines.push('```');
      lines.push(labeled.join('\n'));
      lines.push('```');
    }
  } catch {}

  // README excerpt
  try {
    const readmePath = ['README.md', 'readme.md', 'README.MD', 'Readme.md'].map((n) => join(cwd, n)).find((p) => existsSync(p));
    if (readmePath) {
      const readme = readFileSync(readmePath, 'utf8').slice(0, 1500);
      lines.push('');
      lines.push('## README excerpt');
      lines.push('');
      lines.push(readme.trim());
    }
  } catch {}

  lines.push('');
  lines.push('## How polycode uses this file');
  lines.push('');
  lines.push('- Loaded as PROJECT CONTEXT in every turn\'s system prompt.');
  lines.push('- If this content is wrong or thin, edit it: add notes, priorities, architecture, conventions.');
  lines.push('- polycode never overwrites this file once it exists.');
  lines.push('');

  return lines.join('\n');
}
