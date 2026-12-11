// lib/skills/invocation.mjs
// Invoke a skill by name. Loads the body lazily (the loader already has
// it but we re-stat to honor live edits), processes shell-injection
// blocks, applies simple variable substitution, and returns a packet
// the caller feeds to the model as part of the prompt.
//
// A skill is NOT a tool call. It's a reusable system-prompt fragment
// the user triggers with /<name>. It may carry frontmatter hints
// (allowed-tools, model, effort, context, agent) that the caller
// routes accordingly. This module is deliberately agnostic about
// routing — it only materializes the text.

import { readFileSync, statSync } from 'node:fs';
import { processShellInjection } from './shell-injection.mjs';

/**
 * Resolve a managed-settings flag that disables shell injection.
 * Reads in priority:
 *   1. explicit opts.managedSettings
 *   2. process.env.POLYCODE_DISABLE_SKILL_SHELL (truthy)
 * Absent/invalid settings default to "not disabled".
 */
function resolveShellDisabled(opts) {
  const explicit = opts?.managedSettings?.disableSkillShellExecution;
  if (typeof explicit === 'boolean') return explicit;
  const env = process.env.POLYCODE_DISABLE_SKILL_SHELL;
  if (env && /^(1|true|yes|on)$/i.test(env)) return true;
  return false;
}

/**
 * Tolerant variable substitution for skill bodies. Supports `$ARGS`
 * and `${ARGS}`. Unknown placeholders are left intact so the body
 * still reads cleanly.
 */
function substituteVariables(body, args) {
  const argsText = (args || '').toString();
  return body
    .replace(/\$\{ARGS\}/g, argsText)
    .replace(/\$ARGS\b/g, argsText);
}

/**
 * Render a loaded skill into a text packet. Re-reads the body from
 * disk if the modtime changed since load — that is what "live edits
 * take effect within the session" costs.
 *
 * @param {object} skill     record from loader.loadSkills()
 * @param {string} args      the text after the slash-command name
 * @param {object} ctx       runtime context
 *   - cwd, managedSettings, timeout, etc.
 * @returns {{
 *   name: string,
 *   body: string,
 *   frontmatter: object,
 *   executions: Array,
 *   shellDisabled: boolean,
 *   warnings: string[],
 * }}
 */
export function renderSkill(skill, args, ctx = {}) {
  if (!skill) {
    throw new Error('renderSkill: skill is null');
  }

  let body = skill.body || '';
  const warnings = [];

  // Re-read from disk if the file has changed since the loader cached
  // it. fs.watch coalesces but we still want eventual correctness.
  try {
    if (skill.path) {
      const st = statSync(skill.path);
      if (skill.mtimeMs && st.mtimeMs > skill.mtimeMs) {
        const raw = readFileSync(skill.path, 'utf8');
        // Peel off frontmatter exactly the way the loader did.
        const delimMatches = raw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
        body = delimMatches ? raw.slice(delimMatches[0].length) : raw;
        // Trim a single leading blank line.
        body = body.replace(/^\s*\n/, '');
      }
    }
  } catch {
    /* stat/read failure: use cached body */
  }

  body = substituteVariables(body, args);

  const shellDisabled = resolveShellDisabled(ctx);
  const result = processShellInjection(body, {
    disabled: shellDisabled,
    cwd: ctx.cwd || process.cwd(),
    env: ctx.env || process.env,
    timeout: ctx.timeout,
    stdoutCap: ctx.stdoutCap,
    stderrCap: ctx.stderrCap,
  });

  if (skill.agent && skill.agent !== 'default') {
    warnings.push(
      `subagent skill dispatch deferred to Phase 2E (skill '${skill.name}' requested agent='${skill.agent}')`
    );
  }

  return {
    name: skill.name,
    body: result.body,
    frontmatter: {
      description: skill.description,
      when_to_use: skill.when_to_use,
      allowed_tools: skill.allowed_tools,
      model: skill.model,
      effort: skill.effort,
      context: skill.context,
      agent: skill.agent,
      hooks: skill.hooks,
      paths: skill.paths,
      disable_model_invocation: skill.disable_model_invocation,
      user_invocable: skill.user_invocable,
    },
    executions: result.executions,
    shellDisabled,
    warnings,
    source: skill.source,
    path: skill.path,
  };
}

/**
 * Entry point the slash-dispatcher calls. Looks the skill up in the
 * registry and renders it, or returns { ok: false } if not found.
 *
 * Callers decide how to feed the result to the model; this function
 * does not talk to the model itself.
 */
export function invokeSkill(registry, name, args, ctx = {}) {
  if (!registry || !registry.byName) {
    return { ok: false, reason: 'no-registry' };
  }
  const skill = registry.byName.get(name);
  if (!skill) {
    return { ok: false, reason: 'not-found' };
  }
  if (skill.user_invocable === false) {
    return { ok: false, reason: 'not-user-invocable', skill };
  }
  const rendered = renderSkill(skill, args, ctx);
  return { ok: true, skill, rendered };
}
