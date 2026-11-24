<script setup lang="ts">
/**
 * Settings → Security → Security level: how much security findings (a socket
 * proxy that's too broad, secrets in container labels, credentials over plain
 * http) interrupt you. The hub keeps it (`GET`/`PUT /api/settings/security`)
 * and re-publishes every open finding when it changes, so the Inbox, the
 * Briefing and Needs attention follow at once over the realtime feed.
 *
 * A native radio group: arrows move between the levels, and Save sends the
 * one picked, so arrowing through them never saves (WCAG 3.2.2). A failed
 * save puts the choice back and says why. Save is aria-disabled rather than
 * disabled while it works, so it keeps focus.
 *
 * Above it go the hub's deployment notes, such as a reverse proxy it doesn't
 * trust (internal/httpx/proxycheck.go). They clear when the hub restarts.
 */
import { onMounted, ref, useId } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { api } from '../lib/api';
import { useLeaveGuard } from '../lib/leave';
import { errorWords } from '../stores/integrations';
import { useUi } from '../stores/ui';
import UiButton from '../ui/Button.vue';

export interface SecurityLevelInfo {
  id: string;
  label: string;
  description: string;
  default?: boolean;
}
export interface SecurityNote {
  code: string;
  message: string;
}
export interface SecurityView {
  posture: string;
  levels: SecurityLevelInfo[];
  notes?: SecurityNote[];
}

const ui = useUi();
const name = useId();
const view = ref<SecurityView | null>(null);
const status = ref<'loading' | 'ready' | 'error'>('loading');
const loadError = ref('');
/** The level picked, saved or not. */
const choice = ref('');
const saving = ref(false);
const saveError = ref('');

async function load(): Promise<void> {
  try {
    view.value = await api<SecurityView>('/api/settings/security');
    choice.value = view.value?.posture ?? '';
    status.value = 'ready';
  } catch (err) {
    status.value = 'error';
    loadError.value = errorWords(err, 'The security level couldn’t be loaded.');
  }
}

/** Save the picked level. Resolves whether it's saved (or was already). */
async function save(): Promise<boolean> {
  const v = view.value;
  const level = v?.levels.find((l) => l.id === choice.value);
  if (!v || !level || v.posture === level.id) return true;
  if (saving.value) return false;
  saving.value = true;
  saveError.value = '';
  try {
    const res = await api<SecurityView>('/api/settings/security', { method: 'PUT', body: { posture: level.id } });
    view.value = res ?? { ...v, posture: level.id };
    choice.value = view.value.posture;
    ui.toast(`Security level: ${level.label.split(' · ')[0]}.`);
    return true;
  } catch (err) {
    choice.value = v.posture;
    saveError.value = errorWords(err, 'The security level wasn’t changed.');
    return false;
  } finally {
    saving.value = false;
  }
}

useLeaveGuard({ when: () => status.value === 'ready' && !!view.value && choice.value !== view.value.posture, what: () => 'The security level', save });

onMounted(load);
</script>

<template>
  <section class="st-section" aria-labelledby="sl-h">
    <header><h3 id="sl-h">Security level</h3></header>
    <p class="st-lede">
      How much security findings interrupt you. At any level they’re listed in the Inbox; above Relaxed, the serious ones also need you in the Briefing and Needs
      attention.
    </p>
    <div v-for="n in view?.notes ?? []" :key="n.code" class="st-note attn" role="note" :data-code="n.code"><Glyph kind="attn" /><span>{{ n.message }}</span></div>
    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'error'" class="st-note bad" role="alert"><Glyph kind="down" /><span>{{ loadError }}</span></div>
    <fieldset v-else-if="view" class="sl-group" :aria-busy="saving">
      <legend class="sr">Security level</legend>
      <label v-for="l in view.levels" :key="l.id" :class="['sl-card', { on: choice === l.id }]">
        <input type="radio" :name="name" :value="l.id" :checked="choice === l.id" :disabled="saving" :aria-describedby="`${name}-${l.id}`" @change="choice = l.id" />
        <span class="sl-text">
          <span class="sl-label">{{ l.label }}<span v-if="l.default" class="chip">default</span></span>
          <span :id="`${name}-${l.id}`" class="sl-desc">{{ l.description }}</span>
        </span>
      </label>
    </fieldset>
    <div v-if="status === 'ready' && view" class="st-acts">
      <UiButton size="sm" aria-label="Save security level" :aria-disabled="choice === view.posture || saving ? 'true' : undefined" :aria-busy="saving || undefined" @click="save">
        Save
      </UiButton>
    </div>
    <p v-if="saveError" class="err" role="alert">{{ saveError }}</p>
  </section>
</template>

<style>
.sl-group {
  display: grid;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
.sl-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  align-items: start;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-4);
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-lg);
  background: var(--surface);
  color: var(--text);
  cursor: pointer;
  transition: background-color var(--motion-press-duration) var(--motion-press-easing);
}
.sl-card:hover {
  background: var(--surface-hover);
}
.sl-card.on {
  border-color: var(--text-3);
}
.sl-card:has(input:focus-visible) {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.sl-card input {
  width: 16px;
  height: 16px;
  margin: 2px 0 0;
  accent-color: var(--text);
}
.sl-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}
.sl-label {
  font: var(--weight-medium) var(--type-callout) / 1.3 var(--font-ui);
}
.sl-label .chip {
  margin-left: 6px;
  vertical-align: 1px;
}
.sl-desc {
  font-size: var(--type-small);
  line-height: var(--leading-relaxed);
  color: var(--text-2);
}
</style>
