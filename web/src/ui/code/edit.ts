/**
 * UiCodeEditor's keys as pure functions: the text and the selection in,
 * one replacement out (`from`..`to` becomes `text`, then the selection is
 * `selStart`..`selEnd`), or null to let the browser do its default. One
 * replacement is one native undo step.
 */
import type { Language } from './tokenize';

export interface Edit {
  from: number;
  to: number;
  text: string;
  selStart: number;
  selEnd: number;
}

/**
 * The indent one Tab adds: two spaces, or a tab when the file already
 * indents with tabs. YAML forbids tabs, so it's always spaces there.
 */
export function indentUnit(value: string, lang: Language): string {
  if (lang === 'yaml') return '  ';
  // The first indented line decides.
  let i = 0;
  while (i < value.length) {
    const c = value[i];
    if (c === '\t') return '\t';
    if (c === ' ') return '  ';
    const nl = value.indexOf('\n', i);
    if (nl < 0) break;
    i = nl + 1;
  }
  return '  ';
}

function lineStart(value: string, at: number): number {
  return value.lastIndexOf('\n', at - 1) + 1;
}

function lineEnd(value: string, at: number): number {
  const e = value.indexOf('\n', at);
  return e < 0 ? value.length : e;
}

/** The block of whole lines a selection touches: a selection ending at a line's start leaves that line out. */
function block(value: string, s: number, e: number): [number, number] {
  const from = lineStart(value, s);
  let endAt = e;
  if (e > s && value[e - 1] === '\n') endAt = e - 1;
  return [from, lineEnd(value, endAt)];
}

/** Tab: indent at the caret (to the next stop), or every line of a multi-line selection. */
export function indent(value: string, s: number, e: number, unit: string): Edit {
  const sel = value.slice(s, e);
  if (!sel.includes('\n')) {
    const col = s - lineStart(value, s);
    const ins = unit === '\t' ? '\t' : ' '.repeat(unit.length - (col % unit.length));
    return { from: s, to: e, text: ins, selStart: s + ins.length, selEnd: s + ins.length };
  }
  const [from, to] = block(value, s, e);
  const lines = value.slice(from, to).split('\n');
  let added = 0;
  let firstAdded = 0;
  const out = lines.map((l, i) => {
    if (!l.length) return l;
    added += unit.length;
    if (i === 0) firstAdded = unit.length;
    return unit + l;
  });
  return { from, to, text: out.join('\n'), selStart: s === from ? s : s + firstAdded, selEnd: e + added };
}

/** How much leading whitespace one outdent removes from a line. */
function outdentWidth(line: string, unit: string): number {
  if (line[0] === '\t') return 1;
  let n = 0;
  while (n < line.length && line[n] === ' ') n++;
  if (!n) return 0;
  const w = unit === '\t' ? 2 : unit.length;
  return Math.min(n, n % w || w);
}

/** Shift+Tab: outdent the caret's line, or every line of the selection. Null when there's nothing to remove. */
export function outdent(value: string, s: number, e: number, unit: string): Edit | null {
  const [from, to] = block(value, s, e);
  const lines = value.slice(from, to).split('\n');
  let pos = from;
  let removedBefore = 0;
  let selStart = s;
  let selEnd = e;
  let any = false;
  const out = lines.map((l) => {
    const r = outdentWidth(l, unit);
    if (r) any = true;
    // Map an old offset inside this line to the new text.
    const map = (at: number): number => removedBefore + Math.min(r, Math.max(0, at - pos));
    if (s >= pos && s <= pos + l.length) selStart = s - map(s);
    if (e >= pos && e <= pos + l.length) selEnd = e - map(e);
    removedBefore += r;
    pos += l.length + 1;
    return l.slice(r);
  });
  if (!any) return null;
  if (e > to) selEnd = e - removedBefore;
  return { from, to, text: out.join('\n'), selStart, selEnd };
}

/** Whether a YAML line ends in a block scalar indicator: `key: |`, `- >-`, `run: |2`. */
function blockScalarStart(tail: string): boolean {
  let i = tail.length;
  while (i > 0 && '+-0123456789'.includes(tail[i - 1]!)) i--;
  const c = tail[i - 1];
  if (c !== '|' && c !== '>') return false;
  const before = tail.slice(0, i - 1).trimEnd();
  return before === '' || before.endsWith(':') || before.endsWith('-');
}

/** Enter: a new line at the current line's indent, one level deeper after YAML `key:` / `|` or JSON `{` `[`. */
export function newline(value: string, s: number, e: number, lang: Language, unit: string): Edit | null {
  const ls = lineStart(value, s);
  const before = value.slice(ls, s);
  let ind = 0;
  while (ind < before.length && (before[ind] === ' ' || before[ind] === '\t')) ind++;
  const base = before.slice(0, ind);
  let tail = before.trimEnd();
  if (lang === 'yaml') {
    // A trailing comment doesn't count: `key: # note`.
    const hash = tail.indexOf(' #');
    if (hash >= 0 && !tail.includes('"') && !tail.includes("'")) tail = tail.slice(0, hash).trimEnd();
  }
  const last = tail[tail.length - 1];
  let deeper = false;
  if (lang === 'yaml') {
    deeper = last === ':' || blockScalarStart(tail);
  } else if (lang === 'json') deeper = last === '{' || last === '[';
  if (!deeper) {
    if (!base) return null;
    const text = '\n' + base;
    return { from: s, to: e, text, selStart: s + text.length, selEnd: s + text.length };
  }
  const inner = '\n' + base + unit;
  // Between brackets: the closer gets its own line.
  const after = value.slice(e, lineEnd(value, e)).trimStart();
  if (lang === 'json' && ((last === '{' && after[0] === '}') || (last === '[' && after[0] === ']'))) {
    const text = inner + '\n' + base;
    return { from: s, to: e, text, selStart: s + inner.length, selEnd: s + inner.length };
  }
  return { from: s, to: e, text: inner, selStart: s + inner.length, selEnd: s + inner.length };
}

/** Backspace in leading whitespace: back to the previous indent stop. Null for the browser's own one-character delete. */
export function backspace(value: string, s: number, e: number, unit: string): Edit | null {
  if (s !== e || unit === '\t') return null;
  const ls = lineStart(value, s);
  if (s === ls) return null;
  const lead = value.slice(ls, s);
  for (let i = 0; i < lead.length; i++) if (lead[i] !== ' ') return null;
  const w = unit.length;
  const n = Math.min(lead.length, lead.length % w || w);
  if (n <= 1) return null;
  return { from: s - n, to: s, text: '', selStart: s - n, selEnd: s - n };
}
