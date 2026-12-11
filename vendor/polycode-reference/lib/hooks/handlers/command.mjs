// lib/hooks/handlers/command.mjs
// Shell-command hook handler. Spawns a child process, pipes the JSON payload
// on stdin, waits up to the timeout, and interprets the exit code.
//
// Exit code semantics:
//   0  → { decision: 'allow', contextInjection?: stdout }
//   2  → { decision: 'block', reason: stderr / stdout }
//   *  → { decision: 'allow', reason: 'non-blocking error' + code + stderr }
//
// If stdout is JSON with {decision, reason}, it wins over the exit code.
// Plain-text stdout on exit-0 becomes contextInjection (for briefings).
//
// Windows: POSIX-shell commands (starting with sh/bash/sourced .sh) are a
// platform edge the caller is responsible for. We spawn with shell:true so
// the command string runs on whatever shell the OS provides.

import { spawn } from 'node:child_process';

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * @param {object} spec            Hook spec: { command, timeoutMs?, env? }
 * @param {object} payload         Event payload serialized to JSON on stdin.
 * @returns {Promise<import('../events.mjs').HookDecision>}
 */
export async function runCommandHandler(spec, payload) {
  if (!spec || typeof spec.command !== 'string' || !spec.command.trim()) {
    return { decision: 'allow', reason: 'command handler: no command' };
  }
  const timeoutMs = Number.isFinite(spec.timeoutMs) ? spec.timeoutMs : DEFAULT_TIMEOUT_MS;
  const env = { ...process.env, ...(spec.env || {}) };

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, {
        shell: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
      });
    } catch (err) {
      resolve({ decision: 'allow', reason: `command spawn failed: ${err.message}` });
      return;
    }

    let stdoutBuf = '';
    let stderrBuf = '';
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      try { child.kill('SIGKILL'); } catch { /* noop */ }
    }, timeoutMs);

    child.stdout.on('data', (b) => { stdoutBuf += b.toString(); });
    child.stderr.on('data', (b) => { stderrBuf += b.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ decision: 'allow', reason: `command error: ${err.message}` });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) {
        resolve({ decision: 'allow', reason: `command timeout after ${timeoutMs}ms` });
        return;
      }

      // Try JSON first — structured responses win over exit code.
      const trimmed = stdoutBuf.trim();
      if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && parsed.decision) {
            return resolve({
              decision: parsed.decision,
              reason: parsed.reason,
              contextInjection: parsed.contextInjection,
            });
          }
        } catch { /* fall through to exit-code interpretation */ }
      }

      if (code === 0) {
        if (trimmed && !trimmed.startsWith('{')) {
          return resolve({ decision: 'allow', contextInjection: trimmed });
        }
        return resolve({ decision: 'allow' });
      }
      if (code === 2) {
        const reason = (stderrBuf || trimmed || 'blocked by command hook').slice(0, 400);
        return resolve({ decision: 'block', reason });
      }
      // Any other non-zero exit: non-blocking error.
      resolve({
        decision: 'allow',
        reason: `command exit ${code}: ${(stderrBuf || trimmed).slice(0, 200)}`,
      });
    });

    try {
      child.stdin.write(JSON.stringify(payload));
      child.stdin.end();
    } catch (err) {
      // stdin closed early — let the exit-code path handle it.
    }
  });
}
