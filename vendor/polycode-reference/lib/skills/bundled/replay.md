---
name: replay
description: Reconstruct the state of the world at a past turn — user msg, agent response, tool calls, VFS.
when_to_use: When the user wants to inspect what happened at a specific past turn, or compare two turns. The v2.0 canon-replay surface.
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

# Replay — time-travel snapshot

Polycode's canon is a SHA-256 chained log of every turn. `scripts/polycode-replay.mjs` walks that log and rebuilds the state of the world at any turn: the user message, the agent response, every tool call, and the virtual file system that existed at that moment.

## What to do

1. Parse `$ARGS`. The first token is either a turn-id prefix (>=4 chars) or an integer `n` (last-N rows).
2. Invoke the replay script against the active session canon. The canonical entry point is:

```!
node scripts/polycode-replay.mjs --help 2>/dev/null | head -20
```

3. Display the snapshot. When the user asked for a turn_id, pretty-print user message, agent response, tool calls in order, and the VFS files that existed at that point. When the user asked for `n`, tail the last n rows.
4. If the prefix is ambiguous (matches multiple turns), list all matches and stop.

## Don't

- Don't re-run the agent turn. Replay reads canon, it does not re-execute.
- Don't mutate canon.
- Don't hallucinate turn ids. If no match, say so.

## Arguments

`$ARGS` — turn_id prefix or numeric tail count.
