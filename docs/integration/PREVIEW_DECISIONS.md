# Browser Preview Product Decisions

- **Status:** Binding product decisions for the Violette ADE browser-preview milestone (v0.4.0).
- **Date:** 2026-12-20
- **Authority:** Manager decisions recorded for the v0.4.0 preview implementation milestone.
- **Baseline:** tag `walking-skeleton-v0.3.0` (`main` `caa62dc`) plus the MCP adapter v0.2.0 task scoping (`e46c35d`) and the browser-preview design (`fc7f335`).
- **Companion design:** [ADR-0005](../adr/ADR-0005-browser-preview-and-element-context.md),
  [PREVIEW_INTERFACE](PREVIEW_INTERFACE.md).
- **Frozen boundary:** runtime wire contract `2.0.0`, RPC `2.0`, Canon format `2.0.0`.
  These decisions are host/UI product policy; they do not change the wire, durable
  commands/events, schemas, or Canon format.

These decisions resolve the open product questions in
[ADR-0005 §Open product questions](../adr/ADR-0005-browser-preview-and-element-context.md#open-product-questions)
(also referenced by [PREVIEW_INTERFACE](PREVIEW_INTERFACE.md)). They are binding on
the Electron-main preview service, the Theia UI, the context serializer/parser, and
verification work. Where this record conflicts with the design documents, this record
controls.

## 1. Element excerpt transmission

**Decision:** A **bounded, redacted, user-initiated excerpt of the selected element**
travels inside the existing `command.task.start.message` as a clearly delimited,
JSON-escaped unwrapping block.

- The excerpt is transmitted only inside the existing `message` string (the existing
  `command.task.start` payload keeps exactly `{objective, message}`).
- It is stored in Canon as part of `user.message`, like any user-authored text.
- **Metadata-only remains an explicit user choice.**
- Raw page content is **never harvested automatically** and **never leaves the
  selected element**.
- This resolves ADR-0005 open question 1 in favor of the explicit excerpt option:
  it supersedes the metadata-only-only constraint in ADR-0005 §2/§5.2/§5.4 (and the
  matching "no raw page content" statements in PREVIEW_INTERFACE §7/§7.3) for v0.4.0.
  No schema or wire change is involved: the excerpt travels inside the existing
  `message` text block.

## 2. External HTTPS opt-in lifetime

**Decision:** External HTTPS opt-in is **session-only and never persisted**.

- The exact-origin, per-task opt-in lives only in the in-memory preview session.
- It is not written to `preview-state.json` or any other file and does not survive
  app restart; there is no remembered allowlist and no cross-task inheritance.

## 3. Viewport and rotation controls

**Decision:** **No custom viewport or rotation in v0.4.0; fixed device presets only.**

- The device presets are the only viewport choices: Desktop 1280×800, Tablet 768×1024,
  and Mobile 390×844.
- No arbitrary width/height controls and no first-class rotation toggle are part of
  v0.4.0.

## 4. Screenshots

**Decision:** **No screenshots in v0.4.0.**

- The picker never captures a screenshot, and no screenshot is attached, persisted,
  or uploaded.
- Offering a screenshot region remains a future proposal requiring its own decision
  and (if it must reach the model) a separate contract proposal.

## 5. Wire boundary

**Decision:** The wire contract stays **`2.0.0` / RPC `2.0` / Canon `2.0.0`; no schema
change.**

- No new durable command or event, payload field, schema field, runtime `VioletteError`
  code, runtime RPC, or Automation API protocol method is introduced.
- Preview errors remain shell/Electron-main-internal UI errors off the wire.
- Any later change to contract `2.0.0`, RPC `2.0`, Canon `2.0.0`, schemas, durable
  commands/events, or the Automation API wire requires a separate contract proposal
  under the contract freeze.

## Change control

These decisions resolve product questions only. Any later change to a decision requires
a new dated amendment to this record.
