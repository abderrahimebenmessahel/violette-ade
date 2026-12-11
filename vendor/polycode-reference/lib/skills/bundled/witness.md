---
name: witness
description: Run every witness primitive on the current project and report verdicts.
when_to_use: After a turn that writes files or claims work is complete, to verify the claim holds before sign-off.
allowed-tools: [read_file, bash, glob]
model: default
effort: low
context: fork
agent: default
hooks: []
paths: []
disable-model-invocation: false
user-invocable: true
---

# Witness — verdict sweep

Run every registered witness primitive against the current project and report verdicts inline. The witness pipeline is the substrate that tells us a claim holds; this skill makes that pipeline a single action a user can trigger.

## What to do

1. Glob `lib/witness/*.mjs` in the polycode checkout to enumerate the primitives. If the user is not inside the polycode repo, run the witnesses registered for their cwd.
2. For each primitive, run it against the most recent `witnessed_commitment` rows in the session canon. Report pass/fail with a one-line explanation.
3. If the user passed arguments after `/witness`, treat them as a path filter — only run primitives whose name contains the filter. $ARGS carries the raw arguments.
4. Summarize at the end: total primitives, passing, failing, verdict. Fail = block sign-off.

## Don't

- Don't invent primitives. If none are discoverable, say so and exit.
- Don't modify any file. This skill is read-only.
- Don't auto-run witnesses that require network (e.g. anthropic_api witness) unless a key is set.

## Arguments

`$ARGS` — optional name filter, e.g. `/witness fidelity` runs only fidelity-related primitives.
