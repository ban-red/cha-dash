<script setup lang="ts">
/**
 * Docked inspector for the selected Topology node: shows merged network
 * identity (LAN/bridge/Tailscale IPs, MAC, published ports, subnet), live
 * stats, cause hints, Blast Radius toggle, Open UI, Open sheet, and quick
 * hub actions via the Safety Ladder.
 */
import { computed, ref, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import UiButton from '../ui/Button.vue';
import { glyphFor } from '../model/status';
import { KIND_WORDS, type TopologyNode } from '../model/topology';
import { resourceLinks, safeUrl, type CauseHint } from '../model/types';
import { listActions, type Offer } from '../lib/actions';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';

const {
  node,
  hints,
  blastActive,
  blastCount,
} = defineProps<{
  node?: TopologyNode | undefined;
  hints: readonly CauseHint[];
  blastActive: boolean;
  blastCount: number;
}>();

const emit = defineEmits<{ toggleBlast: []; openSheet: [id: string] }>();

const live = useLive();
const ui = useUi();

const WORDS: Record<string, string> = {
  ok: 'ok',
  attention: 'needs attention',
  down: 'down',
  maintenance: 'in maintenance',
  repair: 'needs repair',
  unknown: 'no reading yet',
};

const openUrl = computed(() => {
  if (!node) return undefined;
  const direct = safeUrl(node.url);
  if (direct) return direct;
  const res = live.graph.value?.resources[node.id];
  return safeUrl(resourceLinks(res)[0]?.url);
});

const offers = ref<Offer[]>([]);
watch(
  () => node?.id,
  async (id) => {
    offers.value = [];
    if (!id || node?.folded) return;
    try {
      const list = await listActions(id);
      offers.value = list.filter((o) => o.available && ui.can.value.act(o.tier, o.household)).slice(0, 2);
    } catch {
      offers.value = [];
    }
  },
  { immediate: true },
);

function run(offer: Offer): void {
  if (!node) return;
  void ui.runAction({
    action: offer.id,
    target: node.id,
    label: offer.label,
    tier: offer.tier,
    ...(offer.params ? { params: offer.params } : {}),
  });
}
</script>

<template>
  <div class="topo-inspector" aria-live="polite">
    <template v-if="node">
      <div class="topo-insp-main">
        <div class="topo-insp-head">
          <Glyph :kind="glyphFor(node.health)" />
          <b>{{ node.label }}</b>
          <span class="muted">· {{ KIND_WORDS[node.kind] ?? node.kind }} · {{ WORDS[node.health] ?? node.health }}<template v-if="node.reason && node.health !== 'ok'">: {{ node.reason }}</template></span>
        </div>

        <div v-if="node.ips.length || node.mac || node.ports.length || node.subnet || node.stats.length" class="topo-insp-meta">
          <span v-for="ip in node.ips" :key="ip" class="topo-meta-pill">{{ ip }}</span>
          <span v-if="node.mac" class="topo-meta-pill">MAC {{ node.mac }}</span>
          <span v-if="node.subnet" class="topo-meta-pill">{{ node.subnet }}</span>
          <span v-for="pt in node.ports.slice(0, 6)" :key="pt" class="topo-meta-pill">{{ pt }}</span>
          <span v-for="s in node.stats" :key="s" class="topo-meta-pill">{{ s }}</span>
        </div>

        <ul v-if="hints.length" class="topo-causes">
          <li v-for="c in hints" :key="`${c.rule} ${c.resource}`">
            Because {{ c.text.charAt(0).toLowerCase() + c.text.slice(1) }}
          </li>
        </ul>
      </div>

      <div class="topo-insp-actions">
        <UiButton
          v-if="!node.folded"
          size="sm"
          :variant="blastActive ? 'primary' : 'ghost'"
          :aria-pressed="blastActive"
          @click="emit('toggleBlast')"
        >
          Impact{{ blastCount ? ` (${blastCount})` : '' }}
        </UiButton>
        <UiButton v-for="o in offers" :key="o.id" size="sm" variant="ghost" @click="run(o)">
          {{ o.label }}
        </UiButton>
        <UiButton v-if="openUrl" size="sm" variant="ghost" :href="openUrl" target="_blank" rel="noopener noreferrer">
          Open UI
        </UiButton>
        <UiButton v-if="!node.folded && ui.hasSheet(node.id)" size="sm" @click="emit('openSheet', node.id)">
          Open sheet
        </UiButton>
      </div>
    </template>
    <span v-else class="muted">
      Select any device, route, or workload to inspect IPs, ports, live telemetry, end-to-end path, and blast radius. Alt+drag nudges a node.
    </span>
  </div>
</template>
