---
name: interview
description: Route the next turn into the Interview substrate — ask clarifying questions before acting.
when_to_use: When the user's ask is under-specified and a scaffolded interview will produce a better result than guessing.
allowed-tools: []
model: default
effort: low
context: fork
agent: default
hooks: []
paths: []
disable-model-invocation: false
user-invocable: true
---

# Interview — clarifying-questions substrate (forward declaration)

Flip the next turn into Interview mode. Instead of jumping to a build, polycode walks the user through a short, substrate-defined questionnaire that captures the minimum information needed to do the job right. The Interview substrate itself is delivered in Phase 4; this skill is the forward-declared trigger so users can already type `/interview` and be told what to expect.

## What to do (Phase 4 surface)

1. Read the active intent (if any) to seed the questions.
2. Ask at most 5 pointed, non-redundant questions. Each question must be decision-gating: if the answer changes, the output changes.
3. Collect answers, store them as `interview_record` canon rows, and rotate intent to reflect what was learned.
4. Return control to the main substrate with the enriched intent.

## Current behavior (Phase 3 stub)

Until the Interview substrate lands, this skill reminds the user that `/interview` is reserved and tells them to ask their question directly with as much detail as they can. No state change.

## Arguments

`$ARGS` — optional topic hint, e.g. `/interview bakery website`.
