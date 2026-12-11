---
name: audit
description: Run the self-lessons audit across the session canon and report recurring failure patterns.
when_to_use: Near the end of a session, before sign-off, to extract durable lessons from what actually happened.
allowed-tools: [read_file, bash]
model: default
effort: low
context: fork
agent: default
hooks: []
paths: []
disable-model-invocation: false
user-invocable: true
---

# Audit — self-lessons sweep

Scan the current session's canon for recurring failure patterns — a claim that was refuted twice, a tool call that errored three times, an edit that was reverted — and promote each pattern to a one-line lesson in `~/.polycode/notebook.md`. The notebook is loaded on every subsequent session, so the agent literally learns across sessions.

## What to do

1. Query the canon for `witnessed_commitment` rows with verdict REFUTED or ERRORED.
2. Cluster by root cause (tool name + error shape). A pattern promotes when it has >=2 hits.
3. For each promoted pattern, emit a single concise lesson (<= 180 chars) that explains the cause and the fix.
4. Default to dry-run: show what *would* land. If `$ARGS` contains `--write`, append lessons to `~/.polycode/notebook.md`.

## Arguments

`$ARGS` — pass `--write` to persist the lessons. Otherwise dry-run.

## Don't

- Don't write a lesson for a single-occurrence failure. One isn't a pattern.
- Don't rewrite notebook.md entries that already exist — append only.
- Don't add emoji, hype words, or em-dashes to lessons. Voice rules apply.
