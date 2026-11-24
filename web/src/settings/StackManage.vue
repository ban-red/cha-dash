<script setup lang="ts">
/**
 * One stack's lifecycle and its place under Cha Dash, on the stack's page.
 *
 * The everyday actions are buttons: Update images (T2: newer images for the
 * committed file, never the draft), Stop or Start, and Restart (T1). The rare
 * and destructive ones are in "More actions": Force re-deploy (T2: the saved
 * draft, else the committed file, every image pulled and every container
 * recreated), Take down (T2), Stop managing (`stack.unadopt`, T1 with Undo:
 * deploys and history stop, files and containers stay) and, last and set
 * apart, Remove (T3). A line under the buttons says what Update and Force
 * re-deploy deploy, and that unsaved edits on screen (`unsaved`) aren't
 * part of either.
 *
 * Remove opens its own review first: it names the folder that goes and the
 * bind-mounted data inside it, and asks whether the named volumes go too.
 * The typed confirm that follows is the only typed name.
 *
 * An action the node's policy refuses (`refuses`, else the detail's) or the
 * hub refuses on drift stays in place, aria-disabled, with the reason shown.
 * Stop, Restart and Take down of a stack Cha Dash runs in or is reached
 * through (stack-hub.ts, from the live graph) say first that this page will
 * go away. A control that turns disabled keeps focus; one that disappears
 * hands it to the menu, the first action, or the status line, never <body>.
 *
 * Move (StackMove.vue, its review) is in More actions for a stack adopted
 * in place, with a sentence saying why it's there. Every action plans first, so the dialog its tier asks for shows
 * the containers, what depends on them and the volumes.
 *
 * Placed by the stack's page (StackEditor.vue) under the file's path.
 */
import { computed, nextTick, onBeforeUpdate, onUpdated, ref, useId, useTemplateRef, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import UiButton from '../ui/Button.vue';
import UiDialog from '../ui/Dialog.vue';
import UiField from '../ui/Field.vue';
import UiMenu from '../ui/Menu.vue';
import StackMove from './StackMove.vue';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import { bindMountsInside, lifecycleOffers, redeploySource, removeParams, targetOf, type LifecycleOffer, type StackDetail } from './stacks';
import { hubPathWords } from './fleet';
import { hubPathWarning, hubStackRole, hubWarning } from './stack-hub';

const props = defineProps<{
  detail: StackDetail;
  /** A task is running on the stack. */
  busy?: boolean;
  /** The editor has edits that aren't saved: what deploys is the saved draft or the committed file. */
  unsaved?: boolean;
  /** Actions the node's policy refuses → its reason (the hub's `refuses`); the detail's when absent. */
  refuses?: Record<string, string> | undefined;
}>();

const ui = useUi();
const live = useLive();
const uid = useId();
const name = computed(() => props.detail.name);
const target = computed(() => targetOf(props.detail.node, props.detail.name));
const canAct = computed(() => ui.can.value.act('T1'));
const managed = computed(() => props.detail.managed && !props.detail.protected);
const inPlace = computed(() => managed.value && props.detail.location === 'external');
const refuses = computed(() => props.refuses ?? props.detail.refuses);

const offers = computed(() =>
  lifecycleOffers({ ...props.detail, ...(refuses.value ? { refuses: refuses.value } : {}) }, { unsaved: !!props.unsaved }).filter((o) => ui.can.value.act(o.tier)),
);
const COMMON = new Set<LifecycleOffer['action']>(['stack.update', 'stack.stop', 'stack.start', 'stack.restart']);
const buttons = computed(() => offers.value.filter((o) => COMMON.has(o.action)));
const rare = computed(() => offers.value.filter((o) => !COMMON.has(o.action) && o.action !== 'stack.remove'));
const removal = computed(() => offers.value.find((o) => o.action === 'stack.remove'));
const unadopt = computed(() => (managed.value && canAct.value ? { blocked: refuses.value?.['stack.unadopt'] } : undefined));
/** Move into the stacks root: a stack adopted where it is. */
const moveable = computed(() => inPlace.value && canAct.value);
const hasMenu = computed(() => rare.value.length > 0 || !!removal.value || !!unadopt.value || moveable.value);
const mover = useTemplateRef<{ review: () => Promise<void> }>('mover');

/** The reasons shown under the buttons, one line each, by the id a button points at. */
const whys = computed(() => [...new Set(buttons.value.map((o) => o.blocked).filter((w): w is string => !!w))]);
const whyId = (why: string | undefined) => (why ? `${uid}-why-${whys.value.indexOf(why)}` : undefined);

/** What Update and Force re-deploy deploy, said before the click. */
const deploys = computed(() => {
  const up = offers.value.some((o) => o.action === 'stack.update');
  const re = offers.value.some((o) => o.action === 'stack.redeploy');
  if (!up && !re) return '';
  const said =
    up && re && !props.detail.draft
      ? 'Update images and Force re-deploy use the committed file.'
      : `${[up ? 'Update images uses the committed file' : '', re ? `Force re-deploy ships ${redeploySource(props.detail)}` : ''].filter(Boolean).join('; ')}.`;
  return props.unsaved ? `${said} The edits on screen aren’t saved, so ${up && re ? 'neither includes' : 'it doesn’t include'} them.` : said;
});

const role = computed(() => hubStackRole(live.graph.value, { name: props.detail.name, path: props.detail.path }));
/** Else the list page's rule (hubPathWords: the router, a dependency), so Stop asks on both pages alike. */
const pathWhy = computed(() => (role.value ? '' : hubPathWords(live.graph.value, { node: props.detail.node }, props.detail.name)));
/** Why this action takes Cha Dash away, or '' when the Home Graph doesn't say so. */
function hubText(action: 'stack.stop' | 'stack.restart' | 'stack.down' | 'stack.remove'): string {
  if (role.value) return hubWarning(role.value, action, name.value);
  return pathWhy.value ? hubPathWarning(pathWhy.value, action, name.value) : '';
}
const off = (o: { blocked?: string | undefined }) => !!props.busy || !!o.blocked;

// ── running ──

const hubAsk = ref<{ offer: LifecycleOffer; text: string }>();
const removing = ref(false);
const withVolumes = ref(false);
const volumes = computed(() => props.detail.volumes ?? []);
const binds = computed(() => (props.detail.location === 'external' ? [] : bindMountsInside(props.detail.content ?? '', props.detail.path)));
/** What the hub says git doesn't hold in the folder (`untracked`): gone for good. */
const untracked = computed(() => (props.detail.location === 'external' ? [] : (props.detail.untracked ?? [])));

const root = useTemplateRef<HTMLElement>('root');
const status = useTemplateRef<HTMLElement>('status');
/** Where focus goes back to when a dialog of ours closes. */
let opener: HTMLElement | null = null;

function remember(): void {
  const a = document.activeElement as HTMLElement | null;
  opener = a && root.value?.contains(a) && !a.closest('.menu-pop') ? a : null;
}

function run(o: LifecycleOffer): void {
  if (off(o)) return;
  if (o.action === 'stack.remove') {
    remember();
    withVolumes.value = false;
    removing.value = true;
    return;
  }
  const text = o.action === 'stack.stop' || o.action === 'stack.restart' ? hubText(o.action) : '';
  if (text) {
    remember();
    hubAsk.value = { offer: o, text };
    return;
  }
  go(o);
}

function go(o: LifecycleOffer, params?: Record<string, unknown>, label = o.label): void {
  const detail = o.action === 'stack.down' ? hubText('stack.down') || undefined : undefined;
  void ui.runAction({ action: o.action, target: target.value, label, tier: o.tier, ...(params ? { params } : {}), ...(detail ? { detail } : {}) });
}

/** A menu item: closes the menu (focus back on its trigger), then runs. A disabled one does nothing. */
function pick(o: LifecycleOffer, close: (refocus?: boolean) => void): void {
  if (off(o)) return;
  close(true);
  run(o);
}

function move(close: (refocus?: boolean) => void): void {
  if (props.busy) return;
  close(true);
  void mover.value?.review();
}

function stopManaging(close: (refocus?: boolean) => void): void {
  if (props.busy || unadopt.value?.blocked) return;
  close(true);
  void ui.runAction({ action: 'stack.unadopt', target: target.value, label: `Stop managing ${name.value}`, tier: 'T1' });
}

function confirmHub(): void {
  const ask = hubAsk.value;
  closeHub();
  if (ask) go(ask.offer);
}

function closeHub(): void {
  hubAsk.value = undefined;
  void refocus();
}

function confirmRemove(): void {
  const o = removal.value;
  const vols = withVolumes.value && volumes.value.length > 0;
  closeRemove();
  if (!o || off(o)) return;
  go(o, removeParams(name.value, vols), vols ? `${o.label} and its volumes` : o.label);
}

function closeRemove(): void {
  removing.value = false;
  void refocus();
}

// ── focus ──

const menuTrigger = () => root.value?.querySelector<HTMLElement>('.skl-more') ?? null;

/** The sensible place for focus: where it came from, the menu, the first action, else the status line. */
async function refocus(): Promise<void> {
  await nextTick();
  const el = [opener, menuTrigger(), root.value?.querySelector<HTMLElement>('.skl-acts button'), status.value].find((e) => e?.isConnected);
  opener = null;
  el?.focus();
}

/** Cha Dash stopped managing this stack while the page was open: said, and focus can land here. */
const released = ref(false);
watch(managed, (now, was) => {
  if (was && !now && !props.detail.protected) released.value = true;
  if (now) released.value = false;
});

let hadFocus = false;
onBeforeUpdate(() => {
  const a = document.activeElement;
  hadFocus = !!a && !!root.value?.contains(a);
});
onUpdated(() => {
  if (!hadFocus) return;
  hadFocus = false;
  const a = document.activeElement;
  // Focus left with a control that went away (not into a dialog or another control).
  if (!a || a === document.body || !a.isConnected) void refocus();
});
</script>

<template>
  <div ref="root" class="skm-root">
    <div v-if="detail.moved_from" class="st-note attn skg-copy" role="note">
      <Glyph kind="attn" />
      <span>A copy stays at <span class="st-mono">{{ detail.moved_from }}</span>; the tool that wrote it may still deploy it.</span>
    </div>
    <p v-if="released" ref="status" class="st-meta skm-status" tabindex="-1" role="status">
      Cha Dash doesn’t manage {{ detail.name }} now. Its files and containers stay where they are.
    </p>
    <div v-if="buttons.length || hasMenu" class="skl">
      <span class="st-acts skl-acts" role="group" :aria-label="`${detail.name}’s containers`">
        <UiButton
          v-for="o in buttons"
          :key="o.action === 'stack.stop' || (o.action === 'stack.start' && detail.status !== 'partial') ? 'toggle' : o.action"
          size="sm"
          variant="ghost"
          :aria-disabled="off(o) ? 'true' : undefined"
          :aria-busy="busy || undefined"
          :aria-describedby="whyId(o.blocked)"
          :aria-label="o.label"
          :title="o.about"
          @click="run(o)"
        >
          {{ o.text }}<span class="tier">{{ o.tier }}</span>
        </UiButton>
        <UiMenu v-if="hasMenu" variant="ghost" size="sm" class="skl-more" :label="`More actions for ${detail.name}`" pop-class="skl-pop">
          <template #trigger>
            More actions<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
          </template>
          <template #default="{ close }">
          <div role="menu" :aria-label="`More actions for ${detail.name}`">
            <button
              v-for="o in rare"
              :key="o.action"
              type="button"
              role="menuitem"
              class="menu-item skl-item"
              tabindex="-1"
              :aria-disabled="off(o) ? 'true' : undefined"
              :aria-labelledby="`${uid}-${o.action}-t`"
              :aria-describedby="`${uid}-${o.action}-d`"
              @click="pick(o, close)"
            >
              <span class="skl-item-h"><span :id="`${uid}-${o.action}-t`">{{ o.text }}</span><span class="skl-tier">{{ o.tier }}</span></span>
              <span :id="`${uid}-${o.action}-d`" class="skl-item-d">{{ o.blocked ?? o.about }}</span>
            </button>
            <button
              v-if="moveable"
              type="button"
              role="menuitem"
              aria-haspopup="dialog"
              class="menu-item skl-item"
              tabindex="-1"
              :aria-disabled="busy ? 'true' : undefined"
              :aria-labelledby="`${uid}-move-t`"
              :aria-describedby="`${uid}-move-d`"
              @click="move(close)"
            >
              <span class="skl-item-h"><span :id="`${uid}-move-t`">Move into the stacks root</span><span class="skl-tier">T1</span></span>
              <span :id="`${uid}-move-d`" class="skl-item-d">Copies the file and its .env into the root, where Cha Dash keeps the rest. Nothing restarts.</span>
            </button>
            <button
              v-if="unadopt"
              type="button"
              role="menuitem"
              class="menu-item skl-item"
              tabindex="-1"
              :aria-disabled="busy || unadopt.blocked ? 'true' : undefined"
              :aria-labelledby="`${uid}-unadopt-t`"
              :aria-describedby="`${uid}-unadopt-d`"
              @click="stopManaging(close)"
            >
              <span class="skl-item-h"><span :id="`${uid}-unadopt-t`">Stop managing</span><span class="skl-tier">T1</span></span>
              <span :id="`${uid}-unadopt-d`" class="skl-item-d">{{
                unadopt.blocked ?? 'Cha Dash stops deploying it and keeping its history. Its files and containers stay, and it shows under Running here, not managed yet.'
              }}</span>
            </button>
            <template v-if="removal">
              <div class="menu-sep" role="separator"></div>
              <button
                type="button"
                role="menuitem"
                aria-haspopup="dialog"
                class="menu-item skl-item danger"
                tabindex="-1"
                :aria-disabled="off(removal) ? 'true' : undefined"
                :aria-labelledby="`${uid}-remove-t`"
                :aria-describedby="`${uid}-remove-d`"
                @click="pick(removal, close)"
              >
                <span class="skl-item-h"><span :id="`${uid}-remove-t`">Remove</span><span class="skl-tier">T3</span></span>
                <span :id="`${uid}-remove-d`" class="skl-item-d">{{ removal.blocked ?? removal.about }}</span>
              </button>
            </template>
          </div>
          </template>
        </UiMenu>
      </span>
      <p v-for="w in whys" :id="whyId(w)" :key="w" class="st-meta skl-why"><Glyph kind="attn" />{{ w }}</p>
      <p v-if="deploys" class="st-meta skl-deploys">{{ deploys }}</p>
    </div>
    <div v-if="moveable" class="skg">
      <p class="st-meta">Adopted where it is. Move into the stacks root, in More actions, brings the file where Cha Dash keeps the rest; nothing restarts.</p>
      <StackMove ref="mover" bare :node="detail.node" :name="detail.name" :from-path="`${detail.path}/${detail.file}`" />
    </div>

    <UiDialog v-if="hubAsk" size="sm" class="skh" :title="`${hubAsk.offer.text} ${detail.name}?`" close-label="Cancel" @close="closeHub">
      <p class="st-lede">{{ hubAsk.text }}</p>
      <template #foot>
        <UiButton @click="closeHub">Cancel</UiButton>
        <UiButton variant="danger" @click="confirmHub">{{ hubAsk.offer.text }} {{ detail.name }}<span class="tier">T1</span></UiButton>
      </template>
    </UiDialog>

    <UiDialog v-if="removing && removal" size="md" class="skr" :title="`Remove ${detail.name}?`" close-label="Cancel" @close="closeRemove">
      <template v-if="detail.location === 'external'">
        <p class="st-lede">
          Remove takes {{ detail.name }} down and Cha Dash stops managing it. Its files stay at <span class="st-mono">{{ detail.path }}</span>.
        </p>
      </template>
      <template v-else>
        <p class="st-lede">
          Remove takes {{ detail.name }} down, then deletes its folder <span class="st-mono">{{ detail.path }}</span> and everything in it.
        </p>
        <div class="st-note attn skr-lost" role="note">
          <Glyph kind="attn" />
          <span>
            <template v-if="binds.length">
              That includes the data its containers keep there through bind mounts:
              <template v-for="(b, i) in binds" :key="b"><span class="st-mono">{{ b }}</span>{{ i < binds.length - 1 ? ', ' : '' }}</template>.
            </template>
            <template v-else>That includes anything its containers wrote into the folder.</template>
            <template v-if="untracked.length">
              Git doesn’t hold
              <template v-for="(u, i) in untracked" :key="u"><span class="st-mono">{{ u }}</span>{{ i < untracked.length - 1 ? ', ' : '' }}</template>, so
              {{ untracked.length === 1 ? 'it is' : 'they are' }} deleted for good.
            </template>
            <template v-else> It can’t be restored.</template>
          </span>
        </div>
        <p class="st-meta">Undo brings back only what git holds (the compose file) and the .env files, which the node keeps for 30 days.</p>
      </template>
      <div v-if="hubText('stack.remove')" class="st-note attn" role="note"><Glyph kind="attn" /><span>{{ hubText('stack.remove') }}</span></div>
      <UiField
        v-if="volumes.length"
        check
        :label="`Also delete its named volumes: ${volumes.join(', ')}`"
        :help="withVolumes ? 'The data in them is deleted for good.' : 'Left unticked, they stay on the node.'"
        v-slot="{ control }"
      >
        <input v-bind="control" v-model="withVolumes" type="checkbox" />
      </UiField>
      <p class="st-meta">Next, you type its name to confirm.</p>
      <template #foot>
        <UiButton @click="closeRemove">Cancel</UiButton>
        <UiButton variant="danger" @click="confirmRemove">{{ withVolumes && volumes.length ? 'Continue: remove it and its volumes' : 'Continue: remove it' }}</UiButton>
      </template>
    </UiDialog>
  </div>
</template>

<style>
.skm-root {
  display: contents;
}
.skg {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.skg .st-meta {
  flex: 1 1 18rem;
  margin: 0;
}
.skl {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
}
.skl-acts {
  margin: 0;
}
.skl .st-meta,
.skm-status {
  margin: 0;
}
.skl-why {
  display: flex;
  gap: 6px;
  align-items: flex-start;
}
.skl-why .g {
  margin-top: 2px;
}
.skl-more svg {
  width: 12px;
  height: 12px;
  stroke: currentColor;
  fill: none;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.menu-pop.skl-pop {
  width: min(20rem, calc(100vw - 16px));
}
.skl-pop .skl-item {
  flex-direction: column;
  align-items: flex-start;
  gap: 2px;
  padding: 6px 8px;
}
.skl-pop .skl-item-h {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-weight: var(--weight-medium);
}
.skl-pop .skl-tier {
  padding: 2px 3px;
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-xs);
  font: 600 9px/1 var(--font-num);
  letter-spacing: 0.06em;
  color: var(--text-2);
}
.skl-pop .skl-item-d {
  color: var(--text-2);
  font-size: var(--type-caption);
  line-height: 1.35;
  white-space: normal;
}
.skl-pop .skl-item.danger .skl-item-h {
  color: var(--down-text);
}
.skl-pop .skl-item[aria-disabled='true'] {
  cursor: not-allowed;
}
.skl-pop .skl-item[aria-disabled='true'] .skl-item-h {
  color: var(--text-3);
}
.skr .st-lede,
.skr .st-meta,
.skh .st-lede {
  margin: 0 0 var(--space-3);
}
.skr .st-note {
  margin-bottom: var(--space-3);
}
.skg-copy .st-mono {
  overflow-wrap: anywhere;
}
</style>
