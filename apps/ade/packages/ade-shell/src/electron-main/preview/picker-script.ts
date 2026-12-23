/**
 * Element picker injection source for Electron main.
 *
 * The script is injected only on an explicit user request through
 * `webContents.executeJavaScriptInIsolatedWorld(1001, [{ code }])`. It runs in
 * an isolated world (no preload, no Node, no app bridge), renders a
 * closed-shadow overlay, captures the selecting click, and resolves with raw
 * bounded DOM fields. Main re-validates, redacts, truncates, and hashes every
 * field before it reaches the renderer.
 *
 * The page's own JavaScript context has no reference to the isolated-world
 * cancel hook, so page scripts cannot call any app API or drive the picker.
 */
import type { PreviewPickCancelReason } from "../../common/preview";

export const PICKER_WORLD_ID = 1001;
export const PICKER_CANCEL_GLOBAL = "__violettePickerCancel";

export function buildPickerCancelScript(reason: PreviewPickCancelReason): string {
  const safeReason = JSON.stringify(reason);
  return `(function(){if(typeof globalThis.${PICKER_CANCEL_GLOBAL}==="function"){try{globalThis.${PICKER_CANCEL_GLOBAL}(${safeReason});}catch(e){}}return true;})()`;
}

export function buildPickerScript(): string {
  return PICKER_SCRIPT;
}

const PICKER_SCRIPT = `(function () {
  if (globalThis.__violettePickerActive === true) {
    return Promise.resolve({ status: "cancelled", reason: "error" });
  }
  var doc = document;
  var root = doc.documentElement;
  if (!root) {
    return Promise.resolve({ status: "cancelled", reason: "error" });
  }
  var MAX_OUTER = 8192;
  var MAX_TEXT = 2048;
  var MAX_NAME = 512;
  var MAX_SELECTOR = 512;
  var MAX_PATH = 1024;
  var MAX_TAG = 64;
  var MAX_ROLE = 64;
  var encoder = new TextEncoder();
  function byteLen(s) { return encoder.encode(s).length; }
  function truncBytes(s, max) {
    if (byteLen(s) <= max) return { value: s, truncated: false };
    var used = 0;
    var out = "";
    for (var i = 0; i < s.length; ) {
      var code = s.charCodeAt(i);
      var step = 1;
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) step = 2;
      var ch = s.slice(i, i + step);
      var n = byteLen(ch);
      if (used + n > max) break;
      used += n;
      out += ch;
      i += step;
    }
    return { value: out, truncated: true };
  }
  function truncChars(s, max) {
    var points = Array.from(s);
    return points.length > max ? points.slice(0, max).join("") : s;
  }
  function stripControl(s) {
    return String(s == null ? "" : s).replace(/[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F-\\u009F\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]/g, "");
  }
  function collapse(s) {
    return stripControl(s).replace(/\\s+/g, " ").trim();
  }

  var host = doc.createElement("div");
  host.setAttribute("data-violette-picker-host", "");
  host.style.cssText = "all:initial;position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;pointer-events:none;display:block;";
  var shadow = host.attachShadow({ mode: "closed" });
  var highlight = doc.createElement("div");
  highlight.style.cssText = "position:fixed;left:0;top:0;width:0;height:0;box-sizing:border-box;border:2px solid #3b82f6;background:rgba(59,130,246,0.16);border-radius:2px;pointer-events:none;z-index:2147483647;";
  var label = doc.createElement("div");
  label.style.cssText = "position:fixed;left:0;top:0;padding:2px 6px;font:12px/1.4 sans-serif;color:#fff;background:#111827;border-radius:3px;white-space:nowrap;pointer-events:none;z-index:2147483647;display:none;";
  shadow.appendChild(highlight);
  shadow.appendChild(label);
  root.appendChild(host);

  var settled = false;
  var resolvePromise = null;
  var lastTarget = null;

  function isVisible(el) {
    if (!el || el.nodeType !== 1) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    try {
      var view = el.ownerDocument && el.ownerDocument.defaultView;
      var style = view ? view.getComputedStyle(el) : null;
      if (style && (style.visibility === "hidden" || style.display === "none")) return false;
    } catch (e) {}
    return true;
  }

  function deepTargetFromEvent(evt) {
    var path = [];
    try {
      if (typeof evt.composedPath === "function") path = evt.composedPath();
    } catch (e) { path = []; }
    if (!path || path.length === 0) path = [evt.target];
    for (var i = 0; i < path.length; i++) {
      var node = path[i];
      if (node && node.nodeType === 1 && isVisible(node)) return node;
    }
    for (var j = 0; j < path.length; j++) {
      var fallback = path[j];
      if (fallback && fallback.nodeType === 1) return fallback;
    }
    return doc.body || root;
  }

  function shadowHostOf(target) {
    var node = target;
    var hostEl = target;
    var guard = 0;
    while (node && guard < 32) {
      guard += 1;
      var rootNode = null;
      try { rootNode = node.getRootNode ? node.getRootNode() : null; } catch (e) { rootNode = null; }
      if (rootNode && rootNode.host) {
        hostEl = rootNode.host;
        node = rootNode.host;
      } else {
        break;
      }
    }
    return hostEl;
  }

  function cssIdent(value) {
    if (typeof CSS !== "undefined" && CSS && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return String(value).replace(/([^A-Za-z0-9_-])/g, "\\\\$1");
  }
  function cssString(value) {
    return String(value).replace(/\\\\/g, "\\\\\\\\").replace(/"/g, '\\\\"').replace(/[\\u0000-\\u001F\\u007F]/g, "");
  }
  function queryAll(selector) {
    try { return doc.querySelectorAll(selector); } catch (e) { return null; }
  }
  function isUnique(selector, el) {
    var list = queryAll(selector);
    return !!list && list.length === 1 && list[0] === el;
  }
  function nthOfType(el) {
    var parent = el.parentElement;
    if (!parent) return 1;
    var count = 0;
    var kids = parent.children;
    for (var i = 0; i < kids.length; i++) {
      if (kids[i].localName === el.localName) count += 1;
      if (kids[i] === el) return count;
    }
    return 1;
  }
  function tagOf(el) {
    return String(el.localName || "unknown").toLowerCase();
  }
  function segment(el) {
    return tagOf(el) + ":nth-of-type(" + nthOfType(el) + ")";
  }
  function uniqueIdSelector(el) {
    var id = el.getAttribute && el.getAttribute("id");
    if (!id) return null;
    var sel = "#" + cssIdent(id);
    return isUnique(sel, el) ? sel : null;
  }
  function uniqueTestIdSelector(el) {
    var testid = el.getAttribute && el.getAttribute("data-testid");
    if (!testid) return null;
    var sel = '[data-testid="' + cssString(testid) + '"]';
    return isUnique(sel, el) ? sel : null;
  }
  function cssPathFor(el) {
    var segments = [];
    var current = el;
    var depth = 0;
    while (current && current.nodeType === 1 && current !== doc.documentElement) {
      if (depth >= 12) break;
      if (current === doc.body) {
        segments.unshift("body");
        break;
      }
      var anchor = uniqueTestIdSelector(current) || uniqueIdSelector(current);
      if (anchor && current !== el) {
        segments.unshift(anchor);
        break;
      }
      if (anchor && current === el) {
        segments.unshift(anchor);
        break;
      }
      segments.unshift(segment(current));
      current = current.parentElement;
      depth += 1;
    }
    var result = segments.join(" > ");
    if (!result) result = "body";
    if (!isUnique(result, el)) {
      var full = [];
      var walk = el;
      var guard = 0;
      while (walk && walk.nodeType === 1 && walk !== doc.documentElement && guard < 32) {
        guard += 1;
        full.unshift(walk === doc.body ? "body" : segment(walk));
        walk = walk.parentElement;
      }
      var fullPath = full.join(" > ");
      if (isUnique(fullPath, el) || fullPath.length <= MAX_SELECTOR) result = fullPath || result;
    }
    return truncChars(stripControl(result), MAX_SELECTOR);
  }
  function buildSelector(el) {
    var testid = uniqueTestIdSelector(el);
    if (testid) return { selector: truncChars(stripControl(testid), MAX_SELECTOR), selectorStrategy: "data-testid" };
    var idSel = uniqueIdSelector(el);
    if (idSel) return { selector: truncChars(stripControl(idSel), MAX_SELECTOR), selectorStrategy: "id" };
    var tag = tagOf(el);
    var controlTags = { input: true, select: true, textarea: true, button: true, form: true, fieldset: true, meter: true, output: true, progress: true };
    if (controlTags[tag]) {
      var name = el.getAttribute && el.getAttribute("name");
      if (name) {
        var nameSel = tag + '[name="' + cssString(name) + '"]';
        if (isUnique(nameSel, el)) {
          return { selector: truncChars(stripControl(nameSel), MAX_SELECTOR), selectorStrategy: "name" };
        }
      }
    }
    return { selector: cssPathFor(el), selectorStrategy: "css-path" };
  }
  function chainInRoot(el, stopAt) {
    var segments = [];
    var current = el;
    var guard = 0;
    while (current && current.nodeType === 1 && guard < 32) {
      guard += 1;
      if (current === stopAt) break;
      segments.unshift(segment(current));
      if (current.parentElement) {
        current = current.parentElement;
      } else {
        break;
      }
    }
    return segments;
  }
  function domPathFor(actualTarget, selectorTarget) {
    var outer = [];
    var walk = selectorTarget;
    var guard = 0;
    while (walk && walk.nodeType === 1 && walk !== doc.documentElement && guard < 32) {
      guard += 1;
      if (walk === doc.body) { outer.unshift("body"); break; }
      outer.unshift(segment(walk));
      walk = walk.parentElement;
    }
    var path = outer.join(" > ");
    if (selectorTarget !== actualTarget) {
      var inner = [];
      var node = actualTarget;
      var innerGuard = 0;
      while (node && node !== selectorTarget && node.nodeType === 1 && innerGuard < 32) {
        innerGuard += 1;
        inner.unshift(segment(node));
        var rootNode = null;
        try { rootNode = node.getRootNode ? node.getRootNode() : null; } catch (e) { rootNode = null; }
        if (rootNode && rootNode.host && rootNode.host === selectorTarget) break;
        if (node.parentElement) node = node.parentElement;
        else if (rootNode && rootNode.host) node = rootNode.host;
        else break;
      }
      path = path + " >>> " + inner.join(" > ");
    }
    return truncChars(stripControl(path), MAX_PATH);
  }
  function roleFor(el) {
    var explicit = el.getAttribute && el.getAttribute("role");
    if (explicit && collapse(explicit).length > 0) return truncChars(collapse(explicit), MAX_ROLE);
    var tag = tagOf(el);
    if (tag === "button") return "button";
    if (tag === "a" && (el.hasAttribute("href") || el.hasAttribute("xlink:href"))) return "link";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      var type = String(el.getAttribute("type") || "text").toLowerCase();
      if (type === "button" || type === "submit" || type === "reset" || type === "image") return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "text" || type === "search" || type === "email" || type === "url" || type === "tel" || type === "password" || type === "number") return "textbox";
      return null;
    }
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img") return "img";
    if (tag === "ul" || tag === "ol") return "list";
    if (tag === "li") return "listitem";
    if (tag === "nav") return "navigation";
    if (tag === "main") return "main";
    if (tag === "dialog") return "dialog";
    var editable = el.getAttribute && el.getAttribute("contenteditable");
    if (editable !== null && editable !== "false") return "textbox";
    return null;
  }
  function textOf(node) {
    if (!node) return "";
    var text = "";
    try {
      if (typeof node.innerText === "string") text = node.innerText;
      else text = node.textContent || "";
    } catch (e) { text = node.textContent || ""; }
    return collapse(text);
  }
  function accessibleNameFor(el, visibleText) {
    var name = "";
    var ariaLabel = el.getAttribute && el.getAttribute("aria-label");
    if (ariaLabel) name = ariaLabel;
    if (!name) {
      var labelledby = el.getAttribute && el.getAttribute("aria-labelledby");
      if (labelledby) {
        var ids = labelledby.split(/\\s+/);
        var parts = [];
        var rootNode = el.getRootNode ? el.getRootNode() : doc;
        for (var i = 0; i < ids.length; i++) {
          var ref = null;
          try {
            ref = rootNode.getElementById ? rootNode.getElementById(ids[i]) : doc.getElementById(ids[i]);
          } catch (e) { ref = null; }
          if (ref) parts.push(textOf(ref));
        }
        name = parts.join(" ").trim();
      }
    }
    if (!name) {
      var labels = el.labels;
      if (labels && labels.length) {
        var labelParts = [];
        for (var l = 0; l < labels.length; l++) labelParts.push(textOf(labels[l]));
        name = labelParts.join(" ").trim();
      }
    }
    if (!name && el.id) {
      var allLabels = doc.querySelectorAll("label");
      var foundLabel = "";
      for (var j = 0; j < allLabels.length; j++) {
        if (allLabels[j].getAttribute("for") === el.id) {
          foundLabel = textOf(allLabels[j]);
          break;
        }
      }
      name = foundLabel;
    }
    if (!name) name = el.getAttribute && el.getAttribute("alt") || "";
    if (!name) name = el.getAttribute && el.getAttribute("title") || "";
    if (!name) name = visibleText;
    return truncBytes(collapse(stripControl(name)), MAX_NAME);
  }
  function visibleTextFor(el) {
    var raw = "";
    try {
      if (typeof el.innerText === "string" && el.innerText.length > 0) raw = el.innerText;
      else raw = el.textContent || "";
    } catch (e) { raw = el.textContent || ""; }
    var normalized = stripControl(raw).replace(/\\r\\n?/g, "\\n").replace(/[ \\t\\f\\v]+/g, " ").replace(/ *\\n */g, "\\n").replace(/\\n{2,}/g, "\\n").trim();
    return truncBytes(normalized, MAX_TEXT);
  }
  function sanitizeSnippet(el) {
    var counts = {};
    function bump(kind) { counts[kind] = (counts[kind] || 0) + 1; }
    var clone = el.cloneNode(true);
    if (!clone || clone.nodeType !== 1) return { value: "", truncated: false, redactions: [] };
    try {
      var walker = doc.createTreeWalker(clone, 128, null, false);
      var comments = [];
      var node = walker.nextNode();
      while (node) {
        comments.push(node);
        node = walker.nextNode();
      }
      for (var i = 0; i < comments.length; i++) {
        if (comments[i].parentNode) {
          comments[i].parentNode.removeChild(comments[i]);
          bump("comment");
        }
      }
    } catch (e) {}
    var all = [clone];
    try {
      var descendants = clone.querySelectorAll("*");
      for (var d = 0; d < descendants.length; d++) all.push(descendants[d]);
    } catch (e) {}
    var keep = [];
    for (var a = 0; a < all.length; a++) {
      var item = all[a];
      var tag = tagOf(item);
      if (tag === "input" && String(item.getAttribute("type") || "").toLowerCase() === "hidden") {
        bump("hidden-field");
        if (item.parentNode) item.parentNode.removeChild(item);
        continue;
      }
      if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template") {
        if ((item.textContent || "").length > 0) bump("omitted-content");
        item.textContent = "[omitted:" + tag + "]";
      }
      if (item.hasAttribute && item.hasAttribute("value")) {
        item.setAttribute("value", "[redacted:value]");
        bump("value-attribute");
      }
      if (tag === "textarea") {
        if ((item.textContent || "").length > 0) bump("textarea-value");
        item.textContent = "[redacted:value]";
      }
      if (tag === "input" && String(item.getAttribute("type") || "").toLowerCase() === "password") {
        if (!item.hasAttribute("value")) {
          item.setAttribute("value", "[redacted:value]");
          bump("password-value");
        }
      }
      keep.push(item);
    }
    var html = "";
    try { html = clone.outerHTML || ""; } catch (e) { html = ""; }
    var truncated = truncBytes(stripControl(html), MAX_OUTER);
    var redactions = [];
    for (var key in counts) {
      if (Object.prototype.hasOwnProperty.call(counts, key)) {
        redactions.push({ kind: key, count: counts[key] });
      }
    }
    return { value: truncated.value, truncated: truncated.truncated, redactions: redactions };
  }

  var listeners = [];
  function onMove(evt) {
    try {
      var target = deepTargetFromEvent(evt);
      if (!target) return;
      lastTarget = target;
      var rect = target.getBoundingClientRect();
      highlight.style.left = rect.left + "px";
      highlight.style.top = rect.top + "px";
      highlight.style.width = Math.max(0, rect.width) + "px";
      highlight.style.height = Math.max(0, rect.height) + "px";
      var sel = buildSelector(shadowHostOf(target));
      label.textContent = tagOf(target) + "  " + sel.selector;
      label.style.display = "block";
      label.style.left = Math.max(0, rect.left) + "px";
      label.style.top = Math.max(0, rect.top - 22) + "px";
    } catch (e) {}
  }
  function cleanup() {
    globalThis.__violettePickerActive = false;
    try { delete globalThis.__violettePickerCancel; } catch (e) { globalThis.__violettePickerCancel = undefined; }
    for (var i = 0; i < listeners.length; i++) {
      try { window.removeEventListener(listeners[i][0], listeners[i][1], true); } catch (e) {}
    }
    listeners = [];
    try { if (host.parentNode) host.parentNode.removeChild(host); } catch (e) {}
  }
  function settle(result) {
    if (settled) return;
    settled = true;
    cleanup();
    if (resolvePromise) resolvePromise(result);
  }
  function onKey(evt) {
    if (evt.key === "Escape" || evt.key === "Esc" || evt.keyCode === 27) {
      try { evt.preventDefault(); evt.stopPropagation(); evt.stopImmediatePropagation(); } catch (e) {}
      settle({ status: "cancelled", reason: "user" });
    }
  }
  function onClick(evt) {
    if (settled) return;
    try { evt.preventDefault(); evt.stopPropagation(); evt.stopImmediatePropagation(); } catch (e) {}
    var target = null;
    try { target = deepTargetFromEvent(evt); } catch (e) { target = lastTarget || doc.body || root; }
    if (!target) target = doc.body || root;
    var selectorTarget = shadowHostOf(target);
    var selectorResult = buildSelector(selectorTarget);
    var domPath = domPathFor(target, selectorTarget);
    var visible = visibleTextFor(target);
    var accessible = accessibleNameFor(target, visible.value);
    var snippet = sanitizeSnippet(target);
    var rect = target.getBoundingClientRect();
    var result = {
      status: "selected",
      selector: selectorResult.selector,
      selectorStrategy: selectorResult.selectorStrategy,
      domPath: domPath,
      tag: truncChars(stripControl(tagOf(target)), MAX_TAG),
      role: roleFor(target),
      accessibleName: accessible.value,
      visibleText: visible.value,
      outerHTMLSnippet: snippet.value,
      boundingBox: {
        x: Number.isFinite(rect.left) ? rect.left : 0,
        y: Number.isFinite(rect.top) ? rect.top : 0,
        width: Number.isFinite(rect.width) ? rect.width : 0,
        height: Number.isFinite(rect.height) ? rect.height : 0
      },
      viewport: {
        width: Number.isFinite(window.innerWidth) ? window.innerWidth : 0,
        height: Number.isFinite(window.innerHeight) ? window.innerHeight : 0,
        devicePixelRatio: Number.isFinite(window.devicePixelRatio) ? window.devicePixelRatio : 1
      },
      truncated: {
        accessibleName: accessible.truncated,
        visibleText: visible.truncated,
        snippet: snippet.truncated
      },
      pageRedactions: snippet.redactions
    };
    settle(result);
  }

  globalThis.__violettePickerActive = true;
  globalThis.__violettePickerCancel = function (reason) {
    settle({ status: "cancelled", reason: typeof reason === "string" ? reason : "user" });
  };
  listeners.push(["pointermove", onMove]);
  listeners.push(["click", onClick]);
  listeners.push(["keydown", onKey]);
  window.addEventListener("pointermove", onMove, true);
  window.addEventListener("click", onClick, true);
  window.addEventListener("keydown", onKey, true);

  return new Promise(function (resolve) {
    resolvePromise = resolve;
  });
})()`;
