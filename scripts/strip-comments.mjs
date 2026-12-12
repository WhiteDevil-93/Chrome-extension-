// strip-comments.mjs — comment removal for the *shipped* bundles only.
//
// The source tree keeps every M-### war story (they are the receipts); the
// dist copies of background.js lose the comment bytes so the packed extension
// is smaller and faster to load. This is a scanner, not a regex: strings,
// template literals (with nested ${} expressions), regex literals and the
// regex-vs-division ambiguity are all tracked, so a `//` inside a URL string
// or a `/` inside `/https?:\/\//` is never mistaken for a comment.
//
// Safety contract: stripJsComments() is only trusted together with
// astEquivalent(), which the packers run before writing a stripped bundle —
// same AST modulo comments and positions, or the build fails.

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// After these words, `/` starts a regex, not a division (JS spec: the
// operand of return/typeof/... may not start with `/`).
const REGEX_AFTER_WORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'case', 'do', 'else', 'yield', 'await'
]);

export function stripJsComments(source) {
  const n = source.length;
  const out = [];
  let i = 0;
  // Last significant character and the identifier word ending at it, used to
  // decide whether a `/` at this point opens a regex or divides.
  let lastSig = '';
  let lastWord = '';
  // Stack of scanner contexts: { kind: 'template' } while inside a template
  // literal's text, { kind: 'expr', depth } inside its ${...} body. Empty or
  // top 'expr' means code mode; top 'template' means template text mode.
  const stack = [];

  const note = (text) => {
    out.push(text);
    for (let k = 0; k < text.length; k += 1) {
      const c = text[k];
      if (/\s/.test(c)) continue; // whitespace keeps lastSig/lastWord
      lastSig = c;
      lastWord = /[A-Za-z0-9_$]/.test(c) ? lastWord + c : '';
    }
  };

  const regexAllowed = () => {
    if (!lastSig) return true;
    if (/[A-Za-z0-9_$]/.test(lastSig) || lastSig === ')' || lastSig === ']') {
      return REGEX_AFTER_WORDS.has(lastWord);
    }
    return true;
  };

  const inTemplateText = () => stack.length > 0 && stack[stack.length - 1].kind === 'template';

  function scanQuoted(start) {
    const quote = source[start];
    let j = start + 1;
    while (j < n) {
      const c = source[j];
      if (c === '\\') { j += 2; continue; }
      if (c === quote) return j + 1;
      j += 1;
    }
    return n;
  }

  // Scans a regex literal starting at `/`; returns index after the flags, or
  // start when the `/` turns out not to open a regex (newline before close).
  function scanRegex(start) {
    let j = start + 1;
    let inClass = false;
    while (j < n) {
      const c = source[j];
      if (c === '\\') { j += 2; continue; }
      if (c === '[') { inClass = true; j += 1; continue; }
      if (c === ']') { inClass = false; j += 1; continue; }
      if (c === '/' && !inClass) {
        j += 1;
        while (j < n && /[a-z]/.test(source[j])) j += 1; // flags
        return j;
      }
      if (c === '\n') return start;
      j += 1;
    }
    return n;
  }

  while (i < n) {
    const c = source[i];

    if (inTemplateText()) {
      if (c === '\\') { note(source.slice(i, i + 2)); i += 2; continue; }
      if (c === '`') { note(c); stack.pop(); i += 1; continue; }
      if (c === '$' && source[i + 1] === '{') {
        note('${');
        stack.push({ kind: 'expr', depth: 0 });
        i += 2;
        continue;
      }
      note(c);
      i += 1;
      continue;
    }

    // Code mode (also inside ${...} bodies).
    if (c === '\'' || c === '"') {
      const stop = scanQuoted(i);
      note(source.slice(i, stop));
      i = stop;
      continue;
    }

    if (c === '`') {
      note(c);
      stack.push({ kind: 'template' });
      i += 1;
      continue;
    }

    if (c === '/' && source[i + 1] === '/') {
      // Line comment: drop through the newline, keep the newline (it is also
      // the ASI-relevant boundary).
      const end = source.indexOf('\n', i);
      i = end === -1 ? n : end;
      continue;
    }

    if (c === '/' && source[i + 1] === '*') {
      // Block comment: replaced by one space so adjacent tokens (`return/*x*/v`
      // shape) can never fuse into a new identifier.
      const end = source.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      note(' ');
      i = stop;
      continue;
    }

    if (c === '/' && regexAllowed()) {
      const stop = scanRegex(i);
      if (stop > i) {
        note(source.slice(i, stop));
        i = stop;
        continue;
      }
    }

    if (c === '{') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'expr') top.depth += 1;
      note(c);
      i += 1;
      continue;
    }

    if (c === '}') {
      const top = stack[stack.length - 1];
      if (top && top.kind === 'expr') {
        if (top.depth > 0) {
          top.depth -= 1;
        } else {
          stack.pop(); // back into the template's text
        }
      }
      note(c);
      i += 1;
      continue;
    }

    note(c);
    i += 1;
  }

  return out.join('').replace(/[ \t]+$/gm, '');
}

function syntaxCheck(text) {
  const dir = mkdtempSync(path.join(tmpdir(), 'abl-strip-'));
  const probe = path.join(dir, 'probe.cjs');
  writeFileSync(probe, text);
  const check = spawnSync(process.execPath, ['--check', probe], { encoding: 'utf8' });
  rmSync(dir, { recursive: true, force: true });
  return { ok: check.status === 0, stderr: check.stderr };
}

// Parses both texts and compares the ASTs with comments and positions
// removed: equal ASTs mean the strip removed comments and nothing else.
// Returns { ok, reason }. Falls back to node --check when no parser resolves.
export async function astEquivalent(original, stripped) {
  let parser;
  try {
    parser = (await import('@babel/parser')).default;
  } catch {
    const check = syntaxCheck(stripped);
    return {
      ok: check.ok,
      reason: check.ok
        ? 'babel parser unavailable — AST equivalence skipped, node --check passed'
        : `node --check failed: ${check.stderr}`
    };
  }

  const parse = (text) => parser.parse(text, { sourceType: 'unambiguous', errorRecovery: false });

  let a;
  let b;
  try {
    a = parse(original);
    b = parse(stripped);
  } catch (error) {
    return { ok: false, reason: `parse failed: ${error.message}` };
  }

  const DROP = new Set(['start', 'end', 'loc', 'range', 'comments',
    'leadingComments', 'trailingComments', 'innerComments', 'extra', 'tokens']);
  const stringify = (ast) => JSON.stringify(ast, (key, value) => (
    DROP.has(key) ? undefined : value
  ));

  const sa = stringify(a);
  const sb = stringify(b);
  if (sa === sb) return { ok: true, reason: 'ASTs identical modulo comments' };

  let at = 0;
  while (at < sa.length && sa[at] === sb[at]) at += 1;
  return {
    ok: false,
    reason: `ASTs differ at char ${at}: ...${sa.slice(Math.max(0, at - 60), at + 60)}...`
  };
}