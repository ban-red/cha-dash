<script setup lang="ts">
/**
 * A code editor for YAML, JSON and Markdown, with no editor library: a
 * transparent <textarea> laid exactly over a <pre aria-hidden="true"> that
 * shows the highlighted text. The textarea is the real control, so labels,
 * IME, undo, selection, spellcheck and mobile keyboards are the browser's.
 *
 *   <UiField label="Spec YAML" v-slot="{ control }">
 *     <UiCodeEditor v-bind="control" v-model="yaml" language="yaml" />
 *   </UiField>
 *
 * Keys: Tab indents (two spaces; a tab in a JSON or Markdown file that
 * already uses them), Shift+Tab outdents, both on every line of a
 * selection; Enter keeps the indent and adds one after a YAML `key:` or `|`
 * and a JSON `{` or `[`; Backspace in leading spaces removes one level.
 * Every edit is one `insertText`, so native undo keeps working. Ctrl+M
 * makes Tab move focus (and back), and Esc then Tab leaves once: the help
 * line under the editor says so (WCAG 2.1.2). That first Esc belongs to the
 * editor: it goes no further, so it can't close Settings or a dialog
 * around it (listeners on the editor itself still see it). A second Esc,
 * or any Esc while Tab already moves focus or the editor is read-only,
 * reaches the parent's listeners as usual.
 *
 * Cheap on big files: each line is tokenized once per (state, text) and
 * cached (code/tokenize.ts), typing re-highlights once per animation frame,
 * and only the visible lines (plus some overscan) are rendered, in the
 * highlight layer and the gutter alike.
 *
 * Attributes (`id`, `aria-*`, `placeholder`, `disabled`, listeners, and
 * `class` and `style` too) fall through to the textarea, so vue-tsc types
 * them against it. The textarea sets the height: `rows`, or a
 * `--ce-height` from the class you pass. Exposes `revealLine(n)`, `focus()`
 * and `el`.
 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useAttrs, useId, useTemplateRef, watch } from 'vue';
import { Highlighter, type Language, type Token } from './code/tokenize';
import { backspace, indent, indentUnit, newline, outdent, type Edit } from './code/edit';
import './code-editor.css';

defineOptions({ inheritAttrs: false });

const model = defineModel<string>({ required: true });
const {
  language,
  readonly = false,
  lineNumbers = true,
  marks,
  rows = 10,
} = defineProps<{
  language: Language;
  readonly?: boolean;
  /** Show the line-number gutter. */
  lineNumbers?: boolean;
  /** Gutter marks by 1-based line: `e` an error, `w` a warning. */
  marks?: Readonly<Record<number, 'e' | 'w'>> | undefined;
  /** Height in lines, unless `--ce-height` sets it. */
  rows?: number;
}>();

const attrs = useAttrs();
const uid = useId();
const helpId = `${uid}-keys`;
const ta = useTemplateRef<HTMLTextAreaElement>('ta');
const win = useTemplateRef<HTMLElement>('win');
const gwin = useTemplateRef<HTMLElement>('gwin');

const OVERSCAN = 20;
/** Lines rendered when the viewport can't be measured (not laid out yet, tests). */
const FALLBACK_VIEW = 40;

let hl = new Highlighter(language);
const version = ref(0);
const first = ref(0);
const last = ref(0);
let lh = 20;
let viewH = 0;
let frame = 0;
let typed = false;

const disabled = computed(() => attrs.disabled !== undefined && attrs.disabled !== false);
const editable = computed(() => !readonly && !disabled.value);
const tabMoves = ref(false);
const escaped = ref(false);

const lineCount = computed(() => (version.value, hl.lineCount));
const digits = computed(() => Math.max(2, String(lineCount.value).length));

/** The rendered window: line indexes and their tokens. */
const view = shallowRef<{ i: number; toks: readonly Token[] }[]>([]);
function rebuild(): void {
  const out: { i: number; toks: readonly Token[] }[] = [];
  for (let i = first.value; i < last.value; i++) out.push({ i, toks: hl.tokens(i) });
  view.value = out;
}

function measure(): void {
  const el = ta.value;
  if (!el) return;
  const cs = getComputedStyle(el);
  const size = parseFloat(cs.fontSize) || 12.5;
  const line = parseFloat(cs.lineHeight);
  lh = cs.lineHeight.endsWith('px') && line > 0 ? line : line > 0 ? line * size : size * 1.6;
  viewH = el.clientHeight;
}

/** Moves the layers to the textarea's scroll, and widens the window when it falls short. */
function place(force = false): void {
  const el = ta.value;
  const st = el?.scrollTop ?? 0;
  const sl = el?.scrollLeft ?? 0;
  const n = hl.lineCount;
  const top = Math.floor(st / lh);
  const visible = viewH > 0 ? Math.ceil(viewH / lh) + 1 : FALLBACK_VIEW;
  const bottom = Math.min(n, top + visible);
  if (force || top < first.value || bottom > last.value || last.value > n) {
    first.value = Math.max(0, top - OVERSCAN);
    last.value = Math.min(n, bottom + OVERSCAN);
    rebuild();
  }
  const y = first.value * lh - st;
  if (win.value) win.value.style.transform = `translate(${-sl}px, ${y}px)`;
  if (gwin.value) gwin.value.style.transform = `translateY(${y}px)`;
}

function highlight(): void {
  const changed = hl.update(model.value);
  version.value++;
  place(changed < last.value);
}

const raf: (f: () => void) => number =
  typeof requestAnimationFrame === 'function' ? (f) => requestAnimationFrame(f) : (f) => setTimeout(f, 16) as unknown as number;
const caf: (id: number) => void = typeof cancelAnimationFrame === 'function' ? (id) => cancelAnimationFrame(id) : (id) => clearTimeout(id);

function schedule(): void {
  if (frame) return;
  frame = raf(() => {
    frame = 0;
    highlight();
  });
}

// Typing re-highlights once a frame; a value set from outside (a load, a
// reset) highlights before the next render.
watch(model, () => {
  if (typed) {
    typed = false;
    schedule();
  } else {
    if (frame) caf(frame);
    frame = 0;
    highlight();
  }
});
watch(
  () => language,
  (l) => {
    hl = new Highlighter(l);
    highlight();
  },
);
highlight();

function onInput(e: Event): void {
  typed = true;
  model.value = (e.target as HTMLTextAreaElement).value;
}

/** Browsers fire scroll at most once a frame, in the frame's own steps: follow it there, without waiting a frame. */
function onScroll(): void {
  place();
}

/** Applies one replacement as a single native edit, so undo has it; sets the value directly where the browser won't. */
function apply(ed: Edit): void {
  const el = ta.value;
  if (!el) return;
  const expected = el.value.slice(0, ed.from) + ed.text + el.value.slice(ed.to);
  el.setSelectionRange(ed.from, ed.to);
  try {
    if (typeof document.execCommand === 'function') document.execCommand(ed.text ? 'insertText' : 'delete', false, ed.text);
  } catch {
    // Fall through to setting the value.
  }
  if (el.value !== expected) {
    el.value = expected;
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(ed.selStart, ed.selEnd);
}

function onKeydown(e: KeyboardEvent): void {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Escape') {
    // Only the Esc that arms "Press Tab to move on" stays here.
    if (editable.value && !tabMoves.value && !escaped.value) {
      e.preventDefault();
      e.stopPropagation();
    }
    escaped.value = true;
    return;
  }
  if (e.key === 'Shift') return;
  const leave = escaped.value;
  escaped.value = false;
  if ((e.key === 'm' || e.key === 'M') && e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    tabMoves.value = !tabMoves.value;
    return;
  }
  const el = ta.value;
  if (!el || !editable.value || e.ctrlKey || e.metaKey || e.altKey) return;
  const v = el.value;
  const s = el.selectionStart;
  const end = el.selectionEnd;
  let ed: Edit | null = null;
  if (e.key === 'Tab') {
    if (leave || tabMoves.value) return; // the browser moves focus
    e.preventDefault();
    const unit = indentUnit(v, language);
    ed = e.shiftKey ? outdent(v, s, end, unit) : indent(v, s, end, unit);
  } else if (e.key === 'Enter' && !e.shiftKey) {
    ed = newline(v, s, end, language, indentUnit(v, language));
  } else if (e.key === 'Backspace' && !e.shiftKey) {
    ed = backspace(v, s, end, indentUnit(v, language));
  }
  if (ed) {
    e.preventDefault();
    apply(ed);
  }
}

/** Put the caret on a line (1-based), select it, and scroll it into view. */
function revealLine(line: number): void {
  const el = ta.value;
  if (!el) return;
  const lines = hl.lines;
  const n = Math.min(Math.max(1, line), lines.length);
  let start = 0;
  for (let i = 0; i < n - 1; i++) start += (lines[i]?.length ?? 0) + 1;
  el.focus();
  el.setSelectionRange(start, start + (lines[n - 1]?.length ?? 0));
  el.scrollTop = Math.max(0, (n - 3) * lh);
  place();
}

let ro: ResizeObserver | undefined;
onMounted(() => {
  measure();
  place(true);
  if (typeof ResizeObserver === 'function' && ta.value) {
    ro = new ResizeObserver(() => {
      measure();
      place(true);
    });
    ro.observe(ta.value);
  }
});
onBeforeUnmount(() => {
  ro?.disconnect();
  if (frame) caf(frame);
});

const describedBy = computed(() => [attrs['aria-describedby'], editable.value ? helpId : undefined].filter(Boolean).join(' ') || undefined);

defineExpose({
  revealLine,
  focus: () => ta.value?.focus(),
  get el() {
    return ta.value;
  },
});
</script>

<template>
  <div
    :class="['ce', { 'ce-nums': lineNumbers, 'ce-ro': !editable, 'ce-bad': attrs['aria-invalid'] === true || attrs['aria-invalid'] === 'true' }]"
    :style="{ '--ce-rows': rows, '--ce-digits': digits }"
  >
    <div class="ce-box">
      <div v-if="lineNumbers" class="ce-gutter" aria-hidden="true">
        <div ref="gwin" class="ce-win">
          <span v-for="l in view" :key="l.i" :class="marks?.[l.i + 1]">{{ l.i + 1 }}</span>
        </div>
      </div>
      <div class="ce-body">
        <pre class="ce-hl" aria-hidden="true"><code ref="win" class="ce-win"><span v-for="l in view" :key="l.i" class="ce-l"><template v-if="l.toks.length"><span v-for="(t, j) in l.toks" :key="j" :class="t.t ? `t-${t.t}` : undefined">{{ t.v }}</span></template><template v-else>{{ ' ' }}</template></span></code></pre>
        <textarea
          ref="ta"
          v-bind="$attrs"
          class="ce-ta"
          :value="model"
          :readonly="readonly || undefined"
          :aria-describedby="describedBy"
          spellcheck="false"
          autocapitalize="off"
          autocomplete="off"
          autocorrect="off"
          wrap="off"
          @input="onInput"
          @scroll="onScroll"
          @keydown="onKeydown"
          @blur="escaped = false"
          @mousedown="escaped = false"
        ></textarea>
      </div>
    </div>
    <p v-if="editable" :id="helpId" class="ce-keys" aria-live="polite">
      <template v-if="tabMoves">Tab moves focus. <kbd>Ctrl</kbd>+<kbd>M</kbd> to indent with Tab again.</template>
      <template v-else-if="escaped">Press Tab to move on.</template>
      <template v-else>Tab indents, Shift+Tab outdents. To move on with the keyboard: <kbd>Ctrl</kbd>+<kbd>M</kbd>, or Esc then Tab.</template>
    </p>
  </div>
</template>
