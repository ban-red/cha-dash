<script setup lang="ts">
/**
 * First-class Network Topology view (`/topology?lens=lan|ingress|subnets&focus=<id>`):
 * mounts inside FrontPage alongside Briefing & PulseStrip so time scrubbing,
 * ResourceSheet (`?r=`), InboxSheet, and the Safety Ladder work directly over
 * the live network map without modal conflicts.
 */
import { computed, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import UiButton from '../ui/Button.vue';
import { api } from '../lib/api';
import { navigate, route, topologyPath } from '../lib/router';
import { pulseSlotAt } from '../model/history';
import {
  blastRadius,
  buildTopology,
  drawnAt,
  LENSES,
  litCause,
  traceNetworkPath,
  type TopologyFilter,
  type TopologyLens,
} from '../model/topology';
import type { CausesResponse, CauseStep, HealthStatus } from '../model/types';
import { cursor, pulse } from '../stores/cursor';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import TopologyCanvas from './TopologyCanvas.vue';
import TopologyInspector from './TopologyInspector.vue';
import TopologyList from './TopologyList.vue';
import './topology.css';

const live = useLive();
const ui = useUi();

const PINS_KEY = 'chadash.topology.pins';
function loadPins(): Record<string, { dx: number; dy: number }> {
  try {
    const raw = JSON.parse(localStorage.getItem(PINS_KEY) ?? '{}') as unknown;
    if (raw && typeof raw === 'object') return raw as Record<string, { dx: number; dy: number }>;
  } catch {
    // private window
  }
  return {};
}
const pins = ref<Record<string, { dx: number; dy: number }>>(loadPins());
const hasPins = computed(() => Object.keys(pins.value).length > 0);
function setPin(id: string, off: { dx: number; dy: number }): void {
  pins.value = { ...pins.value, [id]: off };
  try {
    localStorage.setItem(PINS_KEY, JSON.stringify(pins.value));
  } catch {
    // ignore
  }
}
function resetPins(): void {
  pins.value = {};
  try {
    localStorage.removeItem(PINS_KEY);
  } catch {
    // ignore
  }
}

const lens = computed<TopologyLens>(() => {
  const q = route.value.query['lens'];
  return q === 'ingress' || q === 'subnets' ? q : 'lan';
});
function setLens(next: TopologyLens): void {
  blastMode.value = false;
  selected.value = undefined;
  navigate(topologyPath(next, undefined, ui.sheet.value), { replace: true });
}

const filter = ref<TopologyFilter>('all');
const subnet = ref('');
const query = ref('');
const includeStorage = ref(false);
const showList = ref(false);
const expandedView = ref(false);
const blastMode = ref(false);
const expandedFolds = ref(new Set<string>());
const hovered = ref<string | undefined>();
const searchInput = useTemplateRef<HTMLInputElement>('searchInput');

// Historical health override when the PulseStrip time cursor is pinned.
const healthAt = computed<((id: string) => HealthStatus | undefined) | undefined>(() => {
  const c = cursor.value;
  const p = pulse.value;
  if (!c || !p) return undefined;
  const idx = pulseSlotAt(p, c.at);
  if (idx === undefined) return undefined;
  const slot = p.slots[idx];
  if (!slot) return undefined;
  return (id: string) => {
    const issue = slot.issues[id];
    if (issue === 'down' || issue === 'attention' || issue === 'repair') return issue;
    return undefined;
  };
});

const topology = computed(() =>
  buildTopology(live.graph.value, live.metrics.value, {
    lens: lens.value,
    includeStorage: includeStorage.value,
    filter: filter.value,
    subnet: subnet.value,
    query: query.value,
    expanded: expandedFolds.value,
    ...(healthAt.value ? { healthAt: healthAt.value } : {}),
  }),
);

function expandFold(group: string): void {
  expandedFolds.value = new Set([...expandedFolds.value, group.replace(/^group:/, '')]);
}

const selected = ref<string | undefined>();
watch(
  () => [route.value.query['focus'], topology.value.nodes.size > 0] as const,
  ([focus], old) => {
    if (focus && (focus !== old?.[0] || !selected.value)) {
      selected.value = drawnAt(topology.value, focus);
    }
  },
  { immediate: true },
);

const node = computed(() => (selected.value ? topology.value.nodes.get(selected.value) : undefined));
const hints = computed(() => (node.value && node.value.health !== 'ok' ? live.causesOf(node.value.id) : []));

// Fetch cause walk path from hub when selecting an unhealthy node.
const fetched = ref<{ id: string; key: string; path: CauseStep[] } | undefined>();
const hintKey = computed(() => {
  const h = hints.value[0];
  return h ? `${h.rule} ${h.resource}` : '';
});
watch(
  () => [node.value?.id, hintKey.value] as const,
  async ([id, key]) => {
    if (!id || !key || hints.value[0]!.path || (fetched.value?.id === id && fetched.value.key === key)) return;
    try {
      const r = await api<CausesResponse>(`/api/causes?resource=${encodeURIComponent(id)}`);
      fetched.value = { id, key, path: r.causes[0]?.path ?? [] };
    } catch {
      // keep cause sentences without path
    }
  },
  { immediate: true },
);
const firstPath = computed(() => {
  const h = hints.value[0];
  if (!h) return undefined;
  if (h.path) return h.path;
  const f = fetched.value;
  return f && f.id === node.value?.id && f.key === hintKey.value ? f.path : undefined;
});

const blastInfo = computed(() =>
  node.value && !node.value.folded ? blastRadius(live.graph.value, topology.value, node.value.id) : { nodes: new Set<string>(), edges: new Set<string>(), count: 0 },
);

const lit = computed(() => {
  if (node.value && blastMode.value) return { nodes: blastInfo.value.nodes, edges: blastInfo.value.edges };
  if (node.value && firstPath.value?.length) return litCause(topology.value, node.value.id, firstPath.value);
  const focus = hovered.value ?? node.value?.id;
  if (focus && topology.value.nodes.has(focus)) return traceNetworkPath(topology.value, focus);
  return undefined;
});

function select(id: string): void {
  selected.value = id;
  blastMode.value = false;
}

function deselect(): void {
  selected.value = undefined;
  blastMode.value = false;
  if (route.value.query['focus']) {
    navigate(topologyPath(lens.value, undefined, ui.sheet.value), { replace: true });
  }
}

const viewKey = computed(() => `${lens.value}|${filter.value}|${subnet.value}|${query.value.trim()}|${includeStorage.value}`);

function openSheet(id: string): void {
  ui.openSheet(id);
}

// Local shortcuts: 1/2/3 switch lenses, Esc exits expanded canvas or clears selection.
function onKey(e: KeyboardEvent): void {
  const t = e.target as HTMLElement | null;
  if (t && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === '1') setLens('lan');
  else if (e.key === '2') setLens('ingress');
  else if (e.key === '3') setLens('subnets');
  else if (e.key === 'Escape' && expandedView.value) expandedView.value = false;
  else if (e.key === 'f') {
    e.preventDefault();
    searchInput.value?.focus();
  }
}
onMounted(() => document.addEventListener('keydown', onKey));
onBeforeUnmount(() => document.removeEventListener('keydown', onKey));
</script>

<template>
  <section :class="['topo-view', { 'is-expanded': expandedView }]" aria-label="Network topology">
    <div class="topo-bar" role="toolbar" aria-label="Topology controls">
      <div class="topo-seg" role="group" aria-label="Topology lenses">
        <button
          v-for="l in LENSES"
          :key="l.id"
          type="button"
          class="topo-tab"
          :title="`${l.about} (${l.key})`"
          :aria-pressed="lens === l.id"
          @click="setLens(l.id)"
        >
          {{ l.name }}
        </button>
      </div>

      <div class="topo-seg" role="group" aria-label="Node filters">
        <button type="button" class="topo-tab" :aria-pressed="filter === 'all'" @click="filter = 'all'">All</button>
        <button type="button" class="topo-tab" :aria-pressed="filter === 'issues'" @click="filter = 'issues'">
          Issues <span class="topo-count">{{ topology.issueCount }}</span>
        </button>
        <button type="button" class="topo-tab" :aria-pressed="filter === 'exposed'" @click="filter = 'exposed'">
          Exposed <span class="topo-count">{{ topology.exposedCount }}</span>
        </button>
      </div>

      <select
        v-if="topology.subnets.length > 1"
        v-model="subnet"
        class="topo-select"
        aria-label="Filter by subnet"
      >
        <option value="">All subnets</option>
        <option v-for="s in topology.subnets" :key="s" :value="s">{{ s }}</option>
      </select>

      <input
        ref="searchInput"
        v-model="query"
        type="search"
        class="topo-search"
        placeholder="Filter name, IP, :port, MAC…"
        aria-label="Filter topology nodes"
      />

      <label v-if="lens === 'lan'" class="topo-check">
        <input v-model="includeStorage" type="checkbox" />
        Storage &amp; backups
      </label>

      <div class="topo-bar-end">
        <UiButton v-if="hasPins" size="sm" variant="ghost" @click="resetPins()">Reset layout</UiButton>
        <UiButton size="sm" variant="ghost" :aria-pressed="showList" @click="showList = !showList">
          List
        </UiButton>
        <UiButton size="sm" variant="ghost" :aria-pressed="expandedView" @click="expandedView = !expandedView">
          {{ expandedView ? 'Exit full' : 'Expand' }}
        </UiButton>
      </div>
    </div>

    <div :class="['topo-body', { 'with-list': showList }]">
      <div class="topo-stage">
        <TopologyCanvas
          :topology="topology"
          :metrics="live.metrics.value"
          :selected="selected"
          :lit="lit"
          :blast="blastMode"
          :pins="pins"
          :view-key="viewKey"
          label="Network topology map: arrow keys move between nodes, Enter inspects, 1 to 3 switch lenses."
          @open="select"
          @select="select"
          @deselect="deselect"
          @expand="expandFold"
          @hover="hovered = $event"
          @pin="setPin"
        />
        <TopologyInspector
          :node="node"
          :hints="hints"
          :blast-active="blastMode"
          :blast-count="blastInfo.count"
          @toggle-blast="blastMode = !blastMode"
          @open-sheet="openSheet"
        />
      </div>

      <TopologyList
        v-if="showList"
        :topology="topology"
        :selected="selected"
        :causes-of="live.causesOf"
        @open="select"
        @expand="expandFold"
      />
    </div>
  </section>
</template>
