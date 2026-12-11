// lib/repl-ui.mjs
// REPL output renderer. Default mode is compact: show a single collapsed
// line per tool call, show the agent's text response prominently, hide the
// internal phase trace. Verbose mode (--verbose) shows every phase, every
// tool call argument, every tool result preview, every record event.
// Zero external dependencies; ANSI colors only.

import { classifyDotState, renderDot } from './integrity-dot.mjs';

export const C = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  amber: '\x1b[38;5;214m',
  gold: '\x1b[38;5;220m',
  lightAmber: '\x1b[38;5;221m',
  coolBlue: '\x1b[38;5;74m',
  coral: '\x1b[38;5;209m',
  darkMaroon: '\x1b[38;5;88m',
  navy: '\x1b[38;5;24m',
  gray: '\x1b[38;5;244m',
  green: '\x1b[32m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function verdictColor(v) {
  return {
    VERIFIED: C.amber,
    SURVIVED: C.lightAmber,
    PENDING: C.coolBlue,
    CHALLENGED: C.coral,
    REFUTED: C.darkMaroon,
  }[v] || C.gray;
}

export function verdictPill(v) {
  return `${verdictColor(v)}[${v}]${C.reset}`;
}

function phasePrefix(name) {
  const map = {
    intent: `${C.amber}. intent${C.reset}`,
    ground: `${C.lightAmber}. ground${C.reset}`,
    ground_complete: `${C.lightAmber}. ground${C.reset}`,
    scrub_blocked: `${C.red}. scrub${C.reset}`,
    dispatch: `${C.coolBlue}. dispatch${C.reset}`,
    act: `${C.navy}. act${C.reset}`,
    record: `${C.gold}. record${C.reset}`,
    fallback: `${C.gray}. fallback${C.reset}`,
    error: `${C.red}. error${C.reset}`,
    ingest: `${C.coolBlue}. ingest${C.reset}`,
  };
  return map[name] || `${C.gray}. ${name}${C.reset}`;
}

// Compact-mode tool call renderer. Produces a single line per tool call
// that names the tool and its most-useful argument, no JSON dump.
function compactToolCallLine(name, args) {
  const a = args || {};
  let arg = '';
  if (name === 'read_file' || name === 'write_file' || name === 'edit_file') {
    arg = a.path || '';
  } else if (name === 'bash') {
    arg = String(a.command || '').slice(0, 60);
  } else if (name === 'glob') {
    arg = a.pattern || '';
  } else if (name === 'grep') {
    arg = a.pattern || '';
    if (a.glob) arg += ` in ${a.glob}`;
  } else if (name === 'task_done') {
    return null; // task_done is implicit in the final response, not shown as an action
  }
  return `${C.dim}${C.gray}·${C.reset} ${C.bold}${name}${C.reset}${C.dim}${arg ? ` ${arg}` : ''}${C.reset}`;
}

// Compact-mode tool result renderer. A single short line per result.
function compactToolResultLine(name, result) {
  if (name === 'task_done') return null;
  const r = String(result || '');
  if (r.startsWith('error:')) {
    return `${C.dim}${C.red}  ${r.slice(0, 140)}${C.reset}`;
  }
  if (r.startsWith('ok:')) {
    return `${C.dim}${C.green}  ${r.slice(0, 140)}${C.reset}`;
  }
  // Default: one-line truncated preview
  const preview = r.slice(0, 140).replace(/\n/g, ' ');
  return `${C.dim}  ${preview}${C.reset}`;
}

// Braille spinner frames — 10 frames × 100ms = full rotation every second.
// Shown on `dispatch` events while the model is thinking, cleared the moment
// any visible output arrives. Turning a silent 2-15s wait into a visible
// "polycode is working" signal — Bateson L4 UX fix 2026-04-17.
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const SPINNER_INTERVAL_MS = 100;

function createSpinner(stdout) {
  let handle = null;
  let idx = 0;
  let currentLabel = '';
  let startedAt = 0;
  const isTTY = Boolean(stdout.isTTY);

  function paint() {
    const frame = SPINNER_FRAMES[idx % SPINNER_FRAMES.length];
    const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
    stdout.write(`\r${C.amber}${frame}${C.reset} ${C.dim}${currentLabel} ${elapsed}s${C.reset}\x1b[K`);
    idx++;
  }

  function start(label) {
    if (!isTTY) return;  // piped / non-interactive: no spinner
    currentLabel = label || 'thinking';
    if (handle) {
      // Update the label in place; keep the same interval running.
      return;
    }
    idx = 0;
    startedAt = Date.now();
    paint();
    handle = setInterval(paint, SPINNER_INTERVAL_MS);
  }

  function stop() {
    if (handle) {
      clearInterval(handle);
      handle = null;
    }
    if (isTTY) {
      stdout.write('\r\x1b[2K');  // clear the line entirely
    }
  }

  return { start, stop };
}

export function createRenderer(stdout, opts = {}) {
  const verbose = Boolean(opts.verbose);
  const spinner = createSpinner(stdout);

  // Per-turn verdict accumulator for the integrity dot. Populated on every
  // `record` phase event (one per witnessed commitment — scrub block, tool
  // call, task_done). Drained and cleared by renderTurnDot() which the REPL
  // calls at the end of each turn. Not a Bateson L1 artifact: the dot is a
  // COMPRESSION of witness primitive verdicts into one glyph the user can
  // read without learning witness vocabulary. See lib/integrity-dot.mjs.
  let turnVerdicts = [];

  // Wrap stdout writes so every visible line clears the spinner first. This
  // is the ONE invariant that guarantees the spinner never overlaps with
  // real output. Every render path goes through line().
  function line(s) {
    spinner.stop();
    stdout.write(s + '\n');
  }

  // Pump the spinner on phases that represent "polycode is doing something
  // the user should see progress on" — model calls, parallel tool prefetch,
  // model fallbacks, retry backoffs. Any subsequent visible output from
  // onEventVerbose / onEventCompact goes through line() which stops it.
  function maybeStartSpinner(ev) {
    if (ev.phase === 'dispatch') {
      spinner.start(`thinking (iteration ${ev.iteration})`);
    } else if (ev.phase === 'parallel_dispatch') {
      spinner.start(`running ${ev.count} tools in parallel`);
    } else if (ev.phase === 'fallback') {
      spinner.start(`retrying on ${ev.to}`);
    } else if (ev.phase === 'retry') {
      spinner.start(`retry ${ev.attempt} (${ev.backoff_ms}ms backoff)`);
    } else if (ev.phase === 'tool_recovery') {
      spinner.start(`recovering tool format`);
    } else if (ev.phase === 'ingest') {
      // INGEST substrate pre-fetch (v1.3.0). Show the URL in the spinner
      // so the user sees "reading https://example.com..." rather than
      // "thinking..." — extraction is a distinct activity from model
      // inference and deserves its own label.
      const shortUrl = String(ev.url || '').slice(0, 72);
      if (ev.stage === 'done') {
        if (ev.status === 'archived') {
          spinner.start(`read archive.org snapshot of ${shortUrl}`);
        } else if (ev.status === 'failed') {
          spinner.start(`failed to read ${shortUrl}`);
        } else {
          spinner.start(`read ${shortUrl}${ev.download_count > 0 ? ` (${ev.download_count} download(s) found)` : ''}`);
        }
      } else {
        spinner.start(`reading ${shortUrl}`);
      }
    }
  }

  // Verbose event handler: shows every phase, tool call, result, record.
  function onEventVerbose(ev) {
    if (ev.phase === 'intent') {
      line(`${phasePrefix('intent')} ${C.dim}active intent resolved${C.reset}`);
    } else if (ev.phase === 'ground_complete') {
      const compiler = ev.compilerProvider || 'pure-node';
      const rows = ev.selectedRows || 0;
      const fallback = ev.fallback ? ' (fallback)' : '';
      line(`${phasePrefix('ground')} ${C.dim}compile-packet: ~${ev.estimatedTokens} tokens . ${compiler}${fallback} . ${rows} rows selected${C.reset}`);
    } else if (ev.phase === 'scrub_blocked') {
      line(`${phasePrefix('scrub_blocked')} ${C.red}secret bleed blocked: ${(ev.findings || []).map((f) => f.pattern).join(', ')}${C.reset}`);
    } else if (ev.phase === 'dispatch') {
      line(`${phasePrefix('dispatch')} ${C.dim}iteration ${ev.iteration}${C.reset}`);
    } else if (ev.phase === 'fallback') {
      line(`${phasePrefix('fallback')} ${C.dim}${ev.to}: ${String(ev.reason || '').slice(0, 80)}${C.reset}`);
    } else if (ev.phase === 'act' && ev.kind === 'message') {
      const content = String(ev.content || '').trim();
      if (content) line(`${C.cyan}${content}${C.reset}`);
    } else if (ev.phase === 'act' && ev.kind === 'tool_call') {
      const preview = JSON.stringify(ev.args || {}).slice(0, 140);
      line(`${phasePrefix('act')} ${C.bold}${ev.name}${C.reset}(${C.dim}${preview}${C.reset})`);
    } else if (ev.phase === 'act' && ev.kind === 'tool_result') {
      const preview = String(ev.result || '').slice(0, 200).replace(/\n/g, ' ');
      line(`${phasePrefix('act')} ${C.dim}-> ${preview}${C.reset}`);
    } else if (ev.phase === 'record') {
      const c = ev.commitment;
      const pill = verdictPill(c.verdict);
      const hash = c.row?.row_hash?.slice(0, 8) || '????????';
      const delta = c.trustDelta >= 0 ? `+${c.trustDelta}` : `${c.trustDelta}`;
      line(`${phasePrefix('record')} ${pill} ${C.dim}block #${hash} . delta_N=${delta}${C.reset}`);
    } else if (ev.phase === 'error') {
      line(`${phasePrefix('error')} ${C.red}${ev.message}${C.reset}`);
    } else if (ev.phase === 'ingest' && ev.stage === 'done') {
      const flag = ev.status === 'archived' ? ' (archive.org fallback)' : ev.status === 'failed' ? ' (FAILED)' : '';
      const dl = ev.download_count > 0 ? ` . ${ev.download_count} download(s)` : '';
      line(`${phasePrefix('ingest')} ${C.dim}${ev.url}${flag}${dl}${C.reset}`);
    }
  }

  // Compact event handler: shows tool calls as single-line actions, shows
  // the agent's text response, hides all internal tracing.
  function onEventCompact(ev) {
    if (ev.phase === 'act' && ev.kind === 'message') {
      const content = String(ev.content || '').trim();
      if (content) line(`${C.cyan}${content}${C.reset}`);
    } else if (ev.phase === 'act' && ev.kind === 'tool_call') {
      const out = compactToolCallLine(ev.name, ev.args);
      if (out) line(out);
    } else if (ev.phase === 'act' && ev.kind === 'tool_result') {
      const out = compactToolResultLine(ev.name, ev.result);
      if (out) line(out);
    } else if (ev.phase === 'scrub_blocked') {
      // Suppressed: a follow-up `act/message` event renders the friendlier
      // guidance that tells the user to type /key instead. We hide the raw
      // scrub event to avoid a scary red line before the guidance.
    } else if (ev.phase === 'error') {
      line(`${C.red}error: ${ev.message}${C.reset}`);
    } else if (ev.phase === 'ingest' && ev.stage === 'done') {
      // Compact trace for INGEST extractions. One line per URL showing
      // what happened: read / archive / failed, plus download count.
      const shortUrl = String(ev.url || '').slice(0, 72);
      if (ev.status === 'archived') {
        line(`${C.dim}${C.gray}·${C.reset} ${C.bold}read${C.reset} ${C.dim}${shortUrl} (archive.org snapshot)${C.reset}`);
      } else if (ev.status === 'failed') {
        line(`${C.dim}${C.gray}·${C.reset} ${C.bold}read${C.reset} ${C.dim}${shortUrl} ${C.red}(failed)${C.reset}`);
      } else {
        const dl = ev.download_count > 0 ? ` ${C.dim}· ${ev.download_count} download link(s)${C.reset}` : '';
        line(`${C.dim}${C.gray}·${C.reset} ${C.bold}read${C.reset} ${C.dim}${shortUrl}${C.reset}${dl}`);
      }
    }
    // All other phases hidden in compact mode.
  }

  // Wrap the event dispatch so the spinner starts on every "doing
  // something" phase and stops on every visible output. This wrapper runs
  // BEFORE the per-mode handler so maybeStartSpinner fires even on phases
  // the handler hides (compact mode ignores dispatch/fallback/retry as
  // rendered lines, but the spinner still shows the user something is
  // happening).
  //
  // Side-effect: when a `record` event arrives, accumulate its verdict into
  // turnVerdicts so renderTurnDot() can render the integrity dot at the
  // end of the turn. Pure observation; no change to display behavior.
  function onEvent(ev) {
    if (ev && ev.phase === 'record' && ev.commitment) {
      const c = ev.commitment;
      turnVerdicts.push({
        primitive: (c.row && c.row.payload && c.row.payload.tool_name) || 'task',
        verdict: c.verdict,
      });
    }
    maybeStartSpinner(ev);
    if (verbose) onEventVerbose(ev);
    else onEventCompact(ev);
  }

  // Render the integrity dot on its own line, then clear the accumulator so
  // the next turn starts fresh. Caller (runRepl in bin/polycode.mjs) invokes
  // this after each turn's assistant response and before the next prompt.
  // Silent on turns with zero witness commitments (conversational-only).
  function renderTurnDot() {
    const state = classifyDotState(turnVerdicts);
    turnVerdicts = [];
    if (state === null) return;
    const glyph = renderDot(state);
    if (!glyph) return;
    line(glyph);
  }

  return {
    onEvent,
    verbose,
    C,
    verdictPill,
    stopSpinner: spinner.stop,
    renderTurnDot,
  };
}
