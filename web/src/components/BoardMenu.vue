<script setup lang="ts">
/**
 * The masthead's board switcher: the board on screen, and a menu of every
 * board on the hub. The first board is Home, the one `/` opens. Board
 * editors can make the board on screen Home (`POST /api/boards/{id}/home`).
 * It shows only when the hub has more than one board. The dropdown is a UiMenu.
 */
import { computed, useTemplateRef } from 'vue';
import { navigate } from '../lib/router';
import { useBoardIfAny } from '../stores/board';
import { useUi } from '../stores/ui';
import UiMenu from '../ui/Menu.vue';

/** Absent outside the front page (a display): then there is nothing to switch. */
const board = useBoardIfAny();
const ui = useUi();
const menu = useTemplateRef('menu');

const boards = computed(() => board?.state.boards ?? []);
const homeId = computed(() => boards.value[0]?.id ?? '');
const current = computed(() => boards.value.find((b) => b.id === board?.state.boardId));
const label = computed(() => `Boards: ${current.value?.name ?? 'none open'}`);

/** Home opens at `/`; every other board at its own path. */
const hrefOf = (id: string) => (id === homeId.value ? '/' : `/boards/${encodeURIComponent(id)}`);

function open(id: string): void {
  menu.value?.close(true);
  navigate(hrefOf(id));
}

async function makeHome(): Promise<void> {
  const b = current.value;
  menu.value?.close(true);
  if (!b || !board) return;
  try {
    await board.makeHome(b.id);
    navigate('/', { replace: true });
    ui.toast(`“${b.name}” is now Home: it opens first.`);
  } catch {
    ui.toast('Couldn’t make it Home. Try again.', 'error');
  }
}
</script>

<template>
  <div v-if="boards.length > 1" class="board-menu">
    <UiMenu ref="menu" class="pill board-pill" :label="label">
      <template #trigger>
        <span class="board-name">{{ current?.name ?? 'Boards' }}</span>
        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </template>
      <div role="menu" aria-label="Boards">
        <a
          v-for="b in boards"
          :key="b.id"
          role="menuitemradio"
          class="menu-item"
          tabindex="-1"
          :aria-checked="b.id === current?.id"
          :href="hrefOf(b.id)"
          @click.prevent="open(b.id)"
        >
          <span>{{ b.name }}</span>
          <span v-if="b.id === homeId" class="menu-val">Home</span>
        </a>
        <template v-if="ui.can.value.editBoards && current && current.id !== homeId">
          <div class="menu-sep" role="separator"></div>
          <button type="button" role="menuitem" class="menu-item" tabindex="-1" @click="makeHome">
            <span>Make “{{ current.name }}” Home</span>
          </button>
        </template>
      </div>
    </UiMenu>
  </div>
</template>

<style scoped>
.board-pill {
  max-width: 16rem;
}
.board-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board-pill svg {
  width: 12px;
  height: 12px;
  flex: none;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.6;
  stroke-linecap: round;
  stroke-linejoin: round;
}
</style>
