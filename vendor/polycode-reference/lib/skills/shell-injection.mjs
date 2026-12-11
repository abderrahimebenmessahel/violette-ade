// lib/skills/shell-injection.mjs
// Dynamic shell injection for skills. Fenced blocks of the form:
//
//   ```!
//   echo hello
//   ```
//
// are extracted, executed synchronously in the user's shell, and their
// stdout replaces the block in the rendered body that goes to the model.
//
// Security.
// - Commands run in the user's shell with the current env. That's by
//   design — a skill author wrote this, the user installed it. Same
//   trust model as a shell alias.
// - If managed settings carry `disableSkillShellExecution: true`, the
//   block is replaced with `[shell command execution disabled by policy]`
//   and a log entry is returned.
// - Per-command cap: 10 second timeout, 10 KB stdout cap, stderr
//   truncated to 2 KB. If the command fails (non-zero exit) or times
//   out, the block is replaced with a short error marker that keeps
//   the failure visible to the model.

import { execSync } from 'node:child_process';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_STDOUT_CAP = 10 * 1024;
export const DEFAULT_STDERR_CAP = 2 * 1024;

// Matches a fenced block starting with ```!, capturing the command body.
// `[\s\S]` so we span newlines; non-greedy so multiple blocks don't
// collapse. The optional trailing newline before ``` is consumed too.
const SHELL_BLOCK = /```!\s*\r?\n([\s\S]*?)\r?\n?```/g;

/**
 * Scan a markdown body and return descriptors for every shell block,
 * with their character offsets. Does NOT execute anything. Useful for
 * tests + the disabled-by-policy path.
 *
 * @param {string} body
 * @returns {Array<{ start: number, end: number, command: string }>}
 */
export function extractShellBlocks(body) {
  const out = [];
  SHELL_BLOCK.lastIndex = 0;
  let m;
  while ((m = SHELL_BLOCK.exec(body)) != null) {
    out.push({
      start: m.index,
      end: m.index + m[0].length,
      command: m[1].trim(),
    });
  }
  return out;
}

function truncate(s, cap) {
  if (typeof s !== 'string') return '';
  if (s.length <= cap) return s;
  return s.slice(0, cap) + `\n... [truncated ${s.length - cap} bytes]`;
}

/**
 * Execute a single shell command with the standard caps and return a
 * structured result. Never throws. Separated out for testability.
 */
export function runShellCommand(command, opts = {}) {
  const timeout = opts.timeout ?? DEFAULT_TIMEOUT_MS;
  const stdoutCap = opts.stdoutCap ?? DEFAULT_STDOUT_CAP;
  const stderrCap = opts.stderrCap ?? DEFAULT_STDERR_CAP;
  try {
    const out = execSync(command, {
      timeout,
      maxBuffer: stdoutCap + stderrCap + 4096,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      cwd: opts.cwd || process.cwd(),
      env: opts.env || process.env,
    });
    return {
      ok: true,
      stdout: truncate(String(out || ''), stdoutCap),
      stderr: '',
      exit_code: 0,
    };
  } catch (err) {
    // execSync throws on non-zero exit, timeout, or spawn error.
    const stdout = truncate(err.stdout ? String(err.stdout) : '', stdoutCap);
    const stderr = truncate(err.stderr ? String(err.stderr) : err.message || '', stderrCap);
    return {
      ok: false,
      stdout,
      stderr,
      exit_code: typeof err.status === 'number' ? err.status : -1,
      timed_out: err.code === 'ETIMEDOUT' || /timeout/i.test(err.message || ''),
    };
  }
}

/**
 * Process a skill body: find every ```! block, execute or disable per
 * policy, substitute the block with its output. Returns the rendered
 * body plus a structured log of everything that happened.
 *
 * @param {string} body
 * @param {object} opts
 *   - disabled (bool)        — managed policy disables shell injection
 *   - cwd, env, timeout etc. — passthrough to runShellCommand
 * @returns {{ body: string, executions: Array, disabled: boolean }}
 */
export function processShellInjection(body, opts = {}) {
  const disabled = Boolean(opts.disabled);
  const blocks = extractShellBlocks(body);
  if (blocks.length === 0) {
    return { body, executions: [], disabled };
  }

  // Build the new body by walking blocks in order and stitching the
  // pieces between them.
  const parts = [];
  const executions = [];
  let cursor = 0;
  for (const b of blocks) {
    parts.push(body.slice(cursor, b.start));
    let replacement;
    if (disabled) {
      replacement = '[shell command execution disabled by policy]';
      executions.push({
        command: b.command,
        disabled: true,
        ok: false,
        stdout: '',
        stderr: '',
      });
    } else {
      const r = runShellCommand(b.command, opts);
      if (r.ok) {
        replacement = r.stdout;
      } else {
        // Keep the failure visible to the model.
        const reason = r.timed_out
          ? 'timed out'
          : `exit ${r.exit_code}`;
        replacement =
          `[shell command failed (${reason}): ${b.command}]\n` +
          (r.stderr ? `stderr: ${r.stderr}\n` : '');
      }
      executions.push({
        command: b.command,
        disabled: false,
        ok: r.ok,
        stdout: r.stdout,
        stderr: r.stderr,
        exit_code: r.exit_code,
        timed_out: r.timed_out || false,
      });
    }
    parts.push(replacement);
    cursor = b.end;
  }
  parts.push(body.slice(cursor));

  return {
    body: parts.join(''),
    executions,
    disabled,
  };
}
