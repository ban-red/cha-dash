/**
 * Line-based highlighters for UiCodeEditor: YAML, JSON and Markdown.
 *
 * Each is a hand-written scanner over one line, given the state the line
 * starts in (a number: 0 is plain), returning its tokens and the state the
 * next line starts in. No regular expressions, so no backtracking: every
 * line is one pass, and the searches for a closing mark (Markdown's code
 * spans, emphasis and links) remember a failed search so a line of a
 * hundred thousand backticks stays linear. Only the first MAX_SCAN
 * characters of a line are scanned; the rest is one plain token.
 *
 * Multi-line state: YAML block scalars (`key: |`, state = owner indent + 1)
 * and Markdown fenced code (state = fence length, negative for `~~~`).
 * JSON has none.
 */

export type Language = 'yaml' | 'json' | 'markdown';

/**
 * A token kind, used as its class (`t-<kind>`). '' is plain text.
 * k key · s string · n number · b true/false/null · c comment · p punctuation ·
 * a anchor, alias or tag · v interpolation (${VAR}, ${secret:name}) ·
 * m document marker or fence · h heading · e emphasis · st strong ·
 * code inline or fenced code · l link · li list or quote marker
 */
export type TokenKind = '' | 'k' | 's' | 'n' | 'b' | 'c' | 'p' | 'a' | 'v' | 'm' | 'h' | 'e' | 'st' | 'code' | 'l' | 'li';

export interface Token {
  readonly t: TokenKind;
  readonly v: string;
}

export interface LineResult {
  readonly tokens: readonly Token[];
  readonly state: number;
}

/** Characters of a line that are highlighted; the rest renders plain. */
export const MAX_SCAN = 4000;

const SP = 32;
const TAB = 9;

class Out {
  tokens: Token[] = [];
  push(t: TokenKind, v: string): void {
    if (!v) return;
    const last = this.tokens[this.tokens.length - 1];
    if (last && last.t === t) this.tokens[this.tokens.length - 1] = { t, v: last.v + v };
    else this.tokens.push({ t, v });
  }
}

/** Splits `${…}` interpolations out of a string or plain scalar. */
function pushInterpolated(out: Out, t: TokenKind, s: string): void {
  let i = 0;
  let from = 0;
  while (i < s.length) {
    const at = s.indexOf('${', i);
    if (at < 0) break;
    // $${ is an escaped dollar in compose.
    if (at > 0 && s.charCodeAt(at - 1) === 36 /* $ */ && (at < 2 || s.charCodeAt(at - 2) !== 36)) {
      i = at + 2;
      continue;
    }
    const end = s.indexOf('}', at + 2);
    if (end < 0) break;
    out.push(t, s.slice(from, at));
    out.push('v', s.slice(at, end + 1));
    from = i = end + 1;
  }
  out.push(t, s.slice(from));
}

function isSpace(c: number): boolean {
  return c === SP || c === TAB;
}

function leading(line: string): number {
  let i = 0;
  while (i < line.length && isSpace(line.charCodeAt(i))) i++;
  return i;
}

// ── YAML ──

const YAML_LITERALS = new Set(['true', 'false', 'True', 'False', 'TRUE', 'FALSE', 'yes', 'no', 'Yes', 'No', 'YES', 'NO', 'on', 'off', 'On', 'Off', 'ON', 'OFF', 'null', 'Null', 'NULL', '~']);

function isNumber(s: string): boolean {
  if (!s) return false;
  const l = s.toLowerCase();
  if (l === '.inf' || l === '-.inf' || l === '+.inf' || l === '.nan') return true;
  let i = 0;
  if (s[0] === '-' || s[0] === '+') i++;
  if (i >= s.length) return false;
  if (s[i] === '0' && (s[i + 1] === 'x' || s[i + 1] === 'o')) {
    if (i + 2 >= s.length) return false;
    for (let j = i + 2; j < s.length; j++) {
      const c = s.charCodeAt(j);
      const hex = (c >= 48 && c <= 57) || (c >= 97 && c <= 102) || (c >= 65 && c <= 70);
      if (!hex) return false;
    }
    return true;
  }
  let digits = 0;
  let dot = false;
  let exp = false;
  for (; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 48 && c <= 57) digits++;
    else if (c === 95 /* _ */ && digits) continue;
    else if (c === 46 /* . */ && !dot && !exp) dot = true;
    else if ((c === 101 || c === 69) && digits && !exp) {
      exp = true;
      if (s[i + 1] === '-' || s[i + 1] === '+') i++;
    } else return false;
  }
  return digits > 0;
}

/** The end of a quoted scalar starting at `i` (the quote), exclusive, or the line's end. */
function quoteEnd(s: string, i: number): number {
  const q = s.charCodeAt(i);
  let j = i + 1;
  while (j < s.length) {
    const c = s.charCodeAt(j);
    if (q === 34 /* " */ && c === 92 /* \ */) j += 2;
    else if (c === q) {
      if (q === 39 /* ' */ && s.charCodeAt(j + 1) === 39) j += 2;
      else return j + 1;
    } else j++;
  }
  return s.length;
}

/** Where a block mapping key's colon is, if the content at `i` is `key:`. */
function yamlKeyColon(s: string, i: number): number {
  const c0 = s.charCodeAt(i);
  if (c0 === 34 || c0 === 39) {
    let j = quoteEnd(s, i);
    while (j < s.length && isSpace(s.charCodeAt(j))) j++;
    return s.charCodeAt(j) === 58 && (j + 1 === s.length || isSpace(s.charCodeAt(j + 1))) ? j : -1;
  }
  // A plain key can't start with an indicator.
  if ('#[]{},&*!|>%@`'.includes(s[i] ?? '#')) return -1;
  for (let j = i; j < s.length; j++) {
    const c = s.charCodeAt(j);
    if (c === 58 /* : */ && (j + 1 === s.length || isSpace(s.charCodeAt(j + 1)))) return j;
    if (c === 35 /* # */ && isSpace(s.charCodeAt(j - 1))) return -1;
  }
  return -1;
}

/** A plain scalar's class: number, literal or text. */
function yamlPlain(out: Out, word: string): void {
  if (YAML_LITERALS.has(word)) out.push('b', word);
  else if (isNumber(word)) out.push('n', word);
  else pushInterpolated(out, '', word);
}

/** Scans a value from `i`; returns the next line's state (a block scalar's) or 0. */
function yamlValue(out: Out, s: string, i: number, indent: number): number {
  let flow = 0;
  let first = true;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (isSpace(c)) {
      const j = i;
      while (i < s.length && isSpace(s.charCodeAt(i))) i++;
      out.push('', s.slice(j, i));
      continue;
    }
    if (c === 35 /* # */) {
      out.push('c', s.slice(i));
      return 0;
    }
    if (c === 34 || c === 39) {
      const e = quoteEnd(s, i);
      pushInterpolated(out, 's', s.slice(i, e));
      i = e;
      first = false;
      continue;
    }
    if (c === 91 || c === 123) flow++;
    if (c === 93 || c === 125) flow = Math.max(0, flow - 1);
    if (c === 91 || c === 93 || c === 123 || c === 125 || (c === 44 && flow)) {
      out.push('p', s[i]!);
      i++;
      first = false;
      continue;
    }
    if (first && (c === 124 /* | */ || c === 62) /* > */) {
      let j = i + 1;
      while (j < s.length && '+-0123456789'.includes(s[j]!)) j++;
      let k = j;
      while (k < s.length && isSpace(s.charCodeAt(k))) k++;
      if (k === s.length || s.charCodeAt(k) === 35) {
        out.push('p', s.slice(i, j));
        out.push('', s.slice(j, k));
        out.push('c', s.slice(k));
        return indent + 1;
      }
    }
    if (c === 38 /* & */ || c === 42 /* * */ || c === 33 /* ! */) {
      let j = i + 1;
      while (j < s.length && !isSpace(s.charCodeAt(j)) && !(flow && ',[]{}'.includes(s[j]!))) j++;
      out.push('a', s.slice(i, j));
      i = j;
      continue;
    }
    if (c === 45 /* - */ && first && !flow && (i + 1 === s.length || isSpace(s.charCodeAt(i + 1)))) {
      // `- - x` or `key: - x` is rare; treat as a list marker.
      out.push('p', '-');
      i++;
      continue;
    }
    // A plain scalar: up to ` #`, or a flow indicator inside flow.
    let j = i;
    while (j < s.length) {
      const d = s.charCodeAt(j);
      if (d === 35 && j > i && isSpace(s.charCodeAt(j - 1))) break;
      if (flow && (d === 44 || d === 91 || d === 93 || d === 123 || d === 125)) break;
      j++;
    }
    let e = j;
    while (e > i && isSpace(s.charCodeAt(e - 1))) e--;
    const word = s.slice(i, e);
    // A key inside flow, `{ a: 1 }`.
    if (flow) {
      const colon = word.indexOf(': ');
      if (colon > 0) {
        out.push('k', word.slice(0, colon));
        out.push('p', ':');
        i += colon + 1;
        continue;
      }
    }
    yamlPlain(out, word);
    out.push('', s.slice(e, j));
    i = j;
    first = false;
  }
  return 0;
}

export function yamlLine(line: string, state: number): LineResult {
  const out = new Out();
  const ind = leading(line);
  if (state > 0) {
    // Inside a block scalar: more indented than its owner, or blank.
    if (ind === line.length || ind >= state) {
      pushInterpolated(out, 's', line);
      return { tokens: out.tokens, state };
    }
  }
  out.push('', line.slice(0, ind));
  let i = ind;
  if (ind === 0 && (line.startsWith('---') || line.startsWith('...')) && (line.length === 3 || isSpace(line.charCodeAt(3)))) {
    out.push('m', line.slice(0, 3));
    return { tokens: out.tokens, state: yamlValue(out, line, 3, -1) };
  }
  if (line.charCodeAt(i) === 37 /* % */ && ind === 0) {
    out.push('m', line);
    return { tokens: out.tokens, state: 0 };
  }
  // List markers, then perhaps a key.
  // A block scalar's lines must be indented past its owner: the key's
  // column, or the last dash's for `- |`.
  let indent = ind;
  while (line.charCodeAt(i) === 45 && (i + 1 === line.length || isSpace(line.charCodeAt(i + 1)))) {
    out.push('p', '-');
    indent = i;
    i++;
    const j = i;
    while (i < line.length && isSpace(line.charCodeAt(i))) i++;
    out.push('', line.slice(j, i));
  }
  const colon = i < line.length ? yamlKeyColon(line, i) : -1;
  if (colon >= 0) {
    out.push('k', line.slice(i, colon));
    out.push('p', ':');
    return { tokens: out.tokens, state: yamlValue(out, line, colon + 1, i) };
  }
  return { tokens: out.tokens, state: yamlValue(out, line, i, indent) };
}

// ── JSON ──

export function jsonLine(line: string): LineResult {
  const out = new Out();
  let i = 0;
  while (i < line.length) {
    const c = line.charCodeAt(i);
    if (c === 34) {
      const e = quoteEnd(line, i);
      let j = e;
      while (j < line.length && isSpace(line.charCodeAt(j))) j++;
      out.push(line.charCodeAt(j) === 58 ? 'k' : 's', line.slice(i, e));
      i = e;
    } else if (c === 47 /* / */ && line.charCodeAt(i + 1) === 47) {
      out.push('c', line.slice(i));
      break;
    } else if (c === 45 || (c >= 48 && c <= 57)) {
      let j = i + 1;
      while (j < line.length && '0123456789.eE+-'.includes(line[j]!)) j++;
      out.push('n', line.slice(i, j));
      i = j;
    } else if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90)) {
      let j = i + 1;
      while (j < line.length) {
        const d = line.charCodeAt(j);
        if (!((d >= 97 && d <= 122) || (d >= 65 && d <= 90))) break;
        j++;
      }
      const w = line.slice(i, j);
      out.push(w === 'true' || w === 'false' || w === 'null' ? 'b' : '', w);
      i = j;
    } else if (c === 123 || c === 125 || c === 91 || c === 93 || c === 44 || c === 58) {
      out.push('p', line[i]!);
      i++;
    } else {
      let j = i + 1;
      while (j < line.length && isSpace(line.charCodeAt(j)) && isSpace(c)) j++;
      out.push('', line.slice(i, j));
      i = j;
    }
  }
  return { tokens: out.tokens, state: 0 };
}

// ── Markdown ──

/** Repeats of `ch` from `i`. */
function run(s: string, i: number, ch: number): number {
  let j = i;
  while (j < s.length && s.charCodeAt(j) === ch) j++;
  return j - i;
}

function mdInline(out: Out, s: string, i: number): void {
  // Searches that failed once fail again further on: remember them.
  // Each needle's last answer: -1 (none from there on) or where it was.
  // A later search from before that spot gets the same answer, so a line
  // of many openers and one far closer stays linear.
  const memo = new Map<string, number>();
  let from = i;
  const find = (needle: string, at: number): number => {
    const m = memo.get(needle);
    if (m === -1) return -1;
    if (m !== undefined && m >= at) return m;
    const r = s.indexOf(needle, at);
    memo.set(needle, r);
    return r;
  };
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c === 92 /* \ */) {
      i += 2;
      continue;
    }
    if (c === 96 /* ` */) {
      const n = run(s, i, 96);
      const needle = '`'.repeat(n);
      let close = find(needle, i + n);
      // The closing run must be exactly n long.
      while (close >= 0 && s.charCodeAt(close + n) === 96) close = find(needle, close + run(s, close, 96));
      if (close >= 0) {
        out.push('', s.slice(from, i));
        out.push('code', s.slice(i, close + n));
        i = from = close + n;
      } else i += n;
      continue;
    }
    if (c === 42 || c === 95 /* * _ */) {
      const n = run(s, i, c);
      const next = s.charCodeAt(i + n);
      // Intraword underscores (snake_case) aren't emphasis.
      const prev = s.charCodeAt(i - 1);
      const inWord = c === 95 && i > 0 && ((prev >= 48 && prev <= 57) || (prev >= 65 && prev <= 90) || (prev >= 97 && prev <= 122));
      if (n <= 3 && i + n < s.length && !isSpace(next) && !inWord) {
        const needle = s.slice(i, i + n);
        const close = find(needle, i + n);
        if (close > i + n && !isSpace(s.charCodeAt(close - 1))) {
          out.push('', s.slice(from, i));
          out.push(n >= 2 ? 'st' : 'e', s.slice(i, close + n));
          i = from = close + n;
          continue;
        }
      }
      i += n;
      continue;
    }
    if (c === 91 /* [ */ || (c === 33 && s.charCodeAt(i + 1) === 91)) {
      const open = c === 33 ? i + 1 : i;
      const mid = find('](', open + 1);
      if (mid >= 0) {
        const end = find(')', mid + 2);
        if (end >= 0) {
          out.push('', s.slice(from, i));
          out.push('l', s.slice(i, end + 1));
          i = from = end + 1;
          continue;
        }
      }
      i++;
      continue;
    }
    if (c === 60 /* < */ && (s.startsWith('<http://', i) || s.startsWith('<https://', i))) {
      const end = find('>', i);
      if (end >= 0) {
        out.push('', s.slice(from, i));
        out.push('l', s.slice(i, end + 1));
        i = from = end + 1;
        continue;
      }
    }
    i++;
  }
  out.push('', s.slice(from));
}

export function markdownLine(line: string, state: number): LineResult {
  const out = new Out();
  const ind = leading(line);
  const fc = line.charCodeAt(ind);
  if (state !== 0) {
    const ch = state > 0 ? 96 : 126;
    const need = Math.abs(state);
    if (ind <= 3 && fc === ch) {
      const n = run(line, ind, ch);
      if (n >= need && leading(line.slice(ind + n)) === line.length - ind - n) {
        out.push('m', line);
        return { tokens: out.tokens, state: 0 };
      }
    }
    out.push('code', line);
    return { tokens: out.tokens, state };
  }
  if (ind <= 3 && (fc === 96 || fc === 126)) {
    const n = run(line, ind, fc);
    if (n >= 3 && !(fc === 96 && line.indexOf('`', ind + n) >= 0)) {
      out.push('m', line);
      return { tokens: out.tokens, state: fc === 96 ? n : -n };
    }
  }
  out.push('', line.slice(0, ind));
  if (ind > 3) {
    // Indented code.
    out.push('code', line.slice(ind));
    return { tokens: out.tokens, state: 0 };
  }
  if (fc === 35 /* # */) {
    const n = run(line, ind, 35);
    if (n <= 6 && (ind + n === line.length || isSpace(line.charCodeAt(ind + n)))) {
      out.push('h', line.slice(ind));
      return { tokens: out.tokens, state: 0 };
    }
  }
  // A thematic break: three or more of - * _ and spaces only.
  if (fc === 45 || fc === 42 || fc === 95) {
    let marks = 0;
    let only = true;
    for (let j = ind; j < line.length; j++) {
      const d = line.charCodeAt(j);
      if (d === fc) marks++;
      else if (!isSpace(d)) {
        only = false;
        break;
      }
    }
    if (only && marks >= 3) {
      out.push('p', line.slice(ind));
      return { tokens: out.tokens, state: 0 };
    }
  }
  let i = ind;
  // Quote markers and list markers, in any nesting.
  for (;;) {
    const c = line.charCodeAt(i);
    if (c === 62 /* > */) {
      out.push('li', '>');
      i++;
    } else if ((c === 45 || c === 42 || c === 43) && (i + 1 === line.length || isSpace(line.charCodeAt(i + 1)))) {
      out.push('li', line[i]!);
      i++;
    } else if (c >= 48 && c <= 57) {
      let j = i;
      while (j < line.length && j - i < 9 && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j++;
      const d = line.charCodeAt(j);
      if ((d === 46 || d === 41) && (j + 1 === line.length || isSpace(line.charCodeAt(j + 1)))) {
        out.push('li', line.slice(i, j + 1));
        i = j + 1;
      } else break;
    } else break;
    const j = i;
    while (i < line.length && isSpace(line.charCodeAt(i))) i++;
    out.push('', line.slice(j, i));
  }
  if (line.charCodeAt(i) === 35) {
    const n = run(line, i, 35);
    if (n <= 6 && (i + n === line.length || isSpace(line.charCodeAt(i + n)))) {
      out.push('h', line.slice(i));
      return { tokens: out.tokens, state: 0 };
    }
  }
  mdInline(out, line, i);
  return { tokens: out.tokens, state: 0 };
}

// ── the cache ──

const SCANNERS: Record<Language, (line: string, state: number) => LineResult> = {
  yaml: yamlLine,
  json: (line) => jsonLine(line),
  markdown: markdownLine,
};

/** Tokenizes one line, scanning at most MAX_SCAN characters. */
export function tokenizeLine(lang: Language, line: string, state: number): LineResult {
  if (line.length <= MAX_SCAN) return SCANNERS[lang](line, state);
  const head = SCANNERS[lang](line.slice(0, MAX_SCAN), state);
  return { tokens: [...head.tokens, { t: '', v: line.slice(MAX_SCAN) }], state: head.state };
}

/**
 * Highlights a document line by line, reusing work: results are cached per
 * (state, line text), and `update` re-scans only from the first changed
 * line, with cache hits for every line whose text and starting state
 * haven't changed. The cache is dropped when it grows past a few times the
 * document's line count, so it can't grow without bound while typing.
 */
export class Highlighter {
  readonly lang: Language;
  private cache = new Map<number, Map<string, LineResult>>();
  private size = 0;
  lines: string[] = [];
  /** The state each line starts in. */
  private starts: number[] = [];
  private results: LineResult[] = [];

  constructor(lang: Language) {
    this.lang = lang;
  }

  private scan(line: string, state: number): LineResult {
    let m = this.cache.get(state);
    if (!m) this.cache.set(state, (m = new Map()));
    let r = m.get(line);
    if (!r) {
      r = tokenizeLine(this.lang, line, state);
      m.set(line, r);
      this.size++;
    }
    return r;
  }

  /** Takes the new text; returns the index of the first line that changed. */
  update(text: string): number {
    const next = text.split('\n');
    const prev = this.lines;
    let p = 0;
    const n = Math.min(prev.length, next.length);
    while (p < n && prev[p] === next[p]) p++;
    if (p === next.length && p === prev.length) return p;
    if (this.size > Math.max(4096, next.length * 4)) {
      this.cache.clear();
      this.size = 0;
    }
    this.lines = next;
    this.starts.length = next.length;
    this.results.length = next.length;
    let state = p > 0 ? this.results[p - 1]!.state : 0;
    for (let i = p; i < next.length; i++) {
      this.starts[i] = state;
      const r = this.scan(next[i]!, state);
      this.results[i] = r;
      state = r.state;
    }
    return p;
  }

  tokens(i: number): readonly Token[] {
    return this.results[i]?.tokens ?? [];
  }

  get lineCount(): number {
    return this.lines.length;
  }
}

/** All of a text's tokens, line by line: for tests and one-off use. */
export function tokenize(lang: Language, text: string): Token[][] {
  const h = new Highlighter(lang);
  h.update(text);
  return h.lines.map((_, i) => [...h.tokens(i)]);
}
