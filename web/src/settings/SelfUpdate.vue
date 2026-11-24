<script setup lang="ts">
/**
 * Update Cha Dash (Settings → Updates, owner and admin): the node beside the
 * hub pulls the hub's image at a tag, pins its digest, recreates the hub's
 * container and holds it to its healthcheck, putting the previous image back
 * on its own if the check fails. It's `chadash.update` on `node:<id>` through
 * the safety ladder: T3, so typed ("Cha Dash") and a step-up.
 *
 * The hub restarts during the update, so this page loses it for a moment;
 * the task is resumed when the hub is back, and its result shows here once
 * the connection returns. The last update's result comes from
 * `GET /api/nodes/{id}/self-update`, asked of each online node; the section
 * shows for the node that can update the hub, and says why not when a node
 * may but can't. Nothing shows when no node may, or on a hub without stacks
 * (the Demo Home). It reads the nodes from `GET /api/stacks` unless it's
 * given them.
 *
 * After an update this tab saw run succeeds, the tab still runs the old
 * version's code: the section says so and offers Reload, and a lazy chunk
 * that fails to load from now on reloads the tab once (reloadOnStaleChunks).
 * `#self-update` in the address scrolls to the section and focuses it.
 */
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';
import { ago, absolute } from '../lib/format';
import { isDone } from '../lib/actions';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import type { Task } from '../model/types';
import { listStacks, type StackNode } from './stacks';
import { HUB_IMAGE, OUTCOME_WORDS, SELF_TARGET, page, reloadOnStaleChunks, selfUpdateStatus, shortImage, tagProblem, type SelfUpdateStatus } from './fleet';

const props = defineProps<{ nodes?: StackNode[] | undefined }>();

const ui = useUi();
const live = useLive();
const now = ref(Date.now());

/** The nodes: given, or read here (Settings → Updates). A hub without stacks has none. */
const own = ref<StackNode[]>([]);
const nodes = computed(() => props.nodes ?? own.value);

const statuses = ref<SelfUpdateStatus[]>([]);
const state = ref<'loading' | 'ready'>('loading');

const online = computed(() =>
  nodes.value
    .filter((n) => n.online && !n.error)
    .map((n) => n.node)
    .sort()
    .join('|'),
);

async function load(): Promise<void> {
  if (!props.nodes) own.value = await listStacks().catch(() => []);
  const ids = online.value ? online.value.split('|') : [];
  const got = await Promise.all(ids.map((id) => selfUpdateStatus(id).catch(() => undefined)));
  statuses.value = got.filter((s): s is SelfUpdateStatus => !!s);
  state.value = 'ready';
  now.value = Date.now();
}
watch(online, (next, was) => {
  if (next !== was && props.nodes) void load();
});
onMounted(load);

const section = useTemplateRef<HTMLElement>('section');
const heading = useTemplateRef<HTMLElement>('heading');
// A link to #self-update (search, the protected stack's note) lands on it.
watch(
  () => state.value === 'ready' && !!here.value,
  async (shown) => {
    if (!shown || typeof location === 'undefined' || location.hash !== '#self-update') return;
    await nextTick();
    section.value?.scrollIntoView?.({ block: 'start' });
    heading.value?.focus({ preventScroll: true });
  },
);

/** The node that updates the hub: the one that can, else one that may but can't (to say why). */
const here = computed(() => statuses.value.find((s) => s.available) ?? statuses.value.find((s) => s.allowed));
const nodeName = computed(() => {
  const n = nodes.value.find((x) => x.node === here.value?.node);
  return n?.name || n?.node || here.value?.node || '';
});
const canRun = computed(() => ui.can.value.act('T3'));

// ── the update task ──

const task = computed<Task | undefined>(() => {
  const target = here.value ? SELF_TARGET(here.value.node) : '';
  return Object.values(ui.tasks.value)
    .filter((t) => t.action === 'chadash.update' && t.target === target)
    .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))[0];
});
const running = computed(() => !!task.value && !isDone(task.value));
/** Updates this tab saw running: when one succeeds, this tab's code is the old version's. */
const seen = ref<string[]>([]);
watch(
  () => (running.value ? task.value?.id : undefined),
  (id) => {
    if (id && !seen.value.includes(id)) seen.value = [...seen.value, id];
  },
  { immediate: true },
);
const stale = computed(() => task.value?.state === 'succeeded' && seen.value.includes(task.value.id));
watch(stale, (s) => {
  if (s) reloadOnStaleChunks();
});
function reload(): void {
  page.reload();
}
const reconnecting = computed(() => running.value && live.conn.status !== 'live');
const pct = computed(() => (typeof task.value?.progress === 'number' ? Math.round(Math.min(1, Math.max(0, task.value.progress)) * 100) : undefined));
// When the task ends, the last result is the hub's to tell: ask again.
watch(
  () => (task.value && isDone(task.value) ? task.value.id : ''),
  (id, was) => {
    if (id && id !== was) void load();
  },
);

const outcome = computed(() => {
  const t = task.value;
  if (!t || !isDone(t)) return undefined;
  if (t.state === 'succeeded') return { tone: 'ok', headline: 'Cha Dash is updated and healthy.', message: '' };
  switch (t.error?.code) {
    case 'rolled_back':
      return { tone: 'attn', headline: 'The new version failed its health check, so the previous one is back.', message: t.error.message };
    case 'stuck':
      return { tone: 'bad', headline: 'The update failed, and so did putting the previous version back.', message: t.error.message };
    case 'blocked':
      return { tone: 'attn', headline: 'Nothing was changed.', message: t.error.message };
    case 'interrupted':
      return { tone: 'attn', headline: 'Cha Dash restarted before the update started.', message: t.error.message };
    default:
      return { tone: 'bad', headline: 'The update didn’t run.', message: t.error?.message ?? '' };
  }
});

// ── the form ──

const tag = ref('');
const tagError = ref('');
function update(): void {
  const h = here.value;
  if (!h?.available || running.value) return;
  tagError.value = tagProblem(tag.value);
  if (tagError.value) return;
  const image = tag.value.trim();
  const short = image.startsWith(`${HUB_IMAGE}:`) ? image.slice(HUB_IMAGE.length + 1) : image;
  void ui.runAction({ action: 'chadash.update', target: SELF_TARGET(h.node), params: { image: short }, label: `Update Cha Dash to ${short}`, tier: 'T3' });
}

const last = computed(() => here.value?.last ?? null);
</script>

<template>
  <section v-if="state === 'ready' && here" id="self-update" ref="section" class="st-section sku" aria-labelledby="sku-h">
    <header>
      <h3 id="sku-h" ref="heading" tabindex="-1">Cha Dash itself</h3>
      <span class="st-meta">on {{ nodeName }}</span>
    </header>

    <div v-if="!here.available" class="st-note hatched" role="note">
      <Glyph kind="off" /><span>{{ here.reason || `${nodeName} can’t update Cha Dash.` }}</span>
    </div>

    <template v-else>
      <p class="st-lede">
        The hub runs <span class="st-mono">{{ shortImage(here.running) }}</span>. Updating pulls a tag of <span class="st-mono">{{ HUB_IMAGE }}</span>, pins its digest
        and recreates the hub alone; the node and your stacks stay as they are. If the new version doesn’t pass its health check within 2 minutes, the previous one
        comes back on its own.
      </p>

      <!-- the update running, and how it ended -->
      <div v-if="task && (running || outcome)" :class="['sku-task', running ? 'live' : outcome?.tone]">
        <template v-if="running">
          <div class="sku-task-h">
            <Glyph kind="prog" />
            <b>{{ task.label }}</b>
            <span v-if="!reconnecting">· {{ task.step || 'Starting' }}<template v-if="pct !== undefined"> · {{ pct }}%</template></span>
          </div>
          <p class="sku-task-m" role="status">
            <template v-if="reconnecting">Cha Dash is restarting. This page reconnects on its own and shows the result when the hub is back.</template>
            <template v-else>Cha Dash restarts during the update, so this page loses the hub for a moment.</template>
          </p>
        </template>
        <template v-else-if="outcome">
          <div class="sku-task-h">
            <Glyph :kind="outcome.tone === 'ok' ? 'check' : outcome.tone === 'attn' ? 'attn' : 'down'" />
            <b>{{ outcome.headline }}</b>
          </div>
          <p v-if="outcome.message" class="sku-task-m">{{ outcome.message }}</p>
          <div v-if="stale" class="sku-stale" role="status">
            <span>This tab still runs the old version. Reload to use the new one.</span>
            <UiButton variant="primary" size="sm" @click="reload">Reload to finish</UiButton>
          </div>
        </template>
      </div>

      <form v-if="canRun" class="sku-form" novalidate @submit.prevent="update">
        <UiField label="Image tag" :error="tagError" alert :help="`A tag of ${HUB_IMAGE}, such as 0.3.0. The node pins the digest it points at.`" v-slot="{ control }">
          <input v-bind="control" v-model="tag" type="text" autocomplete="off" spellcheck="false" placeholder="0.3.0" :disabled="running" @input="tagError = ''" />
        </UiField>
        <UiButton type="submit" :disabled="running">Update Cha Dash<span class="tier">T3</span></UiButton>
      </form>
      <p v-else class="st-meta">Only admins and the owner can update Cha Dash.</p>
    </template>

    <p v-if="last && last.outcome !== 'running'" class="st-meta sku-last">
      <Glyph :kind="OUTCOME_WORDS[last.outcome]?.glyph ?? 'off'" />
      Last update: {{ OUTCOME_WORDS[last.outcome]?.words ?? last.outcome }} · <span class="st-mono">{{ shortImage(last.image || last.current) }}</span>
      <template v-if="last.finished_at"> · <span :title="absolute(last.finished_at)">{{ ago(last.finished_at, now) }}</span></template>
      <template v-if="last.reason && last.outcome !== 'deployed'">. {{ last.reason }}</template>
    </p>
  </section>
</template>

<style>
/* Its own look: it loads with Settings → Updates, without the stack page's styles. */
.sku-task {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
  padding: 12px 14px;
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-md);
  font-size: var(--type-small);
  color: var(--text);
}
.sku-task.attn {
  border-color: color-mix(in oklch, var(--attention) 55%, var(--line));
  background: var(--attention-bg);
}
.sku-task.bad {
  border-color: color-mix(in oklch, var(--down) 55%, var(--line));
  background: var(--down-bg);
}
.sku-task-h {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sku-task-m {
  color: var(--text-2);
  line-height: 1.45;
}
.sku-form {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 8px 12px;
}
.sku-form .field {
  flex: 1 1 14rem;
  margin: 0;
}
.sku-stale {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 12px;
  font-size: var(--type-small);
  color: var(--text);
}
.sku h3:focus {
  outline: none;
}
.sku h3:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}
.sku-last {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
}
.sku-last .st-mono {
  overflow-wrap: anywhere;
}
</style>
