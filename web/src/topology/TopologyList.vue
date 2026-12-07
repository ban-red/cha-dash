<script setup lang="ts">
/**
 * Synchronized accessible tree for Network Topology: holds the exact same
 * nodes in the same order as TopologyCanvas, nested by parent, with IP,
 * health and causes in words for screen readers and narrow viewports.
 */
import { computed, defineComponent, h, type VNode } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { glyphFor } from '../model/status';
import { KIND_WORDS, type Topology, type TopologyNode } from '../model/topology';
import type { CauseHint } from '../model/types';

const { topology, selected, causesOf } = defineProps<{
  topology: Topology;
  selected?: string | undefined;
  causesOf: (id: string) => readonly CauseHint[];
}>();

const emit = defineEmits<{ open: [id: string]; expand: [group: string] }>();

const WORDS: Record<string, string> = {
  ok: 'ok',
  attention: 'needs attention',
  down: 'down',
  maintenance: 'maintenance',
  repair: 'needs repair',
  unknown: 'no reading',
};

const groups = computed(() => {
  const by = new Map<string, string[]>();
  for (const id of topology.roots) {
    const n = topology.nodes.get(id)!;
    const head = topology.lens === 'subnets' ? (n.subnet || 'Unassigned') : (KIND_WORDS[n.kind] ?? n.kind);
    by.set(head, [...(by.get(head) ?? []), id]);
  }
  return [...by.entries()].map(([name, ids]) => ({ name, ids }));
});

const Branch = defineComponent({
  name: 'TopologyBranch',
  props: { id: { type: String, required: true } },
  setup(p) {
    const open = (n: TopologyNode) => (n.folded ? emit('expand', n.id) : emit('open', n.id));
    return (): VNode => {
      const n = topology.nodes.get(p.id)!;
      const why = n.health !== 'ok' ? causesOf(n.id)[0]?.text ?? n.reason : undefined;
      return h('li', [
        h(
          'button',
          {
            type: 'button',
            class: 'topo-item',
            'aria-current': n.id === selected ? 'true' : undefined,
            onClick: () => open(n),
          },
          [
            h(Glyph, { kind: n.folded ? 'prog' : glyphFor(n.health) }),
            h('span', [
              n.label,
              ' ',
              h(
                'span',
                { class: 'what' },
                n.folded
                  ? ''
                  : [KIND_WORDS[n.kind] || n.kind, n.ip, n.health !== 'ok' ? WORDS[n.health] ?? n.health : '']
                      .filter(Boolean)
                      .join(' · '),
              ),
            ]),
            why ? h('span', { class: 'why' }, why) : null,
          ],
        ),
        n.children.length ? h('ul', n.children.map((c) => h(Branch, { id: c, key: c }))) : null,
      ]);
    };
  },
});
</script>

<template>
  <nav class="topo-list" aria-label="Network topology nodes">
    <p v-if="!topology.order.length" class="muted">No network nodes match this filter.</p>
    <template v-for="g in groups" :key="g.name">
      <h3>{{ g.name }}</h3>
      <ul>
        <Branch v-for="id in g.ids" :key="id" :id="id" />
      </ul>
    </template>
  </nav>
</template>
