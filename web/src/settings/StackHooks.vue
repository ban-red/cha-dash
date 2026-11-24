<script setup lang="ts">
/**
 * Deploy webhooks (ADR-0021): a hook belongs to a remote and branch, and one
 * push to it makes every stack that follows them check at once. A webhook is
 * a poke, never a payload: Cha Dash only reads the push's ref, then fetches
 * for itself.
 *
 * The secret is shown once, when the hook is made or rotated, until Done.
 * Before a hook is made, the form names the stacks it would reach, warns
 * when it would reach none, and lists exactly which of your stacks "deploy
 * on push" would switch. Switching needs a step-up.
 */
import { computed, onMounted, ref, useId } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { ago, absolute, plural } from '../lib/format';
import { hubWords } from '../lib/actions';
import { focusFirst } from '../lib/focus';
import { useLeaveGuard } from '../lib/leave';
import { navigate, stackPath } from '../lib/router';
import { StepUpCancelled } from '../stores/actions';
import { useSession } from '../stores/session';
import { useUi } from '../stores/ui';
import { copyText } from './recipe';
import HookSecret from './HookSecret.vue';
import {
  DEPLOY_ON_PUSH_WORDS,
  MODE_WORDS,
  SENDERS,
  STATE_WORDS,
  andList,
  createHook,
  deleteHook,
  followsOf,
  hookURL,
  listFollows,
  listHooks,
  rotateHook,
  senderLabel,
  stackOn,
  type Follow,
  type HookCreated,
  type HookSender,
  type HookView,
} from './sync';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';

const ui = useUi();
const session = useSession();
const uid = useId();
const now = ref(Date.now());

const hooks = ref<HookView[]>([]);
const status = ref<'loading' | 'ready' | 'error'>('loading');
const loadError = ref('');

async function load(): Promise<void> {
  try {
    hooks.value = await listHooks();
    status.value = 'ready';
    now.value = Date.now();
  } catch (err) {
    status.value = 'error';
    loadError.value = hubWords(err, 'Webhooks couldn’t be loaded.');
  }
}

// ── the secret, once ──

const fresh = ref<{ hook: HookView; secret: string; rotated: boolean; notSwitched?: HookCreated['not_switched'] }>();

async function copy(text: string): Promise<void> {
  if (!(await copyText(text))) ui.toast('Couldn’t copy. Select it and copy it yourself.', 'error');
  else ui.toast('Copied the webhook URL.');
}

function done(): void {
  const id = fresh.value?.hook.id;
  fresh.value = undefined;
  void focusFirst(id ? `${uid}-rot-${id}` : `${uid}-add`, 'skh-h');
}

// ── which stacks follow the remote and branch in the form ──

const follows = ref<{ follows: Follow[]; complete: boolean }>();
const followsState = ref<'idle' | 'loading' | 'ready' | 'error'>('idle');
let followsRun = 0;

async function loadFollows(): Promise<void> {
  const run = ++followsRun;
  followsState.value = 'loading';
  try {
    const f = await listFollows();
    if (run !== followsRun) return;
    follows.value = f;
    followsState.value = 'ready';
  } catch {
    if (run !== followsRun) return;
    follows.value = undefined;
    followsState.value = 'error';
  }
}

// ── create ──

const adding = ref(false);
const url = ref('');
const branch = ref('main');
const sender = ref<HookSender>('github');
const deployOnPush = ref(false);
/** Your stacks unticked under deploy on push: left as they are. */
const leftOut = ref(new Set<string>());
const errors = ref<Record<string, string>>({});
const formError = ref('');
const saving = ref(false);

function startAdd(): void {
  adding.value = true;
  url.value = '';
  branch.value = 'main';
  sender.value = 'github';
  deployOnPush.value = false;
  leftOut.value = new Set();
  errors.value = {};
  formError.value = '';
  void loadFollows();
  void focusFirst(`${uid}-url`);
}

// A remote typed and not made yet: leaving asks. No Save there: a new
// webhook shows its secret once, and may ask for a step-up.
useLeaveGuard({
  when: () => adding.value && !!url.value.trim(),
  what: () => 'The new webhook',
});

function cancelAdd(): void {
  adding.value = false;
  void focusFirst(`${uid}-add`);
}

function urlProblem(u: string): string {
  if (!u) return 'Give the remote’s address, as Follow git has it.';
  if (!/^(https?|ssh):\/\/[^/]/i.test(u)) return 'Start with https://, http:// or ssh://.';
  if (/^[a-z]+:\/\/[^/]*@/i.test(u)) return 'Leave the user and password out of the address.';
  return '';
}

/** The stacks the hook in the form would reach, once the remote and branch read right and the follows are in. */
const reach = computed<Follow[] | undefined>(() => {
  if (followsState.value !== 'ready' || !follows.value) return undefined;
  if (urlProblem(url.value.trim()) || !branch.value.trim()) return undefined;
  return followsOf(follows.value.follows, url.value, branch.value);
});
const filled = computed(() => !urlProblem(url.value.trim()) && !!branch.value.trim());

const me = computed(() => session.state.user?.id);
/** What deploy on push would do to each stack it reaches: the hub switches only the caller's own, and only those that ask. */
const willSwitch = computed(() => (reach.value ?? []).filter((y) => y.mode === 'ask' && !!me.value && y.owner?.id === me.value));
const followKey = (y: Follow) => `${y.node}/${y.stack}`;
/** The ones still ticked: what deploy on push switches. */
const chosen = computed(() => willSwitch.value.filter((y) => !leftOut.value.has(followKey(y))));
function toggleSwitch(y: Follow, on: boolean): void {
  const next = new Set(leftOut.value);
  if (on) next.delete(followKey(y));
  else next.add(followKey(y));
  leftOut.value = next;
}
const alreadyDeploy = computed(() => (reach.value ?? []).filter((y) => y.mode === 'deploy'));
const othersLeft = computed(() => (reach.value ?? []).filter((y) => y.mode === 'ask' && !(me.value && y.owner?.id === me.value)));

const followWords = (y: Follow) => `${stackOn(y)} (${MODE_WORDS[y.mode]}${y.state === 'active' ? '' : `, ${STATE_WORDS[y.state].label}`})`;

async function create(): Promise<void> {
  if (saving.value) return;
  const e: Record<string, string> = {};
  const u = url.value.trim();
  const up = urlProblem(u);
  if (up) e.url = up;
  if (!branch.value.trim()) e.branch = 'Name the branch.';
  errors.value = e;
  formError.value = '';
  if (Object.keys(e).length) {
    void focusFirst(`${uid}-${Object.keys(e)[0]}`);
    return;
  }
  saving.value = true;
  // When the form could list them, only the ticked ones switch; otherwise the hub switches all of yours.
  const only = deployOnPush.value && reach.value ? chosen.value.map((y) => ({ node: y.node, stack: y.stack })) : undefined;
  const predicted = deployOnPush.value ? (reach.value ? chosen.value : willSwitch.value).map(stackOn) : [];
  try {
    const req = { url: u, branch: branch.value.trim(), sender: sender.value, ...(deployOnPush.value ? { deploy_on_push: true } : {}), ...(only ? { only } : {}) };
    const res = await ui.withStepUp(deployOnPush.value ? 'Make a webhook that deploys on push' : 'Make a webhook', () => createHook(req));
    adding.value = false;
    fresh.value = { hook: { ...res.hook, syncs: res.hook.syncs ?? [] }, secret: res.secret, rotated: false, notSwitched: res.not_switched };
    if (res.switched) {
      const n = res.switched;
      ui.toast(predicted.length === n ? `${andList(predicted)} now deploy${n === 1 ? 's' : ''} on push.` : `Switched ${plural(n, 'stack')} to deploy on push.`);
    }
    await load();
    void focusFirst(`${uid}-fresh-h`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) formError.value = hubWords(err, 'The webhook wasn’t made.');
  } finally {
    saving.value = false;
  }
}

// ── rotate and delete ──

const confirm = ref<{ id: string; what: 'rotate' | 'delete' }>();
const busy = ref('');
const rowError = ref<Record<string, string>>({});

function ask(h: HookView, what: 'rotate' | 'delete'): void {
  confirm.value = { id: h.id, what };
  void focusFirst(`${uid}-cc-${h.id}`);
}

function cancel(h: HookView): void {
  const what = confirm.value?.what ?? 'rotate';
  confirm.value = undefined;
  void focusFirst(`${uid}-${what === 'rotate' ? 'rot' : 'del'}-${h.id}`);
}

async function rotate(h: HookView): Promise<void> {
  if (busy.value) return;
  busy.value = h.id;
  rowError.value = { ...rowError.value, [h.id]: '' };
  try {
    const res = await ui.withStepUp('Rotate a webhook’s secret', () => rotateHook(h.id));
    confirm.value = undefined;
    fresh.value = { hook: { ...res.hook, syncs: res.hook.syncs ?? [] }, secret: res.secret, rotated: true };
    await load();
    void focusFirst(`${uid}-fresh-h`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) rowError.value = { ...rowError.value, [h.id]: hubWords(err, 'The secret wasn’t rotated.') };
  } finally {
    busy.value = '';
  }
}

async function remove(h: HookView): Promise<void> {
  if (busy.value) return;
  busy.value = h.id;
  rowError.value = { ...rowError.value, [h.id]: '' };
  try {
    await ui.withStepUp('Delete a webhook', () => deleteHook(h.id));
    confirm.value = undefined;
    if (fresh.value?.hook.id === h.id) fresh.value = undefined;
    ui.toast('Webhook deleted. The stacks that follow that branch keep checking every few minutes.');
    await load();
    void focusFirst('skh-h');
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) rowError.value = { ...rowError.value, [h.id]: hubWords(err, 'The webhook wasn’t deleted.') };
  } finally {
    busy.value = '';
  }
}

const syncMode = (s: HookView['syncs'][number]) => `${MODE_WORDS[s.mode]}${s.state === 'active' ? '' : `, ${STATE_WORDS[s.state].label}`}`;

function openStack(s: { node: string; stack: string }): void {
  navigate(stackPath(s.node, s.stack));
}

onMounted(load);
</script>

<template>
  <section id="stack-hooks" class="st-section" aria-labelledby="skh-h">
    <header>
      <h3 id="skh-h" tabindex="-1">Deploy webhooks</h3>
      <UiButton v-if="status === 'ready' && !adding" :id="`${uid}-add`" size="sm" @click="startAdd">New webhook</UiButton>
    </header>
    <p class="st-lede">
      A webhook tells Cha Dash a branch changed, so every stack that follows it checks at once instead of at its next check. Cha Dash reads only which branch was
      pushed, then fetches for itself.
    </p>

    <!-- the secret, once -->
    <HookSecret v-if="fresh" :hook="fresh.hook" :secret="fresh.secret" :rotated="fresh.rotated" :not-switched="fresh.notSwitched" :heading-id="`${uid}-fresh-h`" @done="done" />

    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ loadError }}</span>
      <UiButton size="sm" @click="load">Try again</UiButton>
    </div>
    <p v-else-if="!hooks.length && !adding" class="st-meta skh-empty">No webhooks. Stacks that follow git check every few minutes; a webhook makes them follow a push at once.</p>
    <ul v-else-if="hooks.length" class="st-list" aria-label="Deploy webhooks">
      <li v-for="h in hooks" :key="h.id">
        <div class="st-row skh-row">
          <Glyph :kind="h.failures ? 'attn' : h.last_used_at ? 'ok' : 'off'" />
          <span class="skh-main">
            <span class="t"><span class="st-mono skh-wrap">{{ h.url }}</span> · <span class="st-mono">{{ h.branch }}</span> <span class="chip">{{ senderLabel(h.sender) }}</span></span>
            <span class="m st-mono skh-wrap">{{ hookURL(h.path) }}</span>
            <span class="m skh-m">
              <template v-if="h.syncs.length">Triggers <template v-for="(s, i) in h.syncs" :key="`${s.node}/${s.stack}`"><template v-if="i">, </template><a :href="stackPath(s.node, s.stack)" @click.prevent="openStack(s)">{{ stackOn(s) }}</a> ({{ syncMode(s) }})</template></template>
              <template v-else>Triggers nothing yet: no stack follows this branch</template>
              ·
              <template v-if="h.last_used_at">last used <span :title="absolute(h.last_used_at)">{{ ago(h.last_used_at, now) }}</span></template>
              <template v-else>never used</template>
              <template v-if="h.failures"> · {{ plural(h.failures, 'refused request') }}</template>
            </span>
            <span v-if="rowError[h.id]" class="err" role="alert">{{ rowError[h.id] }}</span>
          </span>
          <span class="end">
            <UiButton variant="ghost" size="sm" :aria-label="`Copy the webhook URL for ${h.branch} in ${h.url}`" @click="copy(hookURL(h.path))">Copy URL</UiButton>
            <template v-if="confirm?.id !== h.id">
              <UiButton :id="`${uid}-rot-${h.id}`" variant="ghost" size="sm" :aria-label="`Rotate the secret of the webhook for ${h.branch} in ${h.url}`" @click="ask(h, 'rotate')">Rotate</UiButton>
              <UiButton :id="`${uid}-del-${h.id}`" variant="ghost" size="sm" :aria-label="`Delete the webhook for ${h.branch} in ${h.url}`" @click="ask(h, 'delete')">Delete</UiButton>
            </template>
          </span>
        </div>
        <div v-if="confirm?.id === h.id" class="st-confirm skh-confirm" role="group" :aria-label="confirm.what === 'rotate' ? 'Rotate the secret?' : 'Delete the webhook?'">
          <span v-if="confirm.what === 'rotate'">Rotate the secret? The old one stops working at once, so pushes aren’t heard until you paste the new one into the webhook.</span>
          <span v-else>Delete this webhook? The stacks that follow {{ h.branch }} keep checking every few minutes.</span>
          <UiButton
            variant="danger-solid"
            size="sm"
            :aria-disabled="busy === h.id ? 'true' : undefined"
            :aria-busy="busy === h.id || undefined"
            @click="confirm.what === 'rotate' ? rotate(h) : remove(h)"
          >
            {{ confirm.what === 'rotate' ? 'Rotate' : 'Delete' }}
          </UiButton>
          <UiButton :id="`${uid}-cc-${h.id}`" size="sm" @click="cancel(h)">Cancel</UiButton>
        </div>
      </li>
    </ul>

    <form v-if="adding" class="st-form skh-form" novalidate :aria-labelledby="`${uid}-fh`" @submit.prevent="create">
      <h4 :id="`${uid}-fh`" class="sk-sub">New webhook</h4>
      <UiField :id="`${uid}-url`" label="Remote" help="As Follow git has it; .git, a trailing / and the default port don’t matter." :error="errors.url" v-slot="{ control }">
        <input v-bind="control" v-model="url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://git.example/ops/stacks.git" />
      </UiField>
      <div class="skh-fields">
        <UiField :id="`${uid}-branch`" label="Branch" :error="errors.branch" v-slot="{ control }">
          <input v-bind="control" v-model="branch" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" />
        </UiField>
        <UiField label="Sent by" help="It checks only that sender’s header." v-slot="{ control }">
          <select v-bind="control" v-model="sender">
            <option v-for="s in SENDERS" :key="s.id" :value="s.id">{{ s.label }}</option>
          </select>
        </UiField>
      </div>

      <!-- which stacks it reaches, before it's made -->
      <div :id="`${uid}-reach`" class="skh-reach" aria-live="polite">
        <template v-if="filled">
          <p v-if="followsState === 'loading'" class="st-meta">Looking for the stacks that follow it…</p>
          <p v-else-if="followsState === 'error'" class="st-meta">Cha Dash couldn’t list the stacks that follow git, so it can’t say which this webhook reaches.</p>
          <p v-else-if="reach && reach.length" class="st-meta">A push to {{ branch.trim() }} makes {{ andList(reach.map(stackOn)) }} check at once.</p>
          <p v-else-if="reach" class="st-note attn skh-nomatch" role="note">
            <Glyph kind="attn" /><span
              >No stack follows {{ branch.trim() }} in this remote yet, so a push would change nothing. Check that the remote and branch match the ones in Follow
              git, or make it now and follow git later.<template v-if="!follows?.complete"> Some nodes couldn’t be read, so a stack on them may follow it.</template></span
            >
          </p>
        </template>
      </div>

      <UiField check label="Switch your stacks that follow it to deploy on push" :help="`${DEPLOY_ON_PUSH_WORDS} Asks you to confirm it’s you.`" v-slot="{ control }">
        <input v-bind="control" v-model="deployOnPush" type="checkbox" :aria-describedby="`${control['aria-describedby'] ?? ''} ${uid}-switch`.trim()" />
      </UiField>
      <div :id="`${uid}-switch`" class="skh-switch" aria-live="polite">
        <template v-if="deployOnPush && filled && reach">
          <fieldset v-if="willSwitch.length" class="skh-would">
            <legend><b>Switch to deploy on push</b> (untick any to leave it as it is):</legend>
            <UiField v-for="y in willSwitch" :key="followKey(y)" check :label="followWords(y)" v-slot="{ control }">
              <input v-bind="control" type="checkbox" :checked="!leftOut.has(followKey(y))" @change="toggleSwitch(y, ($event.target as HTMLInputElement).checked)" />
            </UiField>
            <p v-if="!chosen.length" class="st-meta">None ticked: the webhook is made, and no stack changes.</p>
          </fieldset>
          <p v-else class="st-meta">None of your stacks that follow it would change.</p>
          <p v-if="alreadyDeploy.length" class="st-meta">Already deploy on push: {{ alreadyDeploy.map(stackOn).join(', ') }}.</p>
          <p v-if="othersLeft.length" class="st-meta">Left as they are, because other admins own them: {{ othersLeft.map(stackOn).join(', ') }}.</p>
        </template>
        <p v-else-if="deployOnPush && filled && followsState === 'error'" class="st-meta">Cha Dash can’t say which of your stacks would switch. It names them once the webhook is made.</p>
      </div>

      <p v-if="formError" class="err" role="alert">{{ formError }}</p>
      <div class="st-acts">
        <UiButton type="submit" variant="primary" :aria-disabled="saving ? 'true' : undefined" :aria-busy="saving || undefined">{{ saving ? 'Making…' : 'Make webhook' }}</UiButton>
        <UiButton variant="ghost" @click="cancelAdd">Cancel</UiButton>
      </div>
    </form>
  </section>
</template>

<style>
.skh-row {
  grid-template-columns: auto minmax(0, 1fr) auto;
}
.skh-row .t {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
/* The row's facts are what people read before Rotate or Delete: never cut them off. */
.skh-row .m.skh-m {
  display: block;
  -webkit-line-clamp: unset;
  line-clamp: unset;
  overflow: visible;
}
.skh-wrap {
  overflow-wrap: anywhere;
}
.skh-confirm {
  margin: 0 var(--space-2) var(--space-3);
}
.skh-form {
  display: grid;
  gap: var(--space-3);
  margin-top: var(--space-3);
}
.skh-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}
.skh-reach:empty,
.skh-switch:empty {
  display: none;
}
.skh-switch p,
.skh-reach p {
  margin: 0;
}
.skh-would {
  display: grid;
  gap: var(--space-1);
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
.skh-would legend {
  padding: 0;
  margin-bottom: var(--space-1);
}
.skh-switch {
  display: grid;
  gap: var(--space-1);
  font-size: var(--type-small);
}
/* On a phone, the buttons go under the row's text so the remote and the hook's path keep the width. */
@media (max-width: 560px) {
  .skh-row {
    grid-template-columns: auto minmax(0, 1fr);
  }
  .skh-row .end {
    grid-column: 2 / -1;
    flex-wrap: wrap;
    white-space: normal;
  }
}
</style>
