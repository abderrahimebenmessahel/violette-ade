// lib/paste-aware-prompt.mjs
// A custom line reader that implements bracketed paste mode for the polycode
// REPL. Standard readline cannot tell a one-character typed key from a
// multi-line paste, so pasting a 500-line file floods the terminal and
// floods the display with echoed content. Modern terminals support
// bracketed paste mode: when enabled, the terminal wraps pasted content in
// ESC[200~ ... ESC[201~ so the host program can detect the paste as a
// single event.
//
// This reader enables bracketed paste on startup, reads stdin in raw mode,
// collapses each paste to a placeholder like [Pasted #1 (20 lines)] in the
// display, and returns both the displayed line and the full content with
// placeholders expanded for the agent to read.

import { stdin, stdout } from 'node:process';

const ESC = '\u001b';
const PASTE_START = `${ESC}[200~`;
const PASTE_END = `${ESC}[201~`;

const BRACKETED_PASTE_ON = `${ESC}[?2004h`;
const BRACKETED_PASTE_OFF = `${ESC}[?2004l`;

// Ordinal counter for paste placeholders within the lifetime of the process.
// Each successful paste increments it so the user can reference pastes by
// number ("expand pasted #3") in future features.
let pasteOrdinal = 0;

export function enableBracketedPaste() {
  if (stdout.isTTY) stdout.write(BRACKETED_PASTE_ON);
}

export function disableBracketedPaste() {
  if (stdout.isTTY) stdout.write(BRACKETED_PASTE_OFF);
}

// Read one line from stdin with paste awareness. Returns a promise that
// resolves to { displayed, content, pastes }:
//   - displayed: the string the user sees in the terminal (with placeholders)
//   - content:   the string to send to the agent (with full paste text)
//   - pastes:    an array of { ordinal, lines, bytes, text } for logging/telemetry
//
// On non-TTY stdin (piped input, tests), this reader falls back to a plain
// line read with no paste handling, since bracketed paste requires a real
// terminal.
//
// The optional `onKey` callback is invoked on recognized control sequences
// (Shift+Tab for now) so the REPL can respond to modes without breaking
// the single-stdin-owner invariant. Returning `{ reprompt: newPrompt }`
// from onKey causes the reader to re-draw the prompt inline (useful for
// mode cycling). Returning anything else (or nothing) is a no-op.
export function readPasteAwareLine(prompt, options = {}) {
  const onKey = typeof options.onKey === 'function' ? options.onKey : null;
  return new Promise((resolve, reject) => {
    stdout.write(prompt);

    if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
      let buf = '';
      const onData = (chunk) => {
        buf += chunk.toString('utf8');
        const nlIdx = buf.indexOf('\n');
        if (nlIdx !== -1) {
          stdin.removeListener('data', onData);
          const line = buf.slice(0, nlIdx).replace(/\r$/, '');
          resolve({ displayed: line, content: line, pastes: [] });
        }
      };
      stdin.on('data', onData);
      return;
    }

    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');

    let stream = '';
    const pastes = [];
    const segments = [];
    let currentText = '';
    let visibleLength = 0;

    const cleanup = () => {
      stdin.removeListener('data', onData);
      try { stdin.setRawMode(wasRaw); } catch { /* ignore */ }
      stdin.pause();
    };

    const flushCurrent = () => {
      if (currentText.length > 0) {
        segments.push({ kind: 'text', text: currentText });
        currentText = '';
      }
    };

    const finish = () => {
      flushCurrent();
      cleanup();
      stdout.write('\n');

      const displayed = segments
        .map((s) =>
          s.kind === 'text'
            ? s.text
            : `[Pasted #${s.ordinal} (${s.lines} lines)]`
        )
        .join('');
      const content = segments.map((s) => (s.kind === 'text' ? s.text : s.text)).join('');
      resolve({ displayed, content, pastes });
    };

    const onData = (chunk) => {
      try {
        stream += chunk;
        // Drain the stream one token at a time.
        while (stream.length > 0) {
          // Paste start?
          if (stream.startsWith(PASTE_START)) {
            const endIdx = stream.indexOf(PASTE_END, PASTE_START.length);
            if (endIdx === -1) {
              // Waiting for the rest of the paste; don't consume anything.
              return;
            }
            const pasted = stream.slice(PASTE_START.length, endIdx);
            stream = stream.slice(endIdx + PASTE_END.length);
            flushCurrent();
            pasteOrdinal += 1;
            const ordinal = pasteOrdinal;
            const lines = pasted.split('\n').length;
            const bytes = Buffer.byteLength(pasted, 'utf8');
            const entry = { ordinal, lines, bytes, text: pasted };
            pastes.push(entry);
            segments.push({ kind: 'paste', ordinal, lines, bytes, text: pasted });
            const placeholder = `[Pasted #${ordinal} (${lines} lines)]`;
            stdout.write(`\u001b[2m${placeholder}\u001b[0m`);
            visibleLength += placeholder.length;
            continue;
          }
          // Single char path
          const ch = stream[0];
          stream = stream.slice(1);

          if (ch === '\r' || ch === '\n') {
            finish();
            return;
          }
          if (ch === '\u0003') {
            // Ctrl-C
            cleanup();
            stdout.write('\n');
            reject(new Error('cancelled'));
            return;
          }
          if (ch === '\u0004') {
            // Ctrl-D on empty line = exit; on non-empty = ignored
            if (currentText.length === 0 && segments.length === 0) {
              finish();
              return;
            }
            continue;
          }
          if (ch === '\u007f' || ch === '\b') {
            // Backspace. If the last segment is a paste, remove the whole
            // paste (one deletion = one paste). Otherwise remove one char.
            if (currentText.length > 0) {
              currentText = currentText.slice(0, -1);
              stdout.write('\b \b');
              visibleLength = Math.max(0, visibleLength - 1);
            } else if (segments.length > 0) {
              const last = segments.pop();
              if (last.kind === 'paste') {
                const width = `[Pasted #${last.ordinal} (${last.lines} lines)]`.length;
                for (let i = 0; i < width; i++) stdout.write('\b \b');
                visibleLength = Math.max(0, visibleLength - width);
                // Also remove from the pastes[] index so logs match.
                const pi = pastes.findIndex((p) => p.ordinal === last.ordinal);
                if (pi !== -1) pastes.splice(pi, 1);
              } else {
                // Put it back and delete one char.
                segments.push(last);
                if (last.text.length > 0) {
                  last.text = last.text.slice(0, -1);
                  stdout.write('\b \b');
                  visibleLength = Math.max(0, visibleLength - 1);
                }
              }
            }
            continue;
          }
          if (ch === ESC) {
            // Recognize Shift+Tab (ESC [ Z) as a mode-cycle request. Most
            // terminals (iTerm2, macOS Terminal, xterm, Ghostty) emit this
            // sequence for Shift+Tab. If the consumer passed an onKey
            // callback, fire it and let the callback decide what to do —
            // a { reprompt } response re-draws the current line with a
            // fresh prompt (so the glyph updates live when the REPL
            // cycles modes).
            if (stream.length >= 2 && stream[0] === '[' && stream[1] === 'Z') {
              stream = stream.slice(2);
              if (onKey) {
                const res = onKey({ key: 'shift-tab' });
                if (res && typeof res.reprompt === 'string') {
                  // Redraw: carriage return, clear line, write new prompt,
                  // then re-emit what the user has already typed so nothing
                  // is lost. visibleLength accounts only for the input so
                  // the new prompt width is preserved.
                  const newPrompt = res.reprompt;
                  const redraw = segments
                    .map((s) => (s.kind === 'text' ? s.text : `\u001b[2m[Pasted #${s.ordinal} (${s.lines} lines)]\u001b[0m`))
                    .join('') + currentText;
                  stdout.write('\r\x1b[2K' + newPrompt + redraw);
                }
              }
              continue;
            }
            // Other escape sequences (arrow keys, function keys, etc.) are
            // consumed conservatively so they don't appear as garbage in
            // the input. We swallow the next 2 bytes if it looks like CSI.
            if (stream.length >= 2 && stream[0] === '[') {
              stream = stream.slice(2);
            }
            continue;
          }
          if (ch < ' ' && ch !== '\t') {
            // Other control char: ignore.
            continue;
          }
          currentText += ch;
          stdout.write(ch);
          visibleLength += 1;
        }
      } catch (err) {
        cleanup();
        reject(err);
      }
    };

    stdin.on('data', onData);
  });
}
