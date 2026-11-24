<script setup lang="ts">
/**
 * Settings → Stacks (owner, admin): the compose stacks Cha Dash owns on each
 * node, the running projects it could adopt, and the secrets stacks reference.
 * The route picks the view:
 *
 *   /settings/stacks                 the list per node, detected projects, webhooks, stack secrets
 *   /settings/stacks/new             a new stack, saved as a draft (`?node=<id>` picks its node)
 *   /settings/stacks/{node}/{name}   one stack (StackEditor.vue)
 *
 * Adopting runs `stack.adopt` through the safety ladder (T1: it runs, with
 * Undo for 10 s). The list reloads when a stack task finishes. A row's
 * Stop or Start sits beside its link; stopping a stack this page reaches
 * Cha Dash through (the Home Graph says so: hubPathWords) asks first, since
 * its Undo couldn't reach the hub. A hub that doesn't serve stacks (GET
 * /api/stacks is a 404) gets one note and nothing else. The Demo Home
 * serves them over a simulated node, and a note above the list says so.
 * Updating Cha Dash itself is in Settings → Updates.
 *
 * Its own chunk, with the editor and the secrets, loaded with the pane.
 */
import SettingsHelp from './SettingsHelp.vue';
import { computed, onMounted, ref, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import StackEditor from './StackEditor.vue';
import StackSecrets from './StackSecrets.vue';
import StackHooks from './StackHooks.vue';
import StackMove from './StackMove.vue';
import { ApiError } from '../lib/api';
import { ago } from '../lib/format';
import { hubWords, isDone } from '../lib/actions';
import { navigate, stackPath, view } from '../lib/router';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import { PROTECTED_WORDS, STATUS_GLYPH, lifecycleOffers, listStacks, statusWords, targetOf, twoWriters, type Detected, type LifecycleOffer, type StackNode, type StackSummary } from './stacks';
import { hubPathWords } from './fleet';
import type { GlyphKind } from '../ui/marks/Glyph.vue';
import UiButton from '../ui/Button.vue';
import UiDialog from '../ui/Dialog.vue';

const ui = useUi();
const live = useLive();
const v = computed(() => (view.value.name === 'settings' && view.value.pane === 'stacks' ? view.value : undefined));
const detail = computed(() => {
  const id = v.value?.id;
  if (!id) return undefined;
  const [node, name] = id.split('/');
  return node && name ? { node, name } : undefined;
});
const creating = computed(() => v.value?.add === '');

const nodes = ref<StackNode[]>([]);
/** `absent`: the hub doesn't serve stacks. */
const status = ref<'loading' | 'ready' | 'error' | 'absent'>('loading');
const loadError = ref('');
/** The hub's clock, not the browser's: the Demo Home's runs shifted. */
const now = ref(live.now.value);

async function load(): Promise<void> {
  try {
    nodes.value = await listStacks();
    status.value = 'ready';
    now.value = live.now.value;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      status.value = 'absent';
      return;
    }
    status.value = 'error';
    loadError.value = hubWords(err, 'Stacks couldn’t be loaded.');
  }
}
const ABSENT_WORDS = 'This hub doesn’t serve stacks, so there’s nothing to show here.';
/** The Demo Home's stacks run on a simulated node (internal/demo). */
const DEMO_WORDS = 'In the Demo Home, rook and magpie are simulated nodes: deploying, stopping or rolling back changes only the simulation, and Reset in the banner puts every stack, draft and secret back.';

/** Where the new-stack form opens: on a node, from that node's empty state. */
const newPath = (node?: string) => (node ? `/settings/stacks/new?node=${encodeURIComponent(node)}` : '/settings/stacks/new');

/** A new stack with only a saved draft: never deployed, not down. */
const isNew = (s: StackSummary) => !s.head && s.draft && s.status === 'down';
function rowStatus(s: StackSummary): { glyph: GlyphKind; words: string } {
  if (isNew(s)) return { glyph: 'off', words: 'draft · not deployed yet' };
  return { glyph: STATUS_GLYPH[s.status] ?? 'repair', words: statusWords(s) };
}

const anyOnline = computed(() => nodes.value.some((n) => n.online && !n.error));

function adopt(n: StackNode, d: Detected): void {
  void ui.runAction({ action: 'stack.adopt', target: targetOf(n.node, d.name), label: `Adopt ${d.name}`, tier: 'T1' });
}
const canAdopt = computed(() => ui.can.value.act('T1'));

/** The list's one lifecycle button per stack: Stop while it runs, Start when it doesn't. */
function toggleOf(s: StackSummary): LifecycleOffer | undefined {
  if (!canAdopt.value || !s.head) return undefined;
  return lifecycleOffers({ ...s, managed: true }).find((o) => o.action === 'stack.stop' || o.action === 'stack.start');
}

function runOffer(n: StackNode, s: StackSummary, o: LifecycleOffer): void {
  void ui.runAction({ action: o.action, target: targetOf(n.node, s.name), label: o.label, tier: o.tier });
}

// Stopping a stack this page reaches Cha Dash through asks first.
const asking = ref<{ n: StackNode; s: StackSummary; o: LifecycleOffer; why: string }>();
function toggle(n: StackNode, s: StackSummary, o: LifecycleOffer): void {
  const why = o.action === 'stack.stop' ? hubPathWords(live.graph.value, n, s.name) : '';
  if (why) asking.value = { n, s, o, why };
  else runOffer(n, s, o);
}
function confirmStop(): void {
  const a = asking.value;
  asking.value = undefined;
  if (a) runOffer(a.n, a.s, a.o);
}

// A stack task finishing (deploy, rollback, adopt, undo) changes the list.
const doneStackTasks = computed(() =>
  Object.values(ui.tasks.value)
    .filter((t) => t.target.startsWith('stack:') && isDone(t))
    .map((t) => t.id)
    .sort()
    .join('|'),
);
watch(doneStackTasks, (next, before) => {
  if (next !== before && !detail.value) void load();
});
// Back from a stack or the new form: read the list again.
watch(
  () => !!detail.value || creating.value,
  (inside, was) => {
    if (!inside && was) void load();
  },
);

onMounted(load);
</script>

<template>
  <StackEditor v-if="detail" :key="`${detail.node}/${detail.name}`" :node="detail.node" :name="detail.name" :nodes="nodes" />
  <StackEditor v-else-if="creating" key="new" :nodes="nodes" :nodes-status="status" :nodes-error="loadError" fresh @retry="load" />

  <template v-else>
    <section class="st-section" aria-labelledby="sk-h">
      <header>
        <h3 id="sk-h">Stacks</h3>
        <UiButton v-if="anyOnline" size="sm" variant="primary" :href="newPath()" @click.prevent="navigate(newPath())">New stack</UiButton>
      </header>
      <SettingsHelp summary="Compose stacks Cha Dash owns, kept in git on their node, with rollback on a failed health check.">
        Compose stacks Cha Dash owns. Each lives in git on its node; deploying checks the file, pulls, starts it, holds it to a health check, and rolls back on
        its own if the check fails.
      </SettingsHelp>

      <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span><span class="skel"></span></div>
      <div v-else-if="status === 'absent'" class="st-note hatched sk-absent" role="note">
        <Glyph kind="off" /><span>{{ ABSENT_WORDS }}</span>
      </div>
      <div v-else-if="status === 'ready' && live.demo.value" class="st-note hatched sk-demo" role="note">
        <Glyph kind="off" /><span>{{ DEMO_WORDS }}</span>
      </div>
      <div v-else-if="status === 'error'" class="st-note bad" role="alert">
        <Glyph kind="down" /><span>{{ loadError }}</span>
        <UiButton size="sm" @click="load">Try again</UiButton>
      </div>
      <div v-else-if="!nodes.length" class="st-empty">
        <div class="t">No nodes connected</div>
        <div class="m">Stacks run on a node: the hub’s own host, or another machine running the Cha Dash node. Once one connects, its stacks show here.</div>
      </div>

      <template v-if="status === 'ready'">
        <section v-for="n in nodes" :key="n.node" class="sk-node" :aria-labelledby="`sk-n-${n.node}`">
          <header class="sk-node-h">
            <h4 :id="`sk-n-${n.node}`">{{ n.name || n.node }}</h4>
            <span class="st-meta st-mono">{{ n.root }}</span>
          </header>

          <div v-if="n.error || !n.online" class="st-note hatched" role="status">
            <Glyph kind="off" />
            <span>{{ n.error?.message || `${n.name || n.node} is offline, so its stacks can’t be read or changed right now.` }}</span>
          </div>

          <div v-else-if="!n.stacks.length && !n.detected.length" class="st-empty">
            <div class="t">No stacks on {{ n.name || n.node }} yet</div>
            <div class="m">Write one here, or start a compose project on this node and adopt it where it is.</div>
            <div class="st-acts">
              <UiButton variant="primary" :href="newPath(n.node)" :aria-label="`New stack on ${n.name || n.node}`" @click.prevent="navigate(newPath(n.node))">New stack</UiButton>
            </div>
          </div>

          <ul v-if="n.stacks.length" class="st-list" :aria-label="`Stacks on ${n.name || n.node}`">
            <li v-for="s in n.stacks" :key="s.name" class="sk-item">
              <a class="st-row sk-row sk-link" :href="stackPath(n.node, s.name)" @click.prevent="navigate(stackPath(n.node, s.name))">
                <span>
                  <span class="t">
                    {{ s.name }}
                    <span v-if="s.protected" class="chip sk-protected"><Glyph kind="lock" />{{ PROTECTED_WORDS }}</span>
                    <span v-if="s.drift" class="chip sk-drift"><Glyph kind="attn" />edited outside Cha Dash</span>
                    <span v-if="s.also_managed_by?.length" class="chip sk-drift" :title="twoWriters(s.name, s.also_managed_by)"><Glyph kind="attn" />also in {{ [...new Set(s.also_managed_by.map((o) => o.manager))].join(', ') }}</span>
                    <span v-if="s.draft && !isNew(s)" class="chip">draft</span>
                  </span>
                  <span class="m">
                    <template v-if="s.location === 'external'">adopted in place at <span class="st-mono">{{ s.path }}</span></template>
                    <span v-else-if="isNew(s)" class="st-mono">{{ s.path }}</span>
                    <template v-if="s.head">{{ s.location === 'external' ? ' · ' : '' }}<span class="st-mono">{{ s.head.short }}</span> {{ s.head.subject }} · {{ ago(s.head.at, now) }}</template>
                    <template v-else-if="!isNew(s)">{{ s.location === 'external' ? ' · ' : '' }}not deployed yet</template>
                  </span>
                </span>
                <span class="end">
                  <span class="st-status"><Glyph :kind="rowStatus(s).glyph" />{{ rowStatus(s).words }}</span>
                  <span aria-hidden="true">›</span>
                </span>
              </a>
              <span v-if="n.online && toggleOf(s)" class="sk-act">
                <UiButton class="sk-toggle" size="sm" variant="ghost" :aria-label="toggleOf(s)!.label" @click="toggle(n, s, toggleOf(s)!)">
                  {{ toggleOf(s)!.text }}<span class="tier">T1</span>
                </UiButton>
              </span>
            </li>
          </ul>

          <template v-if="n.detected.length && n.online && !n.error">
            <h5 class="sk-sub">Running here, not managed yet</h5>
            <ul class="st-list" :aria-label="`Compose projects on ${n.name || n.node} Cha Dash could adopt`">
              <li v-for="d in n.detected" :key="d.name">
                <div class="st-row sk-row">
                  <Glyph :kind="STATUS_GLYPH[d.status] ?? 'repair'" />
                  <span>
                    <span class="t">{{ d.name }}</span>
                    <span class="m">{{ statusWords(d) }} · <span class="st-mono">{{ d.path }}</span></span>
                    <span v-if="d.protected" class="chip sk-protected"><Glyph kind="lock" />{{ PROTECTED_WORDS }}</span>
                    <span v-else-if="!d.adoptable && d.reason" class="m sk-why">{{ d.reason }}</span>
                  </span>
                  <span class="end">
                    <UiButton v-if="d.adoptable && canAdopt" size="sm" :aria-label="`Adopt ${d.name} where it is`" @click="adopt(n, d)">
                      Adopt<span class="tier">T1</span>
                    </UiButton>
                    <StackMove v-if="d.moveable && canAdopt" :node="n.node" :name="d.name" :from-path="d.config_files?.[0] ?? d.path" />
                    <span v-else-if="!d.adoptable && !d.protected">can’t adopt</span>
                  </span>
                </div>
              </li>
            </ul>
            <p class="st-lede sk-fine">Adopting leaves the files where they are and starts a history for them. Nothing restarts.</p>
          </template>
        </section>
      </template>
    </section>

    <template v-if="status === 'ready' || status === 'error'">
      <StackHooks />
      <StackSecrets />
    </template>

    <UiDialog v-if="asking" size="sm" :title="`Stop ${asking.s.name}?`" close-label="Cancel" @close="asking = undefined">
      <p class="st-lede">{{ asking.why }}</p>
      <p class="st-lede">Stopping it cuts this page off from Cha Dash, so Undo can’t reach the hub. You’d start it again on {{ asking.n.name || asking.n.node }} itself.</p>
      <template #foot>
        <UiButton autofocus @click="asking = undefined">Cancel</UiButton>
        <UiButton variant="danger" @click="confirmStop">Stop {{ asking.s.name }}<span class="tier">T1</span></UiButton>
      </template>
    </UiDialog>
  </template>
</template>

<style>
/* A stack's row: the link (name, what it runs, status, ›), then its one action, apart. */
.sk-item {
  display: flex;
  align-items: center;
}
.sk-item > .sk-link {
  flex: 1 1 auto;
  min-width: 0;
}
.st-row.sk-link {
  grid-template-columns: minmax(0, 1fr) auto;
}
.sk-act {
  display: flex;
  align-items: center;
  align-self: stretch;
  padding-inline-start: var(--space-2);
  margin-inline-start: var(--space-2);
  border-inline-start: var(--hairline) solid var(--line);
}
.sk-row .t {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
/* Nothing clamped: "not deployed yet" and a long path must stay readable. */
.st-row.sk-row .m {
  display: block;
  overflow: visible;
  -webkit-line-clamp: unset;
  line-clamp: none;
  overflow-wrap: anywhere;
}
.sk-why {
  color: var(--text-2);
}
.sk-protected .g,
.sk-drift .g {
  width: 9px;
  height: 9px;
}
.sk-drift {
  border-color: color-mix(in oklch, var(--attention) 55%, var(--line-2));
}
/* A node: a level below the pane's sections (their caps h3), above its sub-lists. */
.sk-node {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  margin-top: var(--space-4);
}
.sk-node-h {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 4px var(--space-3);
}
.sk-node-h h4 {
  font: var(--weight-medium) var(--type-callout) / 1.3 var(--font-ui);
  color: var(--text);
}
.sk-node-h .st-meta {
  overflow-wrap: anywhere;
}
.sk-sub {
  margin-top: var(--space-2);
  font: var(--weight-medium) var(--type-small) / 1.3 var(--font-ui);
  color: var(--text-2);
}
.sk-fine {
  font-size: var(--type-caption);
  color: var(--text-3);
}
@media (max-width: 560px) {
  /* The status takes its own line under the name, the chevron still last. */
  .st-row.sk-link {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: 'main chev' 'status chev';
  }
  .sk-link > span:first-child {
    grid-area: main;
  }
  .sk-link > .end {
    display: contents;
  }
  .sk-link > .end > .st-status {
    grid-area: status;
    white-space: normal;
  }
  .sk-link > .end > [aria-hidden] {
    grid-area: chev;
  }
}
</style>
