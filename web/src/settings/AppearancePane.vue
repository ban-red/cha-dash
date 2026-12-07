<script setup lang="ts">
import { useId } from 'vue';
import ThemePreview from '../components/ThemePreview.vue';
import {
  boardDensity, currentTheme, setBoardDensity, setTextSize, setTheme, textSize, THEMES,
  type BoardDensity, type TextSize,
} from '../lib/theme';

const uid = useId();
const SIZES: { id: TextSize; label: string }[] = [
  { id: 'default', label: 'Default' },
  { id: 'large', label: 'Large' },
  { id: 'larger', label: 'Extra large' },
];
const DENSITIES: { id: BoardDensity; label: string }[] = [
  { id: 'comfortable', label: 'Comfortable' },
  { id: 'compact', label: 'Compact' },
];
</script>

<template>
  <section class="st-section" :aria-labelledby="`${uid}-theme`">
    <header><h3 :id="`${uid}-theme`">Theme</h3></header>
    <p class="st-lede">Changes apply immediately and are saved in this browser.</p>
    <div class="appearance-themes" role="radiogroup" :aria-labelledby="`${uid}-theme`">
      <label v-for="theme in THEMES" :key="theme.id" class="appearance-theme">
        <ThemePreview :theme="theme" />
        <span>
          <input type="radio" :name="`${uid}-theme-choice`" :value="theme.id" :checked="currentTheme === theme.id" @change="setTheme(theme.id)" />
          {{ theme.name }}
        </span>
      </label>
    </div>
  </section>

  <section class="st-section" :aria-labelledby="`${uid}-size`">
    <header><h3 :id="`${uid}-size`">Text size</h3></header>
    <div class="choice-row appearance-choices" role="radiogroup" :aria-labelledby="`${uid}-size`">
      <label v-for="size in SIZES" :key="size.id">
        <input type="radio" :name="`${uid}-size-choice`" :value="size.id" :checked="textSize === size.id" @change="setTextSize(size.id)" />
        {{ size.label }}
      </label>
    </div>
  </section>

  <section class="st-section" :aria-labelledby="`${uid}-spacing`">
    <header><h3 :id="`${uid}-spacing`">Board spacing</h3></header>
    <p class="st-lede" :id="`${uid}-spacing-help`">Compact uses smaller gaps and less padding on the board.</p>
    <div class="choice-row appearance-choices" role="radiogroup" :aria-labelledby="`${uid}-spacing`" :aria-describedby="`${uid}-spacing-help`">
      <label v-for="density in DENSITIES" :key="density.id">
        <input type="radio" :name="`${uid}-spacing-choice`" :value="density.id" :checked="boardDensity === density.id" @change="setBoardDensity(density.id)" />
        {{ density.label }}
      </label>
    </div>
  </section>
</template>

<style scoped>
.appearance-themes {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 8rem), 1fr));
  gap: var(--space-2);
}
.appearance-theme {
  display: grid;
  align-content: start;
  gap: var(--space-2);
  padding: var(--space-2);
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: var(--text);
  font-size: var(--type-small);
  font-weight: var(--weight-medium);
  cursor: pointer;
}
.appearance-theme > span:last-child {
  display: flex;
  align-items: baseline;
  gap: var(--space-1);
}
.appearance-theme input {
  flex: none;
  margin: 0;
  accent-color: var(--accent);
}
.appearance-theme:has(input:checked) {
  border-color: var(--text);
  box-shadow: inset 0 0 0 var(--hairline) var(--text);
}
.appearance-theme:has(input:focus-visible) {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.appearance-choices label {
  min-height: var(--target-min);
}
</style>
