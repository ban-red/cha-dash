<script setup lang="ts">
/**
 * The Topology / Atlas Hero tile (8×4, large on a phone): renders the compact
 * network topology canvas with the tile's saved options and opens `/topology`
 * centred on the selected node. Keeps existing `atlas` board widgets working.
 */
import { computed } from 'vue';
import type { SizeId } from '@chadash/layout';
import TopologyCanvas from '../topology/TopologyCanvas.vue';
import UiButton from '../ui/Button.vue';
import { buildTopology } from '../model/topology';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import Frame from './parts/Frame.vue';
import { useOptions } from './options';

const { size } = defineProps<{ size: SizeId; target?: string | undefined }>();
const live = useLive();
const ui = useUi();
const opts = useOptions('atlas');

const topology = computed(() =>
  buildTopology(live.graph.value, live.metrics.value, {
    lens: 'lan',
    includeStorage: opts.value['storage'] === true || opts.value['backups'] === true,
  }),
);
const zoom = computed<'fit' | number>(() => (opts.value['zoom'] === 'fit' ? 'fit' : Number(opts.value['zoom']) || 'fit'));
const trouble = computed(() => [...topology.value.nodes.values()].filter((n) => n.health === 'down' || n.health === 'attention').length);
</script>

<template>
  <Frame :size="size" name="Topology" mono="TP" :ok-tag="trouble ? '' : 'all fine'" :tag="trouble ? `${trouble} not fine` : undefined" :tag-glyph="trouble ? 'attn' : undefined">
    <div class="atlas-tile">
      <TopologyCanvas
        :topology="topology"
        :metrics="live.metrics.value"
        :zoom="zoom"
        :wheel="false"
        label="Network topology map: select a node to open it in Topology"
        @open="ui.openTopology($event)"
        @select="() => {}"
        @expand="ui.openTopology()"
      />
      <UiButton v-if="ui.can.value.topology" class="atlas-open" size="sm" @click="ui.openTopology()">Open</UiButton>
    </div>
  </Frame>
</template>

<style>
.atlas-tile {
  position: relative;
  flex: 1;
  min-height: 0;
  height: 100%;
}
.atlas-tile .atlas-open {
  position: absolute;
  left: var(--space-2);
  top: var(--space-2);
}
</style>
