<script setup lang="ts">
/**
 * Interactive Network Topology canvas: HTML Instrument cards over SVG zone
 * hulls and typed curves, with 3 semantic zoom tiers (far / standard / close),
 * pan/zoom, Alt+drag local node pinning, hover path preview, cause/blast
 * lighting, and roving-tabindex keyboard navigation.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useTemplateRef, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import MiniGraph from '../ui/marks/MiniGraph.vue';
import UiButton from '../ui/Button.vue';
import { glyphFor } from '../model/status';
import { series } from '../model/graph';
import type { MetricsDoc } from '../model/types';
import {
  KIND_WORDS,
  NODE_H,
  NODE_W,
  neighbour,
  type Direction,
  type Topology,
  type TopologyNode,
} from '../model/topology';
import './topology.css';

const {
  topology,
  metrics,
  selected,
  lit,
  blast = false,
  pins = {},
  viewKey = '',
  zoom = 'fit',
  wheel = true,
  label = 'Network topology map',
} = defineProps<{
  topology: Topology;
  metrics?: MetricsDoc | undefined;
  selected?: string | undefined;
  lit?: { nodes: Set<string>; edges: Set<string> } | undefined;
  blast?: boolean;
  /** Local per-node drag offsets saved by the user. */
  pins?: Record<string, { dx: number; dy: number }>;
  /** Changes on explicit lens/filter switches so live ticks never hijack user pan/zoom. */
  viewKey?: string;
  zoom?: 'fit' | number;
  wheel?: boolean;
  label?: string;
}>();

const emit = defineEmits<{
  select: [id: string];
  open: [id: string];
  deselect: [];
  expand: [group: string];
  hover: [id: string | undefined];
  pin: [id: string, offset: { dx: number; dy: number }];
}>();

const view = useTemplateRef<HTMLDivElement>('view');
const scale = ref(1);
const tx = ref(0);
const ty = ref(0);
const focusId = ref<string | undefined>(selected);
const userMoved = ref(false);

const lod = computed<'far' | 'std' | 'close'>(() => (scale.value < 0.65 ? 'far' : scale.value >= 1.15 ? 'close' : 'std'));

const posOf = (n: TopologyNode): { x: number; y: number } => {
  const off = pins[n.id];
  return off ? { x: n.x + off.dx, y: n.y + off.dy } : { x: n.x, y: n.y };
};

watch(
  () => selected,
  (id) => {
    if (id && topology.nodes.has(id)) {
      focusId.value = id;
      reveal(id);
    }
  },
);
const roving = computed(() => (focusId.value && topology.nodes.has(focusId.value) ? focusId.value : topology.order[0]));

const MIN = 0.25;
const MAX = 2.2;
const clamp = (s: number) => Math.min(MAX, Math.max(MIN, s));

function size(): { w: number; h: number } {
  const el = view.value;
  return { w: el?.clientWidth || 900, h: el?.clientHeight || 520 };
}

function fit(): void {
  const { w, h } = size();
  const pad = 28;
  scale.value = clamp(Math.min((w - pad) / topology.width, (h - pad) / topology.height, 1));
  tx.value = (w - topology.width * scale.value) / 2;
  ty.value = (h - topology.height * scale.value) / 2;
  userMoved.value = false;
}

function centreOn(id: string, yRatio = 0.5): void {
  const n = topology.nodes.get(id);
  if (!n) return;
  const p = posOf(n);
  const { w, h } = size();
  tx.value = w / 2 - p.x * scale.value;
  ty.value = h * yRatio - p.y * scale.value;
}

function reveal(id: string): void {
  const n = topology.nodes.get(id);
  if (!n) return;
  const p = posOf(n);
  const { w, h } = size();
  const x = p.x * scale.value + tx.value;
  const y = p.y * scale.value + ty.value;
  const m = 64;
  if (x < m || x > w - m || y < m || y > h - m) centreOn(id);
}

function zoomBy(f: number, cx?: number, cy?: number): void {
  const { w, h } = size();
  const px = cx ?? w / 2;
  const py = cy ?? h / 2;
  const next = clamp(scale.value * f);
  tx.value = px - ((px - tx.value) * next) / scale.value;
  ty.value = py - ((py - ty.value) * next) / scale.value;
  scale.value = next;
  userMoved.value = true;
}

function start(): void {
  if (!topology.nodes.size) return;
  const { w, h } = size();
  const fitScale = clamp(Math.min((w - 28) / topology.width, (h - 28) / topology.height, 1));
  if (zoom !== 'fit') {
    scale.value = clamp(zoom);
    const id = selected && topology.nodes.has(selected) ? selected : topology.roots[0];
    if (id) centreOn(id);
    return;
  }
  // On large graphs in the full interactive view, open at a readable scale centered on
  // the core router/WAN (or focused node) rather than an unreadable 25% speck.
  if (wheel && fitScale < 0.58) {
    scale.value = Math.min(0.76, Math.max(0.66, w < 700 ? 0.66 : 0.74));
    const anchor =
      (selected && topology.nodes.has(selected) ? selected : undefined) ??
      [...topology.nodes.values()].find((n) => n.role === 'router' || n.role === 'proxy')?.id ??
      topology.roots[0];
    if (anchor) {
      centreOn(anchor, selected ? 0.45 : 0.24);
      userMoved.value = false;
      return;
    }
  }
  fit();
}

onMounted(start);
// Refit only when the lens/filter changes, or when the graph first hydrates — never on live ticks.
watch(
  () => [viewKey, topology.lens, zoom, topology.nodes.size > 0] as const,
  ([, , , ready], old) => {
    if (!ready) return;
    const coldHydrate = !old?.[3];
    const explicitChange = !old || viewKey !== old[0] || topology.lens !== old[1] || zoom !== old[2];
    if (coldHydrate || explicitChange) void nextTick(start);
  },
);

// Background drag pans; click on empty background deselects; Alt+drag nudges a node pin.
let pan: { x: number; y: number; tx: number; ty: number; id: number; moved: boolean } | undefined;
let pinDrag: { nodeId: string; x: number; y: number; dx: number; dy: number; id: number; moved: boolean } | undefined;

function down(e: PointerEvent): void {
  if (e.button !== 0 || (e.target as HTMLElement).closest('.topo-tools')) return;
  const nodeEl = (e.target as HTMLElement).closest<HTMLElement>('.topo-node');
  if (nodeEl) {
    if (!e.altKey) return;
    const nodeId = nodeEl.dataset['id'];
    if (!nodeId) return;
    const cur = pins[nodeId] ?? { dx: 0, dy: 0 };
    pinDrag = { nodeId, x: e.clientX, y: e.clientY, dx: cur.dx, dy: cur.dy, id: e.pointerId, moved: false };
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
    return;
  }
  pan = { x: e.clientX, y: e.clientY, tx: tx.value, ty: ty.value, id: e.pointerId, moved: false };
  (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
}

function move(e: PointerEvent): void {
  if (pinDrag && e.pointerId === pinDrag.id) {
    const dx = Math.round(pinDrag.dx + (e.clientX - pinDrag.x) / scale.value);
    const dy = Math.round(pinDrag.dy + (e.clientY - pinDrag.y) / scale.value);
    if (Math.abs(e.clientX - pinDrag.x) > 3 || Math.abs(e.clientY - pinDrag.y) > 3) pinDrag.moved = true;
    emit('pin', pinDrag.nodeId, { dx, dy });
    return;
  }
  if (!pan || e.pointerId !== pan.id) return;
  if (Math.abs(e.clientX - pan.x) > 3 || Math.abs(e.clientY - pan.y) > 3) {
    pan.moved = true;
    userMoved.value = true;
  }
  tx.value = pan.tx + e.clientX - pan.x;
  ty.value = pan.ty + e.clientY - pan.y;
}

function up(e: PointerEvent): void {
  if (pan?.id === e.pointerId) {
    const wasClick = !pan.moved;
    pan = undefined;
    if (wasClick) emit('deselect');
  }
  if (pinDrag?.id === e.pointerId) pinDrag = undefined;
}

function onWheel(e: WheelEvent): void {
  if (!wheel && !e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  const r = view.value!.getBoundingClientRect();
  const lines = e.deltaMode === 1 ? 16 : 1;
  zoomBy(Math.exp(-Math.max(-50, Math.min(50, e.deltaY * lines)) * 0.004), e.clientX - r.left, e.clientY - r.top);
}

const ARROWS: Record<string, Direction> = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
function key(e: KeyboardEvent, n: TopologyNode): void {
  const dir = ARROWS[e.key];
  if (dir) {
    e.preventDefault();
    const to = neighbour(topology, n.id, dir);
    if (to) {
      focusId.value = to;
      emit('select', to);
      reveal(to);
      void nextTick(() => view.value?.querySelector<HTMLElement>(`[data-id="${CSS.escape(to)}"]`)?.focus());
    }
    return;
  }
  if (e.key === '+' || e.key === '=') zoomBy(1.25);
  else if (e.key === '-') zoomBy(1 / 1.25);
  else if (e.key === '0') fit();
  else return;
  e.preventDefault();
}

function activate(n: TopologyNode): void {
  focusId.value = n.id;
  if (!n.folded) return void emit('open', n.id);
  const to = n.parent;
  emit('expand', n.id);
  if (to) {
    focusId.value = to;
    void nextTick(() => view.value?.querySelector<HTMLElement>(`[data-id="${CSS.escape(to)}"]`)?.focus());
  }
}

function curve(from: TopologyNode, to: TopologyNode): { d: string; mx: number; my: number } {
  const fp = posOf(from);
  const tp = posOf(to);
  if (Math.abs(fp.y - tp.y) < 4) {
    const dir = tp.x > fp.x ? 1 : -1;
    const x1 = fp.x + (dir * NODE_W) / 2;
    const x2 = tp.x - (dir * NODE_W) / 2;
    const bow = Math.min(44, Math.abs(x2 - x1) / 4);
    return {
      d: `M${x1} ${fp.y} C${x1 + dir * bow} ${fp.y - bow * 1.4}, ${x2 - dir * bow} ${tp.y - bow * 1.4}, ${x2} ${tp.y}`,
      mx: (x1 + x2) / 2,
      my: fp.y - bow,
    };
  }
  const down = tp.y >= fp.y;
  const y1 = fp.y + (down ? NODE_H / 2 : -NODE_H / 2);
  const y2 = tp.y + (down ? -NODE_H / 2 : NODE_H / 2);
  const mid = (y1 + y2) / 2;
  return {
    d: `M${fp.x} ${y1} C${fp.x} ${mid}, ${tp.x} ${mid}, ${tp.x} ${y2}`,
    mx: (fp.x + tp.x) / 2,
    my: mid,
  };
}

const edges = computed(() =>
  topology.edges.map((e) => {
    const f = topology.nodes.get(e.from)!;
    const t = topology.nodes.get(e.to)!;
    const g = curve(f, t);
    return { ...e, ...g };
  }),
);
const nodes = computed(() =>
  topology.order.map((id) => {
    const n = topology.nodes.get(id)!;
    return { n, p: posOf(n) };
  }),
);

function sparkOf(n: TopologyNode) {
  const key = n.metricKeys[0];
  return key && metrics ? series(metrics, n.id, key) : undefined;
}

const WORDS: Record<string, string> = {
  ok: 'ok',
  attention: 'needs attention',
  down: 'down',
  maintenance: 'maintenance',
  repair: 'needs repair',
  unknown: 'no reading',
};
const nodeName = (n: TopologyNode) =>
  n.folded
    ? `${n.label}, folded: show them`
    : `${n.label}, ${KIND_WORDS[n.kind] ?? n.kind}${n.ip ? `, ${n.ip}` : ''}, ${WORDS[n.health] ?? n.health}${n.reason ? `: ${n.reason}` : ''}`;

let ro: ResizeObserver | undefined;
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !view.value) return;
  let first = true;
  ro = new ResizeObserver(() => {
    if (first) return void (first = false);
    if (zoom === 'fit' && !selected && !userMoved.value) start();
  });
  ro.observe(view.value);
});
onBeforeUnmount(() => ro?.disconnect());

defineExpose({ fit, centreOn, zoomBy, scale });
</script>

<template>
  <div
    ref="view"
    :class="['topo-canvas', `lod-${lod}`, { 'page-scrolls': !wheel }]"
    role="group"
    :aria-label="label"
    @pointerdown="down"
    @pointermove="move"
    @pointerup="up"
    @pointercancel="up"
    @wheel="onWheel"
  >
    <div
      class="topo-world"
      :style="{ width: `${topology.width}px`, height: `${topology.height}px`, transform: `translate(${tx}px, ${ty}px) scale(${scale})` }"
    >
      <svg class="topo-svg" :width="topology.width" :height="topology.height" aria-hidden="true">
        <g v-for="z in topology.zones" :key="z.id">
          <rect :x="z.x" :y="z.y" :width="z.w" :height="z.h" rx="10" :class="['topo-zone', `z-${z.kind}`]" />
          <text :x="z.x + 12" :y="z.y + 18" class="topo-zone-label">{{ z.label }} · {{ z.count }}</text>
        </g>
        <path
          v-for="e in edges"
          :key="e.key"
          :d="e.d"
          :class="[
            'topo-edge',
            `s-${e.style}`,
            {
              lit: lit?.edges.has(e.key),
              blast: blast && lit?.edges.has(e.key),
              active: e.active && lit?.edges.has(e.key),
              dim: lit && !lit.edges.has(e.key),
            },
          ]"
        />
        <g v-for="e in edges" :key="`lbl-${e.key}`">
          <template v-if="e.label && lit?.edges.has(e.key)">
            <rect
              :x="e.mx - Math.max(24, e.label.length * 3.5 + 8)"
              :y="e.my - 9"
              :width="Math.max(48, e.label.length * 7 + 16)"
              height="18"
              rx="4"
              class="topo-edge-pill-bg"
            />
            <text :x="e.mx" :y="e.my" class="topo-edge-pill-text">{{ e.label }}</text>
          </template>
        </g>
      </svg>

      <button
        v-for="{ n, p } in nodes"
        :key="n.id"
        type="button"
        :data-id="n.id"
        :class="[
          'topo-node',
          `h-${n.health}`,
          `r-${n.role}`,
          {
            sel: n.id === selected,
            lit: lit?.nodes.has(n.id),
            blast: blast && lit?.nodes.has(n.id) && n.id !== selected,
            dim: lit && !lit.nodes.has(n.id),
            fold: n.folded,
          },
        ]"
        :style="{ left: `${p.x - NODE_W / 2}px`, top: `${p.y - NODE_H / 2}px`, width: `${NODE_W}px`, minHeight: `${NODE_H}px` }"
        :tabindex="n.id === roving ? 0 : -1"
        :aria-label="nodeName(n)"
        :aria-current="n.id === selected ? 'true' : undefined"
        @click="activate(n)"
        @focus="focusId = n.id"
        @pointerenter="emit('hover', n.id)"
        @pointerleave="emit('hover', undefined)"
        @keydown="key($event, n)"
      >
        <div class="topo-head">
          <Glyph :kind="n.folded ? 'prog' : glyphFor(n.health)" />
          <span class="topo-name">{{ n.label }}</span>
          <span class="topo-kind-tag">{{ n.folded ? 'show' : (KIND_WORDS[n.kind] ?? n.kind) }}</span>
        </div>
        <div v-if="n.subtitle" class="topo-sub">{{ n.subtitle }}</div>
        <div v-if="n.stats.length || n.tailscaleIp || n.ports.length" class="topo-chips">
          <span v-for="s in n.stats.slice(0, 2)" :key="s" class="topo-chip">{{ s }}</span>
          <span v-if="n.tailscaleIp" class="topo-chip topo-close-only">TS {{ n.tailscaleIp }}</span>
          <span v-for="pt in n.ports.slice(0, 2)" :key="pt" class="topo-chip topo-close-only">{{ pt }}</span>
        </div>
        <div v-if="lod === 'close' && sparkOf(n)?.history?.length" class="topo-spark">
          <MiniGraph
            :values="sparkOf(n)?.history"
            :band="sparkOf(n)?.band"
            :height="16"
            :label="`${n.label} trend`"
          />
        </div>
      </button>
    </div>

    <div class="topo-tools">
      <span class="topo-zoom-read" aria-hidden="true">{{ Math.round(scale * 100) }}%</span>
      <UiButton size="sm" variant="ghost" aria-label="Zoom in" @click="zoomBy(1.25)">+</UiButton>
      <UiButton size="sm" variant="ghost" aria-label="Zoom out" @click="zoomBy(1 / 1.25)">−</UiButton>
      <UiButton size="sm" variant="ghost" @click="fit()">Fit</UiButton>
    </div>
  </div>
</template>
