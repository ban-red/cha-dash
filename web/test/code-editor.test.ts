import { afterEach, describe, expect, it } from 'vitest';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import { defineComponent, h, nextTick, ref } from 'vue';
import UiCodeEditor from '../src/ui/CodeEditor.vue';
import UiField from '../src/ui/Field.vue';
import { Highlighter, MAX_SCAN, tokenize, type Language, type Token } from '../src/ui/code/tokenize';
import { backspace, indent, indentUnit, newline, outdent, type Edit } from '../src/ui/code/edit';
import { axeViolations } from './axe';

enableAutoUnmount(afterEach);
afterEach(() => {
  document.body.innerHTML = '';
});

/** The tokens of one line as "kind:text" pairs, plain text left out. */
function kinds(lang: Language, text: string, line = 0): string[] {
  return (tokenize(lang, text)[line] ?? []).filter((t) => t.t).map((t) => `${t.t}:${t.v}`);
}
const joined = (toks: readonly Token[]) => toks.map((t) => t.v).join('');

describe('tokenize: YAML', () => {
  it('keys, strings, numbers, literals, comments', () => {
    expect(kinds('yaml', 'image: "nginx:1.28" # pinned')).toEqual(['k:image', 'p::', 's:"nginx:1.28"', 'c:# pinned']);
    expect(kinds('yaml', 'replicas: 3')).toEqual(['k:replicas', 'p::', 'n:3']);
    expect(kinds('yaml', 'ratio: -1.5e3')).toEqual(['k:ratio', 'p::', 'n:-1.5e3']);
    expect(kinds('yaml', 'tty: true')).toEqual(['k:tty', 'p::', 'b:true']);
    expect(kinds('yaml', 'x: ~')).toEqual(['k:x', 'p::', 'b:~']);
    expect(kinds('yaml', "name: 'it''s'")).toEqual(['k:name', 'p::', "s:'it''s'"]);
    expect(kinds('yaml', '# only a comment')).toEqual(['c:# only a comment']);
    expect(kinds('yaml', 'url: http://a.example/#frag')).toEqual(['k:url', 'p::']);
  });

  it('list items, quoted keys, flow collections', () => {
    expect(kinds('yaml', '  - "8080:80"')).toEqual(['p:-', 's:"8080:80"']);
    expect(kinds('yaml', '- name: web')).toEqual(['p:-', 'k:name', 'p::']);
    expect(kinds('yaml', '"quoted key": 1')).toEqual(['k:"quoted key"', 'p::', 'n:1']);
    expect(kinds('yaml', 'ports: [80, 443]')).toEqual(['k:ports', 'p::', 'p:[', 'n:80', 'p:,', 'n:443', 'p:]']);
    expect(kinds('yaml', 'env: { A: 1 }')).toEqual(['k:env', 'p::', 'p:{', 'k:A', 'p::', 'n:1', 'p:}']);
  });

  it('anchors, aliases, tags, markers and interpolations', () => {
    expect(kinds('yaml', 'x-common: &common')).toEqual(['k:x-common', 'p::', 'a:&common']);
    expect(kinds('yaml', '<<: *common')).toEqual(['k:<<', 'p::', 'a:*common']);
    expect(kinds('yaml', 'n: !!str 1')).toEqual(['k:n', 'p::', 'a:!!str', 'n:1']);
    expect(kinds('yaml', '---')).toEqual(['m:---']);
    expect(kinds('yaml', '...')).toEqual(['m:...']);
    expect(kinds('yaml', 'pw: ${secret:db_password}')).toEqual(['k:pw', 'p::', 'v:${secret:db_password}']);
    expect(kinds('yaml', 'url: "http://${HOST}:8080"')).toEqual(['k:url', 'p::', 's:"http://', 'v:${HOST}', 's::8080"']);
    expect(kinds('yaml', 'cost: $${NOT}')).toEqual(['k:cost', 'p::']);
  });

  it('block scalars run until the indent drops', () => {
    const doc = 'command: |\n  echo ${A}\n\n  done\nnext: 1';
    const t = tokenize('yaml', doc);
    expect(t[0]!.filter((x) => x.t).map((x) => x.t)).toEqual(['k', 'p', 'p']);
    expect(t[1]!.map((x) => `${x.t}:${x.v}`)).toEqual(['s:  echo ', 'v:${A}']);
    expect(t[3]!.map((x) => x.t)).toEqual(['s']);
    expect(t[4]!.filter((x) => x.t).map((x) => `${x.t}:${x.v}`)).toEqual(['k:next', 'p::', 'n:1']);
    // `- |` owns lines indented past its dash.
    const seq = tokenize('yaml', '- >-\n  folded\n- b');
    expect(seq[1]!.map((x) => x.t)).toEqual(['s']);
    expect(seq[2]!.filter((x) => x.t).map((x) => x.t)).toEqual(['p']);
  });

  it('keeps every character: tokens join back to the line', () => {
    const doc = 'a: "x" # c\n  - &b [1, {c: d}]\nweird: :: : #\n"unterminated: x';
    const t = tokenize('yaml', doc);
    expect(t.map(joined)).toEqual(doc.split('\n'));
  });
});

describe('tokenize: JSON', () => {
  it('keys apart from string values, numbers, literals, punctuation', () => {
    expect(kinds('json', '  "name": "web", "n": -1.5e2, "ok": true, "x": null')).toEqual([
      'k:"name"', 'p::', 's:"web"', 'p:,', 'k:"n"', 'p::', 'n:-1.5e2', 'p:,', 'k:"ok"', 'p::', 'b:true', 'p:,', 'k:"x"', 'p::', 'b:null',
    ]);
    expect(kinds('json', '{"a" : [1, "b\\"c"]}')).toEqual(['p:{', 'k:"a"', 'p::', 'p:[', 'n:1', 'p:,', 's:"b\\"c"', 'p:]}']);
    const line = '{"a": [1, 2], "b": {"c": "d"}}';
    expect(tokenize('json', line).map(joined)).toEqual([line]);
  });
});

describe('tokenize: Markdown', () => {
  it('headings, lists, quotes, rules', () => {
    expect(kinds('markdown', '## Ports')).toEqual(['h:## Ports']);
    expect(kinds('markdown', '#hashtag')).toEqual([]);
    expect(kinds('markdown', '- item')).toEqual(['li:-']);
    expect(kinds('markdown', '12. item')).toEqual(['li:12.']);
    expect(kinds('markdown', '> - quoted')).toEqual(['li:>', 'li:-']);
    expect(kinds('markdown', '---')).toEqual(['p:---']);
  });

  it('emphasis, strong, code spans and links', () => {
    expect(kinds('markdown', 'a *b* and **c** and `d` and [e](http://f.example)')).toEqual(['e:*b*', 'st:**c**', 'code:`d`', 'l:[e](http://f.example)']);
    expect(kinds('markdown', 'snake_case_name stays plain')).toEqual([]);
    expect(kinds('markdown', '``a ` b``')).toEqual(['code:``a ` b``']);
    expect(kinds('markdown', '![alt](x.png)')).toEqual(['l:![alt](x.png)']);
  });

  it('fenced code holds until its closing fence', () => {
    const t = tokenize('markdown', '```yaml\nkey: *not*\n```\n*after*');
    expect(t.map((l) => l.map((x) => x.t))).toEqual([['m'], ['code'], ['m'], ['e']]);
    const tilde = tokenize('markdown', '~~~~\n```\n~~~~');
    expect(tilde.map((l) => l.map((x) => x.t))).toEqual([['m'], ['code'], ['m']]);
  });
});

describe('tokenize: cost', () => {
  it('stays linear on pathological lines', () => {
    const lines: [Language, string][] = [
      ['markdown', '`'.repeat(200_000)],
      ['markdown', '[' .repeat(100_000) + '](' + 'x'.repeat(1000)],
      ['markdown', '*a '.repeat(60_000)],
      ['markdown', '` x '.repeat(60_000)],
      ['yaml', 'k: ' + '"'.repeat(100_000)],
      ['yaml', 'a'.repeat(200_000) + ':'],
      ['yaml', '${'.repeat(100_000)],
      ['json', '['.repeat(200_000)],
      ['json', '"' + 'a\\'.repeat(100_000)],
    ];
    for (const [lang, line] of lines) {
      const t0 = performance.now();
      const [toks] = tokenize(lang, line);
      const ms = performance.now() - t0;
      expect(joined(toks!), `${lang} ${line.slice(0, 12)}`).toBe(line);
      expect(ms, `${lang} ${line.slice(0, 12)}`).toBeLessThan(150);
    }
  });

  it('scans only the first MAX_SCAN characters of a long line', () => {
    const line = '"k": ' + '1, '.repeat(MAX_SCAN);
    const [toks] = tokenize('json', line);
    expect(toks!.at(-1)).toEqual({ t: '', v: line.slice(MAX_SCAN) });
  });

  it('highlights a 256 KiB compose file quickly, and an edit re-scans almost nothing', () => {
    const block = 'services:\n  web:\n    image: "nginx:${TAG}" # pinned\n    ports: [80, 443]\n    command: |\n      echo hi\n    environment:\n      - A=1\n';
    let doc = '';
    for (let i = 0; doc.length < 256 * 1024; i++) doc += block.replace('web', `web${i}`);
    const h = new Highlighter('yaml');
    let t0 = performance.now();
    h.update(doc);
    const full = performance.now() - t0;
    expect(h.lineCount).toBe(doc.split('\n').length);
    expect(full).toBeLessThan(400);

    const lines = doc.split('\n');
    lines[5000] = lines[5000] + 'x';
    t0 = performance.now();
    expect(h.update(lines.join('\n'))).toBe(5000);
    const edit = performance.now() - t0;
    expect(edit).toBeLessThan(60);
    expect(h.tokens(5000).map((x) => x.v).join('')).toBe(lines[5000]);
  });

  it('re-scans lines whose starting state changed', () => {
    const h = new Highlighter('yaml');
    h.update('a: 1\nb: 2');
    expect(h.tokens(1).map((x) => x.t)).toContain('k');
    h.update('a: |\n b: 2');
    expect(h.tokens(1).map((x) => x.t)).toEqual(['s']);
  });
});

/** Applies an edit, returning the text with [ and ] marking the selection. */
function run(value: string, f: (v: string, s: number, e: number) => Edit | null): string | null {
  const s = value.indexOf('[');
  const e = value.indexOf(']') - 1;
  const v = value.replace('[', '').replace(']', '');
  const ed = f(v, s, e);
  if (!ed) return null;
  const out = v.slice(0, ed.from) + ed.text + v.slice(ed.to);
  return out.slice(0, ed.selStart) + '[' + out.slice(ed.selStart, ed.selEnd) + ']' + out.slice(ed.selEnd);
}

describe('editing keys', () => {
  it('picks the indent: spaces for YAML, tabs only where a file already uses them', () => {
    expect(indentUnit('a:\n\tb', 'yaml')).toBe('  ');
    expect(indentUnit('{\n\t"a": 1\n}', 'json')).toBe('\t');
    expect(indentUnit('{\n  "a": 1\n}', 'json')).toBe('  ');
    expect(indentUnit('# x\n\n- a', 'markdown')).toBe('  ');
  });

  it('Tab indents at the caret to the next stop, and every line of a selection', () => {
    expect(run('a:\n[]b', (v, s, e) => indent(v, s, e, '  '))).toBe('a:\n  []b');
    expect(run('a:\n [] b', (v, s, e) => indent(v, s, e, '  '))).toBe('a:\n  [] b');
    expect(run('x[yz]w', (v, s, e) => indent(v, s, e, '  '))).toBe('x []w');
    expect(run('a: 1\n[b: 2\n\nc: 3]', (v, s, e) => indent(v, s, e, '  '))).toBe('a: 1\n[  b: 2\n\n  c: 3]');
    expect(run('a: [1\nb: 2]\nc: 3', (v, s, e) => indent(v, s, e, '  '))).toBe('  a: [1\n  b: 2]\nc: 3');
    // A selection ending at a line's start leaves that line alone.
    expect(run('[a\n]b', (v, s, e) => indent(v, s, e, '\t'))).toBe('[\ta\n]b');
  });

  it('Shift+Tab outdents the caret line or the selection, and does nothing at column 0', () => {
    expect(run('a:\n    b[]', (v, s, e) => outdent(v, s, e, '  '))).toBe('a:\n  b[]');
    expect(run('   [a]', (v, s, e) => outdent(v, s, e, '  '))).toBe('  [a]');
    expect(run('  a: [1\n    b: 2]', (v, s, e) => outdent(v, s, e, '  '))).toBe('a: [1\n  b: 2]');
    expect(run(' [] a', (v, s, e) => outdent(v, s, e, '  '))).toBe('[] a'.replace('[] a', '[]a'));
    expect(run('\t\t[x]', (v, s, e) => outdent(v, s, e, '\t'))).toBe('\t[x]');
    expect(run('a[]', (v, s, e) => outdent(v, s, e, '  '))).toBeNull();
  });

  it('Enter keeps the indent, and adds a level after YAML key: and |, and JSON { [', () => {
    expect(run('  image: x[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBe('  image: x\n  []');
    expect(run('  web:[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBe('  web:\n    []');
    expect(run('  web: # the app[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBe('  web: # the app\n    []');
    expect(run('command: |-[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBe('command: |-\n  []');
    expect(run('- |[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBe('- |\n  []');
    expect(run('a: b|c[]', (v, s, e) => newline(v, s, e, 'yaml', '  '))).toBeNull();
    expect(run('{[]}', (v, s, e) => newline(v, s, e, 'json', '  '))).toBe('{\n  []\n}');
    expect(run('  "a": {[]', (v, s, e) => newline(v, s, e, 'json', '\t'))).toBe('  "a": {\n  \t[]');
    expect(run('  - item[]', (v, s, e) => newline(v, s, e, 'markdown', '  '))).toBe('  - item\n  []');
    expect(run('plain[]', (v, s, e) => newline(v, s, e, 'markdown', '  '))).toBeNull();
  });

  it('Backspace in leading spaces removes one level; elsewhere it is the browser’s', () => {
    expect(run('a:\n    []b', (v, s, e) => backspace(v, s, e, '  '))).toBe('a:\n  []b');
    expect(run('a:\n   []b', (v, s, e) => backspace(v, s, e, '  '))).toBeNull(); // one space: native
    expect(run('a: []b', (v, s, e) => backspace(v, s, e, '  '))).toBeNull();
    expect(run('  [ ]b', (v, s, e) => backspace(v, s, e, '  '))).toBeNull();
  });
});

function host(lang: Language, initial: string, props: Record<string, unknown> = {}) {
  const value = ref(initial);
  const Host = defineComponent({
    setup: () => () =>
      h(UiField, { label: 'Compose file', help: 'The file.' }, {
        default: ({ control }: { control: Record<string, unknown> }) =>
          h(UiCodeEditor, { ...control, ...props, language: lang, modelValue: value.value, 'onUpdate:modelValue': (v: string) => (value.value = v) }),
      }),
  });
  const w = mount(Host, { attachTo: document.body });
  return { w, value, ta: () => w.get('textarea').element as HTMLTextAreaElement };
}

async function key(el: HTMLTextAreaElement, k: string, init: KeyboardEventInit = {}): Promise<KeyboardEvent> {
  const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  await nextTick();
  return e;
}

describe('UiCodeEditor', () => {
  it('is a labelled textarea with v-model, highlighting and line numbers', async () => {
    const { w, value, ta } = host('yaml', 'services:\n  web:\n    image: nginx');
    const label = w.get('label');
    expect(label.attributes('for')).toBe(ta().id);
    expect(ta().value).toBe('services:\n  web:\n    image: nginx');
    expect(w.findAll('.ce-gutter span').map((s) => s.text())).toEqual(['1', '2', '3']);
    expect(w.findAll('.ce-hl .t-k').map((s) => s.text())).toEqual(['services', 'web', 'image']);
    expect(w.get('.ce-hl').attributes('aria-hidden')).toBe('true');
    // Help from the field and the editor's keys both describe it.
    const described = ta().getAttribute('aria-describedby')!.split(' ');
    expect(described).toHaveLength(2);
    expect(document.getElementById(described[1]!)!.textContent).toContain('Esc then Tab');

    await w.get('textarea').setValue('a: 1\nb: 2\nc: 3\nd: 4');
    expect(value.value).toBe('a: 1\nb: 2\nc: 3\nd: 4');
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await nextTick();
    expect(w.findAll('.ce-gutter span')).toHaveLength(4);

    value.value = 'x: y';
    await nextTick();
    expect(ta().value).toBe('x: y');
    expect(w.findAll('.ce-hl .t-k').map((s) => s.text())).toEqual(['x']);
    expect(await axeViolations(document.body, ['region'])).toEqual([]);
  });

  it('Tab and Shift+Tab indent and outdent the selected lines through one input', async () => {
    const { value, ta } = host('yaml', 'a: 1\nb: 2\nc: 3');
    const el = ta();
    el.focus();
    el.setSelectionRange(0, 9);
    const e = await key(el, 'Tab');
    expect(e.defaultPrevented).toBe(true);
    expect(value.value).toBe('  a: 1\n  b: 2\nc: 3');
    expect([el.selectionStart, el.selectionEnd]).toEqual([0, 13]);
    await key(el, 'Tab', { shiftKey: true });
    expect(value.value).toBe('a: 1\nb: 2\nc: 3');
  });

  it('Enter keeps the indent, Backspace removes a level', async () => {
    const { value, ta } = host('yaml', 'services:\n  web:');
    const el = ta();
    el.focus();
    el.setSelectionRange(16, 16);
    expect((await key(el, 'Enter')).defaultPrevented).toBe(true);
    expect(value.value).toBe('services:\n  web:\n    ');
    expect(el.selectionStart).toBe(21);
    await key(el, 'Backspace');
    expect(value.value).toBe('services:\n  web:\n  ');
  });

  it('never traps the keyboard: Esc then Tab, or Ctrl+M, lets Tab move focus', async () => {
    const { w, value, ta } = host('json', '{}');
    const el = ta();
    el.focus();
    await key(el, 'Escape');
    expect(w.get('.ce-keys').text()).toBe('Press Tab to move on.');
    const leave = await key(el, 'Tab');
    expect(leave.defaultPrevented).toBe(false);
    expect(value.value).toBe('{}');
    // The next Tab indents again.
    expect((await key(el, 'Tab')).defaultPrevented).toBe(true);

    await key(el, 'm', { ctrlKey: true });
    expect(w.get('.ce-keys').text()).toContain('Tab moves focus');
    expect((await key(el, 'Tab')).defaultPrevented).toBe(false);
    await key(el, 'm', { ctrlKey: true });
    expect((await key(el, 'Tab')).defaultPrevented).toBe(true);
  });

  it('read-only: no key handling, no help, still selectable', async () => {
    const { w, value, ta } = host('markdown', '# Notes', { readonly: true });
    const el = ta();
    expect(el.readOnly).toBe(true);
    expect(w.find('.ce-keys').exists()).toBe(false);
    expect((await key(el, 'Tab')).defaultPrevented).toBe(false);
    expect(value.value).toBe('# Notes');
    expect(w.get('.ce-hl .t-h').text()).toBe('# Notes');
  });

  it('marks gutter lines and passes attributes through to the textarea', async () => {
    const { w, ta } = host('yaml', 'a: 1\nb: [', { marks: { 2: 'e' }, placeholder: 'key: value', 'aria-invalid': true });
    expect(w.get('.ce-gutter span.e').text()).toBe('2');
    expect(ta().getAttribute('placeholder')).toBe('key: value');
    expect(w.get('.ce').classes()).toContain('ce-bad');
  });

  it('renders only a window of lines for a big file, and moves it on scroll', async () => {
    const doc = Array.from({ length: 5000 }, (_, i) => `k${i}: ${i}`).join('\n');
    const { w, ta } = host('yaml', doc);
    const rendered = w.findAll('.ce-hl .ce-l').length;
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThan(200);
    const el = ta();
    el.scrollTop = 20 * 3000;
    el.dispatchEvent(new Event('scroll'));
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    await nextTick();
    const firstKey = w.get('.ce-hl .t-k').text();
    // The window moved down with the scroll and is still small.
    expect(Number(firstKey.slice(1))).toBeGreaterThan(1000);
    expect(w.findAll('.ce-hl .ce-l').length).toBeLessThan(200);
    expect(w.findAll('.ce-gutter span')[0]!.text()).toBe(String(Number(firstKey.slice(1)) + 1));
  });

  it('revealLine selects a line', async () => {
    const { w, ta } = host('yaml', 'a: 1\nbb: 2\nc: 3');
    (w.findComponent(UiCodeEditor).vm as unknown as { revealLine(n: number): void }).revealLine(2);
    expect([ta().selectionStart, ta().selectionEnd]).toEqual([5, 10]);
    expect(document.activeElement).toBe(ta());
  });
});

describe('UiCodeEditor stays out of the first-paint chunk', () => {
  it('is not reachable from main.ts through static imports', async () => {
    const { readFileSync, existsSync } = await import('node:fs');
    const { dirname, resolve } = await import('node:path');
    const src = resolve(import.meta.dirname, '../src');
    const STATIC = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g;
    const seen = new Set<string>();
    const queue = [resolve(src, 'main.ts')];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(STATIC)) {
        const spec = m[1]!;
        if (!spec.startsWith('.')) continue;
        const base = resolve(dirname(file), spec);
        const hit = [base, `${base}.ts`, `${base}/index.ts`].find((p) => existsSync(p) && /\.(ts|vue)$/.test(p));
        if (hit) queue.push(hit);
      }
    }
    // The walk works: it reaches the shell and the primitives it uses.
    expect([...seen].some((f) => f.endsWith('App.vue'))).toBe(true);
    expect([...seen].some((f) => /ui[\\/]Button\.vue$/.test(f))).toBe(true);
    expect([...seen].filter((f) => /ui[\\/](CodeEditor\.vue|code[\\/])/.test(f))).toEqual([]);
  });
});
