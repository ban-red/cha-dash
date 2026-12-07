<script setup lang="ts">
import type { ThemeInfo } from '../lib/theme';

defineProps<{ theme: ThemeInfo }>();
</script>

<template>
  <span class="pv" :data-theme="theme.id" :data-surface="theme.surface" aria-hidden="true">
    <i class="p-tile"></i><i class="p-t1"></i><i class="p-t2"></i><i class="p-a"></i><i class="p-d"></i>
  </span>
</template>

<style scoped>
/* The preview renders inside its own data-theme, so it shows that theme's tokens. */
.pv {
  position: relative;
  display: block;
  height: 50px;
  overflow: hidden;
  border-radius: var(--radius-sm);
  background: var(--bg);
  box-shadow: inset 0 0 0 1px var(--line-2);
}
.pv i {
  position: absolute;
  display: block;
}
.pv .p-tile {
  left: 7px;
  top: 7px;
  width: 58%;
  height: 36px;
  border-radius: var(--tile-radius);
  background: var(--tile-bg);
  box-shadow: inset 0 0 0 1px var(--line-2);
}
.pv .p-t1 {
  left: 13px;
  top: 13px;
  width: 30%;
  height: 5px;
  border-radius: 2px;
  background: var(--text);
}
.pv .p-t2 {
  left: 13px;
  top: 23px;
  width: 42%;
  height: 4px;
  border-radius: 2px;
  background: var(--text-3);
}
.pv .p-a {
  right: 20px;
  top: 10px;
  width: 0;
  height: 0;
  border-left: 6px solid transparent;
  border-right: 6px solid transparent;
  border-bottom: 11px solid var(--attention);
}
.pv .p-d {
  right: 20px;
  top: 28px;
  width: 11px;
  height: 11px;
  border-radius: 2px;
  background: var(--down);
}
</style>
