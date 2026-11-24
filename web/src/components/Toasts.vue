<script lang="ts">
import { ref } from 'vue';

/** Toasts mounted inside a modal sheet (`inside`): while there is one, the page's own stays empty. */
const hosted = ref(0);
</script>

<script setup lang="ts">
/**
 * Toasts, politely announced. A toast can carry one button: Undo after a T1
 * action (for its 10 s), or "Open its settings" when an action is
 * unavailable until a credential is added.
 *
 * Reaching the button by keyboard:
 * - A modal sheet (Settings) mounts its own `<Toasts inside />` at the end
 *   of its panel, and the page's copy steps aside while it's there. The
 *   toasts are then inside the aria-modal dialog: announced, and the last
 *   stops of its Tab cycle (Shift+Tab from the top reaches them).
 * - Alt+N (Option+N on a Mac) moves focus to the newest toast's button from
 *   anywhere, while one has a button. On a Mac it leaves text fields alone:
 *   Option+N there types ñ. Screen readers hear the hint with the
 *   toast. When the toast goes (its button, or ×), focus returns to where it
 *   was.
 * - A toast stays while focus is in it or the pointer is over it, past its
 *   time (WCAG 2.2.1), and goes once both have left.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, useTemplateRef } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { useUi, type Toast } from '../stores/ui';
import UiButton from '../ui/Button.vue';
import UiCloseButton from '../ui/CloseButton.vue';

const { inside = false } = defineProps<{
  /** Rendered inside a modal sheet's panel, so it is part of that dialog. */
  inside?: boolean;
}>();

const ui = useUi();
const region = useTemplateRef<HTMLElement>('region');

const active = computed(() => inside || hosted.value === 0);

/** Toasts kept past their time: why each is held (focus, hover). */
const held = reactive(new Map<number, { toast: Toast; why: Set<'focus' | 'hover'> }>());

const list = computed(() => {
  const now = ui.state.toasts;
  const ids = new Set(now.map((t) => t.id));
  const kept = [...held.values()].map((h) => h.toast).filter((t) => !ids.has(t.id));
  return kept.length ? [...now, ...kept].sort((a, b) => a.id - b.id) : now;
});

function hold(t: Toast, why: 'focus' | 'hover'): void {
  const h = held.get(t.id);
  if (h) h.why.add(why);
  else held.set(t.id, { toast: t, why: new Set([why]) });
}

function release(t: Toast, why: 'focus' | 'hover'): void {
  const h = held.get(t.id);
  if (!h) return;
  h.why.delete(why);
  if (!h.why.size) held.delete(t.id);
}

function onFocusOut(t: Toast, e: FocusEvent): void {
  const into = e.relatedTarget as Node | null;
  if (into && (e.currentTarget as HTMLElement).contains(into)) return;
  release(t, 'focus');
}

/** Where focus was before it came into the toasts: it goes back there when the toast closes. */
let returnTo: HTMLElement | null = null;

function onRegionFocusIn(e: FocusEvent): void {
  const from = e.relatedTarget;
  if (from instanceof HTMLElement && !region.value?.contains(from)) returnTo = from;
}

async function close(t: Toast): Promise<void> {
  const hadFocus = region.value?.contains(document.activeElement) ?? false;
  held.delete(t.id);
  ui.dismiss(t.id);
  if (!hadFocus) return;
  await nextTick();
  const to = returnTo?.isConnected ? returnTo : region.value?.closest<HTMLElement>('[role="dialog"]');
  returnTo = null;
  to?.focus({ preventScroll: true });
}

function run(t: Toast): void {
  void close(t);
  t.action?.run();
}

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent || '');
const KEY_HINT = IS_MAC ? 'Option+N' : 'Alt+N';

/** A field you type in. On a Mac, Option+N there is the dead key for ñ, so it stays the field's. */
function typingIn(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  if (t.isContentEditable || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return true;
  return t instanceof HTMLInputElement && !['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image'].includes(t.type);
}

function onKey(e: KeyboardEvent): void {
  if (!active.value || e.defaultPrevented || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.code !== 'KeyN') return;
  if (IS_MAC && (typingIn(e.target) || e.key === 'Dead')) return;
  const buttons = region.value?.querySelectorAll<HTMLElement>('.toast-act');
  const last = buttons?.[buttons.length - 1];
  if (!last) return;
  e.preventDefault();
  if (document.activeElement instanceof HTMLElement && !region.value?.contains(document.activeElement)) returnTo = document.activeElement;
  last.focus();
}

onMounted(() => document.addEventListener('keydown', onKey));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));

if (inside) {
  hosted.value++;
  onBeforeUnmount(() => hosted.value--);
}
</script>

<template>
  <div v-if="active" ref="region" class="toasts" role="status" aria-live="polite" @focusin="onRegionFocusIn">
    <TransitionGroup name="toast">
      <div
        v-for="t in list"
        :key="t.id"
        class="toast glass"
        @focusin="hold(t, 'focus')"
        @focusout="onFocusOut(t, $event)"
        @mouseenter="hold(t, 'hover')"
        @mouseleave="release(t, 'hover')"
      >
        <Glyph :kind="t.tone === 'error' ? 'attn' : 'check'" />
        <span>{{ t.text }}<span v-if="t.action" class="sr"> {{ KEY_HINT }} reaches {{ t.action.label }}.</span></span>
        <UiButton v-if="t.action" size="sm" class="toast-act" aria-keyshortcuts="Alt+N" @click="run(t)">{{ t.action.label }}</UiButton>
        <UiCloseButton label="Dismiss" @click="close(t)" />
      </div>
    </TransitionGroup>
  </div>
</template>

<style>
.toast-enter-active,
.toast-leave-active,
.toast-move {
  transition:
    opacity var(--motion-fade-duration) var(--motion-fade-easing),
    transform var(--motion-lift-duration) var(--motion-lift-easing);
}
.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(12px);
}
.toast .toast-act {
  flex: none;
  margin-left: var(--space-2);
}
</style>
