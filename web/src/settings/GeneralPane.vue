<script setup lang="ts">
/**
 * Settings → Preferences: browser-local options available to every role.
 */
import { computed, useId } from 'vue';
import AppearancePane from './AppearancePane.vue';
import { setTimeFormat, timeFormat, hhmm, type TimeFormat } from '../lib/format';
import { navigate, settingsPath, view } from '../lib/router';

const name = useId();
const TABS = [
  { id: '', label: 'General' },
  { id: 'appearance', label: 'Appearance' },
] as const;
const tab = computed(() => view.value.name === 'settings' && view.value.id === 'appearance' ? 'appearance' : '');
const OPTIONS: { id: TimeFormat; label: string; sample: string }[] = [
  { id: '24h', label: '24-hour', sample: '14:05' },
  { id: '12h', label: '12-hour', sample: '2:05 pm' },
];
const now = new Date();

function go(id: string): void {
  navigate(settingsPath('general', id), { replace: true });
}
</script>

<template>
  <nav class="seg general-tabs" aria-label="Preferences">
    <a
      v-for="item in TABS"
      :key="item.id"
      :href="settingsPath('general', item.id)"
      :aria-current="tab === item.id ? 'page' : undefined"
      @click.prevent="go(item.id)"
    >{{ item.label }}</a>
  </nav>
  <AppearancePane v-if="tab === 'appearance'" />
  <section v-else class="st-section gen-time" aria-labelledby="gen-time-h">
    <header><h3 id="gen-time-h">Time format</h3></header>
    <p class="st-lede">Applies to every time on this device. Now: {{ hhmm(now) }}.</p>
    <div class="choice-row" role="radiogroup" aria-labelledby="gen-time-h">
      <label v-for="o in OPTIONS" :key="o.id">
        <input type="radio" :name="name" :value="o.id" :checked="timeFormat === o.id" @change="setTimeFormat(o.id)" />
        {{ o.label }}<span class="gen-sample">{{ o.sample }}</span>
      </label>
    </div>
  </section>
</template>

<style scoped>
.general-tabs {
  flex-wrap: wrap;
  width: fit-content;
  margin-bottom: var(--space-6);
}
.general-tabs a {
  display: grid;
  place-items: center;
  min-height: var(--target-min);
  padding: var(--space-1) var(--space-4);
  border-radius: var(--radius-md);
  font-weight: var(--weight-medium);
  color: var(--text-2);
  text-decoration: none;
}
.general-tabs a[aria-current='page'] {
  background: var(--surface);
  color: var(--text);
  box-shadow: 0 0 0 var(--hairline) var(--line-2);
}
.gen-time .choice-row label {
  gap: var(--space-2);
  white-space: nowrap;
}
.gen-sample {
  font-family: var(--font-num);
  font-size: var(--type-small);
  font-variant-numeric: tabular-nums;
  color: var(--text-3, var(--text-2));
}
</style>
