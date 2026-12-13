/**
 * Write a compact markdown summary of the standard-toolchain gate to
 * $GITHUB_STEP_SUMMARY so a run result can be read without downloading the
 * evidence artifacts.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const evidenceDir = path.resolve(appRoot, '..', 'evidence');
const out = process.env.GITHUB_STEP_SUMMARY;
if (!out) {
    console.error('GITHUB_STEP_SUMMARY is not set; nothing to write.');
    process.exit(0);
}

const lines = ['## Windows standard-toolchain gate', ''];
lines.push(`- run: \`${process.env.GITHUB_RUN_ID ?? 'local'}\` attempt ${process.env.GITHUB_RUN_ATTEMPT ?? '-'}`);
lines.push(`- ref: \`${process.env.GITHUB_REF ?? '-'}\` @ \`${(process.env.GITHUB_SHA ?? '-').slice(0, 12)}\``);
lines.push(`- runner: \`${process.env.RUNNER_NAME ?? '-'}\` (\`${process.env.ImageOS ?? '-'}\` ${process.env.ImageVersion ?? ''})`);
const context = read('run-context.json');
if (context?.startedAt) {
    lines.push(`- evidence started: \`${context.startedAt}\` (committed baseline moved to evidence/committed-baseline)`);
}
lines.push('');

const preflight = read('ci-preflight.json');
if (preflight) {
    const msvc = (preflight.inventory?.msvcVersions ?? []).map(entry => entry.version);
    lines.push('### Toolchain inventory');
    lines.push('');
    lines.push('| item | value |');
    lines.push('|---|---|');
    lines.push(`| node | ${preflight.inventory?.node ?? '-'} |`);
    lines.push(`| npm | ${preflight.inventory?.npm ?? '-'} |`);
    lines.push(`| pinned MSVC | ${preflight.inventory?.pinned?.msvc ?? '-'} |`);
    lines.push(`| pinned Windows SDK | ${preflight.inventory?.pinned?.windowsSdk ?? '-'} |`);
    lines.push(`| installed MSVC | ${msvc.length ? msvc.join(', ') : '-'} |`);
    lines.push(`| installed SDKs | ${(preflight.inventory?.windowsSdkVersions ?? []).join(', ') || '-'} |`);
    lines.push(`| preflight | ${preflight.passed ? 'PASS' : 'FAIL'} |`);
    lines.push('');
}

const prereqs = read('prerequisites.json');
if (prereqs) {
    lines.push('### Prerequisites');
    lines.push('');
    lines.push(`- ok: **${prereqs.ok}**, reproducible: **${prereqs.reproducible}**`);
    lines.push(`- observed MSVC: \`${prereqs.observed?.msvcVersion ?? '-'}\`, SDK: \`${prereqs.observed?.windowsSdkVersion ?? '-'}\``);
    lines.push(`- prebuilt fallback: \`${prereqs.observed?.prebuiltFallback ?? 'none'}\``);
    lines.push('');
}

const native = read('native-prepare.json');
if (native) {
    const builds = (native.actions ?? []).filter(action => action.action === 'build');
    lines.push('### Native preparation');
    lines.push('');
    lines.push(`- ok: **${native.ok}**, mode: \`${native.mode}\`, reproducible: **${native.reproducible}**`);
    lines.push(`- cl: \`${native.toolchain?.cl ?? '-'}\``);
    lines.push(`- link: \`${native.toolchain?.link ?? '-'}\``);
    lines.push(`- compiled: ${builds.map(build => `${build.name} (${build.size} B)`).join(', ') || 'none'}`);
    lines.push('');
}

const unsigned = read('unsigned.json');
if (unsigned) {
    lines.push('### Package');
    lines.push('');
    lines.push(`- authenticode: \`${unsigned.authenticodeStatus ?? '-'}\`, unsigned: **${unsigned.unsigned}**`);
    lines.push(`- exe sha256: \`${unsigned.sha256 ?? '-'}\``);
    lines.push('');
}

const noShims = read('no-shims.json');
if (noShims) {
    lines.push('### Shim/native assertions');
    lines.push('');
    lines.push(`- passed: **${noShims.passed}**`);
    for (const [name, value] of Object.entries(noShims.checks ?? {})) {
        lines.push(`- ${name}: ${value}`);
    }
    lines.push('');
}

const guard = read('ci-standard-toolchain.json');
lines.push('### CI standard-toolchain guard');
lines.push('');
if (guard) {
    lines.push(`- passed: **${guard.passed}**`);
    if ((guard.failures ?? []).length > 0) {
        lines.push('');
        for (const failure of guard.failures) {
            lines.push(`- FAIL \`${failure.id}\`${failure.detail ? `: ${failure.detail}` : ''}`);
        }
    }
} else {
    lines.push('- not run (earlier step failed)');
}
lines.push('');

const lifecycle = read('packaged-lifecycle.json');
lines.push('### Packaged lifecycle');
lines.push('');
if (lifecycle) {
    for (const [scenario, result] of Object.entries(lifecycle.scenarios ?? {})) {
        lines.push(`- ${scenario}: **${result.passed}** (${result.error ?? 'ok'})`);
    }
} else {
    lines.push('- not run (earlier step failed)');
}
lines.push('');

fs.appendFileSync(out, `${lines.join('\n')}\n`);
console.log(lines.join('\n'));

function read(name) {
    const file = path.join(evidenceDir, name);
    if (!fs.existsSync(file)) {
        return undefined;
    }
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return undefined;
    }
}
