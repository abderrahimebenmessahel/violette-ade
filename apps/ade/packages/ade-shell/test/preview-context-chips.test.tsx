import { test } from "node:test";
import assert from "node:assert/strict";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskEvents } from "../src/browser/task-widgets";
import {
  composeRunMessage,
  createContextAttachment,
  parseContextAttachments,
  serializeContextAttachment,
  sha256HexUtf8,
  utf8ByteLength,
  type ElementSelection,
} from "../src/common/preview-attachment";
import type { EventEnvelope } from "../src/common/contracts";
import { makeSelection } from "./preview-fixtures";
import { makeTaskEvent } from "./task-fixtures";

function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&");
}

function userMessageEvent(taskId: string, text: string, eventTaskId?: string | null): EventEnvelope {
  return makeTaskEvent(taskId, 0, {
    type: "user.message",
    ...(eventTaskId !== undefined ? { eventTaskId } : {}),
    payload: { text, textHash: sha256HexUtf8(text), bytes: utf8ByteLength(text) },
  });
}

function attachmentFor(selection: ElementSelection, options: { includeExcerpt?: boolean } = {}) {
  return createContextAttachment(selection, selection.taskId, {
    includeExcerpt: options.includeExcerpt,
  });
}

test("renders metadata chips for valid context blocks without double-rendering the raw block", () => {
  const selectionOne = makeSelection("task-a", {
    selectionId: "selection-1",
    selector: '[data-testid="save"]',
    url: "http://127.0.0.1:5173/settings",
    visibleText: "EXCERPT_ONLY_MARKER",
  });
  const selectionTwo = makeSelection("task-a", {
    selectionId: "selection-2",
    selector: "#order-summary",
    selectorStrategy: "id",
    tag: "div",
    role: null,
    url: "http://127.0.0.1:5173/checkout",
  });
  const attachmentOne = attachmentFor(selectionOne);
  const attachmentTwo = attachmentFor(selectionTwo);
  const instruction = "Update the checkout button using the selected elements";
  const composed = composeRunMessage({
    taskId: "task-a",
    userText: instruction,
    attachments: [attachmentOne, attachmentTwo],
  });
  const html = renderToStaticMarkup(
    <TaskEvents events={[userMessageEvent("task-a", composed.message)]} />,
  );
  const text = textOf(html);

  assert.match(html, /data-testid="preview-context-chips"/);
  assert.match(html, /data-count="2"/);
  assert.ok(html.includes(`data-testid="preview-context-chip-${attachmentOne.attachmentId}"`));
  assert.ok(html.includes(`data-testid="preview-context-chip-${attachmentTwo.attachmentId}"`));
  // No raw block text and no duplicate header line remains in the transcript.
  assert.equal(text.includes("<violette-preview-context"), false);
  assert.equal(text.includes("</violette-preview-context>"), false);
  assert.equal(text.includes('"notice"'), false);
  assert.equal((text.match(/<violette-preview-context/g) ?? []).length, 0);
  assert.match(text, /Update the checkout button using the selected elements/);

  // Selector, sanitized URL, sizes, full hashes, and the excerpt badge.
  assert.match(text, /\[data-testid="save"\]/);
  assert.match(text, /http:\/\/127\.0\.0\.1:5173\/settings/);
  assert.match(text, /#order-summary/);
  assert.ok(
    text.includes(
      `accessible name ${attachmentOne.sizes.accessibleNameBytes} B · visible text ${attachmentOne.sizes.visibleTextBytes} B · snippet ${attachmentOne.sizes.snippetBytes} B`,
    ),
  );
  assert.ok(text.includes(attachmentOne.hashes.accessibleNameSha256));
  assert.ok(text.includes(attachmentOne.hashes.visibleTextSha256));
  assert.ok(text.includes(attachmentOne.hashes.snippetSha256));
  assert.ok(text.includes(attachmentTwo.hashes.snippetSha256));
  assert.match(text, /excerpt attached/);
  // The optional excerpt itself is never rendered in the transcript chip.
  assert.equal(text.includes("EXCERPT_ONLY_MARKER"), false);
  // Rendered once per attachment (chip only), not once as chip + raw text.
  assert.equal((html.match(/data-attachment-id="/g) ?? []).length, 2);
  assert.equal(
    (html.match(new RegExp(`data-attachment-id="${attachmentOne.attachmentId}"`, "g")) ?? [])
      .length,
    1,
  );
  assert.equal(
    (html.match(new RegExp(`data-attachment-id="${attachmentTwo.attachmentId}"`, "g")) ?? [])
      .length,
    1,
  );
});

test("metadata-only attachments render a metadata-only chip without an excerpt badge", () => {
  const selection = makeSelection("task-a", {
    selectionId: "selection-meta",
    visibleText: "SECRET_ONLY_IN_SELECTION",
  });
  const attachment = attachmentFor(selection, { includeExcerpt: false });
  assert.equal(attachment.excerpt, undefined);
  const composed = composeRunMessage({
    taskId: "task-a",
    userText: "Use the selected element",
    attachments: [attachment],
  });
  const html = renderToStaticMarkup(
    <TaskEvents events={[userMessageEvent("task-a", composed.message)]} />,
  );
  const text = textOf(html);
  assert.ok(
    html.includes(`data-testid="preview-context-chip-${attachment.attachmentId}"`),
  );
  assert.match(html, /data-metadata-only="true"/);
  assert.match(html, /metadata only — excerpt not attached/);
  assert.equal(html.includes("preview-context-chip-excerpt"), false);
  assert.ok(text.includes(attachment.hashes.snippetSha256));
  assert.equal(text.includes("<violette-preview-context"), false);
  assert.equal(text.includes("SECRET_ONLY_IN_SELECTION"), false);
});

test("tampered blocks stay as plain user text and are never rendered as chips", () => {
  const selection = makeSelection("task-a", { selectionId: "selection-tamper" });
  const composed = composeRunMessage({
    taskId: "task-a",
    userText: "Inspect this",
    attachments: [attachmentFor(selection)],
  });
  const tampered = composed.message
    .split('"kind":"preview-element"')
    .join('"kind":"preview-element","screenshot":"never"');
  const html = renderToStaticMarkup(
    <TaskEvents events={[userMessageEvent("task-a", tampered)]} />,
  );
  const text = textOf(html);
  assert.equal(html.includes("preview-context-chip"), false);
  assert.equal(html.includes("preview-context-chips"), false);
  assert.match(html, /data-testid="mt-user-message-text"/);
  assert.ok(text.includes("<violette-preview-context"));
  assert.ok(text.includes('"screenshot":"never"'));
  assert.ok(text.includes("Inspect this"));
});

test("a block whose taskId differs from the event taskId stays plain text and is rejected", () => {
  const selection = makeSelection("task-b", { selectionId: "selection-foreign" });
  const composed = composeRunMessage({
    taskId: "task-b",
    userText: "Foreign task message",
    attachments: [attachmentFor(selection)],
  });
  const event = userMessageEvent("task-a", composed.message);
  assert.equal(event.taskId, "task-a");

  const html = renderToStaticMarkup(<TaskEvents events={[event]} />);
  const text = textOf(html);
  assert.equal(html.includes("preview-context-chip"), false);
  assert.ok(text.includes("<violette-preview-context"));
  assert.ok(text.includes('"taskId":"task-b"'));
  assert.ok(text.includes("Foreign task message"));

  // A user.message envelope with no taskId cannot validate provenance either.
  const unowned = userMessageEvent("task-a", composed.message, null);
  assert.equal(unowned.taskId, null);
  const unownedHtml = renderToStaticMarkup(<TaskEvents events={[unowned]} />);
  assert.equal(unownedHtml.includes("preview-context-chip"), false);
  assert.ok(textOf(unownedHtml).includes("<violette-preview-context"));

  // Parser-level task scoping reports a reason but never echoes raw content.
  const scoped = parseContextAttachments(composed.message, { expectedTaskId: "task-a" });
  assert.equal(scoped.attachments.length, 0);
  assert.equal(scoped.invalidBlocks[0]?.reason, "task_mismatch");
  assert.equal(JSON.stringify(scoped.invalidBlocks).includes("task-b"), false);
  const matching = parseContextAttachments(composed.message, { expectedTaskId: "task-b" });
  assert.equal(matching.attachments.length, 1);
  assert.equal(matching.userText, "Foreign task message");
});

test("valid and tampered blocks in one message render one chip and plain text for the tampered block", () => {
  const selection = makeSelection("task-a", { selectionId: "selection-valid" });
  const validAttachment = attachmentFor(selection);
  const validBlock = serializeContextAttachment(validAttachment);
  const tamperedBlock = validBlock.replace(
    '"redacted":false',
    '"redacted":false,"extra":"tampered"',
  );
  const message = `Check both\n\n${validBlock}\n\n${tamperedBlock}`;
  const html = renderToStaticMarkup(
    <TaskEvents events={[userMessageEvent("task-a", message)]} />,
  );
  const text = textOf(html);
  assert.equal((html.match(/data-attachment-id="/g) ?? []).length, 1);
  assert.ok(
    html.includes(`data-testid="preview-context-chip-${validAttachment.attachmentId}"`),
  );
  // Exactly one raw header remains (the tampered block), and it is plain text.
  const rawHeaders = text.split("<violette-preview-context").length - 1;
  assert.equal(rawHeaders, 1);
  assert.ok(text.includes('"extra":"tampered"'));
  assert.ok(text.includes("Check both"));
});
