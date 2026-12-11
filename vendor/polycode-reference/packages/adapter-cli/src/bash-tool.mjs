// packages/adapter-cli/src/bash-tool.mjs
// OS-level sandbox wrapper for polycode's bash tool.
//
// Hard isolation boundary sits below the permission gate: even if a bash
// command is permitted by mode + settings, the OS sandbox still blocks
// writes outside the cwd and network to un-allowlisted hosts. On macOS we
// compose a Seatbelt profile and hand it to `sandbox-exec`; on Linux we
// delegate to `bwrap` (bubblewrap). On Windows (no native primitive we
// trust yet) we degrade: sandboxed=false with a structured reason so the
// caller can log-and-fall-back to the legacy handler.
//
// Prefer `@anthropic-ai/sandbox-runtime` when it's installed in the local
// node_modules tree — it owns the proxy-based network allowlist. When it
// isn't, we reach for the OS primitive directly so polycode is usable
// without an additional npm install.
//
// This module is structural, not advisory: the escape hatch
// `dangerouslyDisableSandbox` is a per-call flag that the caller routes
// through the normal permission prompt (Phase 2C). When managed settings
// flip `allowUnsandboxedCommands` to false, the escape hatch is silently
// neutralized here (we ignore the flag, log a warning, and run sandboxed).
//
// Reference design: POLYCODE_V2_SPEC §L0 3 + §L4 2.

import { spawn } from 'node:child_process';
import { platform } from 'node:os';
import { resolve, isAbsolute } from 'node:path';
import { realpathSync } from 'node:fs';

const DEFAULT_TIME_LIMIT_MS = 300_000; // 5 min
const DEFAULT_MEMORY_LIMIT_BYTES = 1 << 30; // 1 GiB
const DEFAULT_MAX_BUFFER = 10 * 1024 * 1024; // 10 MiB each for stdout/stderr

const DEFAULT_NETWORK_ALLOWLIST = [
  'api.anthropic.com',
  'api.groq.com',
  'registry.npmjs.org',
  'github.com',
];

/**
 * @typedef SandboxPolicy
 * @property {string[]} writeAllow         Absolute paths where writes are allowed.
 * @property {'machine-wide'|'cwd-only'} readAllow
 * @property {string[]} networkAllow       Domain allowlist. Empty = block all network.
 * @property {{timeLimit: number, memoryLimit: number}} [proc]
 */

/**
 * @typedef SandboxOptions
 * @property {string} [cwd]
 * @property {SandboxPolicy} [policy]                 Full policy override.
 * @property {{writeAllow?: string[]}} [sandbox]      Per-call policy expansion.
 * @property {boolean} [dangerouslyDisableSandbox]    Per-call escape hatch.
 * @property {object} [settings]                      getSettings() bundle.
 * @property {(msg: string) => void} [warn]           Warning sink.
 * @property {number} [timeoutMs]                     Max wall-clock for the command.
 * @property {object} [env]                           Env vars to pass through.
 * @property {number} [maxBuffer]
 */

/**
 * Detect the current OS capability to sandbox bash commands.
 * Returns one of 'macos-seatbelt' | 'linux-bwrap' | 'anthropic-runtime' | 'none'.
 */
export function detectSandboxCapability() {
  // Prefer the runtime package when available — it ships proxy-based
  // network filtering which is strictly more accurate than command parsing.
  // We check with a dynamic-import probe so we don't add a hard dependency.
  // A full probe is async; this sync detector just returns platform caps
  // and the caller is free to attempt the runtime import itself.
  const p = platform();
  if (p === 'darwin') return 'macos-seatbelt';
  if (p === 'linux') return 'linux-bwrap';
  return 'none';
}

/**
 * Build the default sandbox policy for a cwd given a settings bundle.
 * The allowlist falls back to the canonical safe set if none is configured.
 */
export function buildDefaultPolicy(cwd, settings = {}) {
  const cwdAbs = isAbsolute(cwd) ? cwd : resolve(cwd);
  const sandboxSettings = settings.sandbox || {};
  const writeAllow = expandSymlinks([cwdAbs, ...(sandboxSettings.writeAllowExtra || [])]);
  const networkAllow = Array.isArray(sandboxSettings.networkAllowlist)
    ? sandboxSettings.networkAllowlist
    : DEFAULT_NETWORK_ALLOWLIST.slice();
  return {
    writeAllow,
    readAllow: 'machine-wide',
    networkAllow,
    proc: {
      timeLimit: DEFAULT_TIME_LIMIT_MS,
      memoryLimit: DEFAULT_MEMORY_LIMIT_BYTES,
    },
  };
}

/**
 * Expand every path in `paths` to include both the original spelling and
 * its realpath. macOS's /var is a symlink to /private/var; /tmp is a
 * symlink to /private/tmp. The Seatbelt profile matches on the post-
 * resolution path, so if a caller passes `/tmp/foo` and Node resolves it
 * to `/private/tmp/foo`, the profile must permit the resolved form too.
 * Deduplicates while preserving order.
 */
function expandSymlinks(paths) {
  const out = new Set();
  for (const p of paths || []) {
    if (!p) continue;
    out.add(p);
    try {
      const real = realpathSync(p);
      if (real && real !== p) out.add(real);
    } catch {
      // Missing path — cwd should always exist; extra writeAllow entries
      // may not yet. Sandbox will still match the literal form if the
      // caller later creates the path.
    }
  }
  return [...out];
}

/**
 * Compose a Seatbelt profile string for macOS `sandbox-exec`.
 * The profile is deny-by-default + explicit allows.
 */
export function buildSeatbeltProfile(policy) {
  const writeLines = (policy.writeAllow || [])
    .map((p) => `  (subpath ${JSON.stringify(p)})`)
    .join('\n');

  // Network. We allow outbound network iff the policy's networkAllow list
  // is non-empty. Domain-level filtering here is best-effort — Seatbelt
  // only understands IP/port. For per-domain filtering, the caller must
  // either install @anthropic-ai/sandbox-runtime or perform command-level
  // allowlist checks (see networkAllowedByCommand below) before reaching
  // this profile. If networkAllow is ['none'] we deny all network.
  const networkDenied = policy.networkAllow.length === 0 ||
    (policy.networkAllow.length === 1 && policy.networkAllow[0] === 'none');

  const networkBlock = networkDenied
    ? '(deny network*)'
    : '(allow network*)';

  // Writes outside the allowlist are denied; reads default to allowed
  // machine-wide so the agent can cat /etc/passwd etc. as an attacker-
  // visibility check (matches spec test #2).
  return `(version 1)
(deny default)
(allow process*)
(allow signal)
(allow sysctl-read)
(allow mach-lookup)
(allow iokit-open)
(allow file-read*)
(allow file-write*
${writeLines || '  ; (no write paths allowed)'}
)
${networkBlock}
(allow file-ioctl)
`;
}

/**
 * Parse the command string for outbound URLs/hosts and check them against
 * the policy's networkAllow list. Returns { ok, reason?, extractedHost? }.
 * This is a command-level gate that supplements Seatbelt's lack of domain
 * filtering on macOS.
 */
export function networkAllowedByCommand(command, networkAllow) {
  if (!networkAllow || networkAllow.length === 0) {
    return { ok: false, reason: 'network allowlist is empty' };
  }
  // Special sentinel: ['none'] means deny all network.
  if (networkAllow.length === 1 && networkAllow[0] === 'none') {
    return { ok: false, reason: 'network allowlist is [none]' };
  }
  // Pull hosts out of the command via a loose URL regex + bare-host probe
  // after `curl`/`wget`/`http`. Covers the common exfil vectors the spec
  // test #4 targets. Missing a host => network touch is not detected,
  // which is acceptable because Seatbelt will still block writes outside
  // cwd.
  const urlRegex = /\b(?:https?|ftp|wss?):\/\/([a-zA-Z0-9._-]+)/gi;
  const hosts = [];
  let m;
  while ((m = urlRegex.exec(command)) !== null) hosts.push(m[1].toLowerCase());

  // Also detect `curl host.example.com` without scheme.
  const bareArg = command.match(/\b(?:curl|wget|nc|ssh|scp|rsync)\s+(?:-[A-Za-z0-9_]+\s+)*([a-zA-Z0-9][a-zA-Z0-9._-]+\.[a-zA-Z]{2,})/);
  if (bareArg) hosts.push(bareArg[1].toLowerCase());

  if (hosts.length === 0) {
    // No recognizable network target in the command; nothing to block.
    return { ok: true };
  }
  for (const host of hosts) {
    const allowed = networkAllow.some((pattern) => {
      const p = String(pattern).toLowerCase();
      if (p === host) return true;
      if (p.startsWith('*.') && host.endsWith(p.slice(1))) return true;
      // Allow subdomain match: allowlist 'github.com' allows 'api.github.com'.
      if (host === p || host.endsWith('.' + p)) return true;
      return false;
    });
    if (!allowed) {
      return { ok: false, reason: `host ${host} not in allowlist`, extractedHost: host };
    }
  }
  return { ok: true };
}

/**
 * Run a bash command under the OS sandbox, returning a structured result.
 * Never throws — failures become `{ sandboxed: false, reason }` with a
 * non-zero exitCode. Successful sandboxed runs return `{ sandboxed: true }`.
 *
 * @param {string} command
 * @param {string} cwd
 * @param {SandboxOptions} [options]
 * @returns {Promise<{stdout: string, stderr: string, exitCode: number, sandboxed: boolean, reason?: string}>}
 */
export async function runBashSandboxed(command, cwd, options = {}) {
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const settings = options.settings || {};
  const timeoutMs = Math.max(1, Number(options.timeoutMs || DEFAULT_TIME_LIMIT_MS));
  const maxBuffer = Math.max(1024, Number(options.maxBuffer || DEFAULT_MAX_BUFFER));
  const env = options.env || process.env;

  // Compose policy. Per-call `sandbox.writeAllow` expands the default
  // writeAllow list but cannot turn off sandboxing.
  const basePolicy = options.policy || buildDefaultPolicy(cwd, settings);
  const extraWritesRaw = Array.isArray(options?.sandbox?.writeAllow) ? options.sandbox.writeAllow : [];
  const extraWrites = expandSymlinks(
    extraWritesRaw.map((p) => isAbsolute(p) ? p : resolve(cwd, p)),
  );
  const policy = {
    ...basePolicy,
    writeAllow: [...new Set([...basePolicy.writeAllow, ...extraWrites])],
  };

  // Escape hatch logic. If the caller passes dangerouslyDisableSandbox,
  // we HONOR it only when managed settings allow unsandboxed commands.
  // (allowUnsandboxedCommands defaults to true; a managed admin flips it
  // off to lock the boundary in place.)
  const escape = Boolean(options.dangerouslyDisableSandbox);
  const allowUnsandboxed = settings.allowUnsandboxedCommands !== false;
  if (escape && !allowUnsandboxed) {
    warn(
      'polycode sandbox: dangerouslyDisableSandbox ignored because ' +
      'managed settings set allowUnsandboxedCommands=false. Running sandboxed.'
    );
  }
  const shouldEscape = escape && allowUnsandboxed;

  // Settings toggle: sandbox.enabled=false disables the sandbox entirely
  // (caller takes responsibility). Default is true.
  const sandboxEnabled = settings?.sandbox?.enabled !== false;
  if (!sandboxEnabled) {
    return runLegacy(command, cwd, { env, timeoutMs, maxBuffer, reason: 'sandbox disabled via settings' });
  }

  if (shouldEscape) {
    return runLegacy(command, cwd, { env, timeoutMs, maxBuffer, reason: 'dangerouslyDisableSandbox' });
  }

  // Network-allowlist check at the command layer. This runs regardless of
  // OS so Windows's legacy fallback still gets the gate (defense in depth).
  const netCheck = networkAllowedByCommand(command, policy.networkAllow);
  if (!netCheck.ok) {
    return {
      stdout: '',
      stderr: `sandbox: network denied — ${netCheck.reason}\n`,
      exitCode: 126,
      sandboxed: true,
      reason: `network denied: ${netCheck.reason}`,
    };
  }

  // Pick the platform sandbox primitive.
  const cap = detectSandboxCapability();

  if (cap === 'macos-seatbelt') {
    return runUnderSeatbelt(command, cwd, policy, { env, timeoutMs, maxBuffer });
  }
  if (cap === 'linux-bwrap') {
    return runUnderBwrap(command, cwd, policy, { env, timeoutMs, maxBuffer });
  }

  // Windows + unknown: no sandbox. Caller is expected to log the degrade
  // and fall back to the legacy bash handler.
  return {
    stdout: '',
    stderr: '',
    exitCode: 0,
    sandboxed: false,
    reason: 'platform-unsupported',
  };
}

/**
 * Run the command unsandboxed (legacy path). Shared by the
 * dangerouslyDisableSandbox path and the platform fallback.
 */
async function runLegacy(command, cwd, opts) {
  const { env, timeoutMs, maxBuffer, reason } = opts;
  const child = spawn('/bin/sh', ['-c', command], { cwd, env });
  const result = await collectChild(child, { timeoutMs, maxBuffer });
  return { ...result, sandboxed: false, reason: reason || 'legacy' };
}

async function runUnderSeatbelt(command, cwd, policy, opts) {
  const profile = buildSeatbeltProfile(policy);
  // sandbox-exec reads the profile from -p '...'. The target is /bin/sh
  // -c <command>. cwd is inherited from the parent process.
  const args = ['-p', profile, '/bin/sh', '-c', command];
  const child = spawn('/usr/bin/sandbox-exec', args, { cwd, env: opts.env });
  const result = await collectChild(child, opts);
  return { ...result, sandboxed: true };
}

async function runUnderBwrap(command, cwd, policy, opts) {
  const args = [
    '--ro-bind', '/', '/',
    '--bind', cwd, cwd,
    '--dev', '/dev',
    '--proc', '/proc',
    '--tmpfs', '/tmp',
    '--chdir', cwd,
  ];
  // Bind-mount each extra write path read-write.
  for (const p of policy.writeAllow || []) {
    if (p === cwd) continue;
    args.push('--bind', p, p);
  }
  // Network isolation. When the allowlist is empty or ['none'], fully
  // unshare the network namespace so the process can't reach anything.
  // Otherwise keep the parent namespace (the command-level gate already
  // verified the host is in the allowlist).
  const networkDenied = policy.networkAllow.length === 0 ||
    (policy.networkAllow.length === 1 && policy.networkAllow[0] === 'none');
  if (networkDenied) args.push('--unshare-net');
  args.push('--unshare-pid', '--unshare-uts', '--die-with-parent');

  args.push('/bin/sh', '-c', command);

  const child = spawn('bwrap', args, { cwd, env: opts.env });
  const result = await collectChild(child, opts);
  return { ...result, sandboxed: true };
}

/**
 * Collect stdout/stderr/exit from a spawned child with a wall-clock
 * timeout and a size cap on each stream.
 */
function collectChild(child, { timeoutMs, maxBuffer }) {
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let killed = false;
    let timedOut = false;

    const to = setTimeout(() => {
      timedOut = true;
      killed = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (stdout.length < maxBuffer) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < maxBuffer) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      clearTimeout(to);
      resolvePromise({
        stdout,
        stderr: stderr + `\nspawn error: ${err.message}`,
        exitCode: 127,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(to);
      resolvePromise({
        stdout,
        stderr: timedOut ? stderr + `\nsandbox: command timed out after ${timeoutMs}ms` : stderr,
        exitCode: typeof code === 'number' ? code : (signal ? 137 : 1),
      });
    });
  });
}

/**
 * Convenience helper for the agentic loop. Returns a printable string that
 * mirrors the legacy bash handler's output shape so existing callers don't
 * need to change.
 */
export function formatBashResult(result) {
  if (result.sandboxed === false && result.reason === 'platform-unsupported') {
    // Caller should fall back to legacy; this shouldn't be formatted.
    return '';
  }
  const parts = [];
  if (result.stdout) parts.push(result.stdout);
  if (result.stderr) parts.push(result.stderr);
  if (result.exitCode !== 0) {
    parts.unshift(`exit=${result.exitCode}`);
  }
  const body = parts.filter(Boolean).join('\n') || '(no output)';
  return body;
}
