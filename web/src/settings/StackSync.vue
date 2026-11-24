<script setup lang="ts">
/**
 * Follow git: one stack follows a branch and path on a git remote (ADR-0021).
 * The node fetches; the hub deploys what it finds through the usual pipeline,
 * either straight away (deploy on push) or as a draft it asks about (draft
 * and ask, the default). While a stack follows git, its editor is read-only.
 *
 * The remote's credential is write-only: the hub only says whether one is
 * saved, and an empty box keeps it. An SSH remote's host key is pinned from
 * a Test, so a fetch never talks to a host the admin didn't confirm.
 *
 * Making deploy on push, changing the URL, and taking over someone else's
 * follow need a step-up: `ui.withStepUp` asks and tries once more. Saving or
 * resuming another admin's follow makes you its owner, so the form says so
 * first and the step-up names it as a takeover. Starting to follow while the
 * editor has unsaved edits or a draft from the web (`replaces`) says first
 * that git's file replaces them, and the button says so too.
 *
 * Without a webhook, the section offers to make one for this remote and
 * branch, so nobody types them twice; Deploy webhooks manages it after.
 */
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { ago, absolute } from '../lib/format';
import { hubWords } from '../lib/actions';
import { focusFirst } from '../lib/focus';
import { useLeaveGuard } from '../lib/leave';
import { StepUpCancelled } from '../stores/actions';
import { useSession } from '../stores/session';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import HookSecret from './HookSecret.vue';
import {
  DEFAULT_POLL_MINUTES,
  DEPLOY_ON_PUSH_WORDS,
  MODE_WORDS,
  SENDERS,
  STATE_WORDS,
  checkSync,
  createHook,
  deleteSync,
  getSync,
  hookURL,
  putSync,
  resumeSync,
  senderLabel,
  short,
  syncNow,
  type AuthKind,
  type CheckRequest,
  type CheckResult,
  type HookSender,
  type HookView,
  type SyncMode,
  type SyncRequest,
  type SyncView,
} from './sync';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';

const props = withDefaults(
  defineProps<{
    node: string;
    stack: string;
    protected?: boolean;
    protectedReason?: string;
    secretNames?: string[];
    /** What starting to follow throws away (the editor's unsaved edits, a draft from the web), in a sentence; the form says it before Follow. */
    replaces?: string;
  }>(),
  {
    replaces: '',
    protected: false,
    protectedReason: '',
    secretNames: () => [],
  },
);
const emit = defineEmits<{ changed: [sync: SyncView | null] }>();

const ui = useUi();
const live = useLive();
const session = useSession();
const uid = useId();
/** The hub's clock, not the browser's: the Demo Home's runs shifted. */
const now = ref(live.now.value);

const sync = ref<SyncView | null>(null);
const status = ref<'loading' | 'ready' | 'error'>('loading');
const loadError = ref('');

async function load(): Promise<void> {
  try {
    sync.value = await getSync(props.node, props.stack);
    status.value = 'ready';
    now.value = live.now.value;
    void watchCheck();
  } catch (err) {
    status.value = 'error';
    loadError.value = hubWords(err, 'Cha Dash couldn’t read what this stack follows.');
  }
}

/**
 * While the hub checks the remote, read the follow again each second, up to a
 * minute, so the card leaves "Checking now…" and the editor shows the new
 * draft without a reload.
 */
let watching = 0;
let gone = false;
async function watchCheck(): Promise<void> {
  const run = ++watching;
  for (let i = 0; i < 60 && sync.value?.running && run === watching && !gone; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (run !== watching || gone) return;
    try {
      const s = await getSync(props.node, props.stack);
      sync.value = s;
      if (!s?.running) emit('changed', s);
    } catch {
      return;
    }
  }
}
onBeforeUnmount(() => (gone = true));

// ── whose it is ──

/** Saving or resuming someone else's follow makes you its owner: deploys then run as you. */
const takeover = computed(() => !!sync.value && sync.value.owner?.id !== session.state.user?.id);
const ownerName = computed(() => sync.value?.owner?.username ?? '');
const takeoverWords = (verb: string) =>
  ownerName.value ? `${verb} makes you its owner: ${props.stack} will deploy as you, not as ${ownerName.value}.` : `${verb} makes you its owner: ${props.stack} will deploy as you.`;
const takeoverLabel = (what: string) =>
  ownerName.value ? `${what} and take over ${props.stack}’s git follow from ${ownerName.value}` : `${what} and take over ${props.stack}’s git follow`;

// ── the form ──

const editing = ref(false);
const url = ref('');
const branch = ref('main');
const path = ref('');
const authKind = ref<AuthKind>('none');
const username = ref('');
const secret = ref('');
const hostKey = ref('');
const mode = ref<SyncMode>('ask');
const pollMinutes = ref(DEFAULT_POLL_MINUTES);
const allow = ref<string[]>([]);
const errors = ref<Record<string, string>>({});
const formError = ref('');
const saving = ref(false);
/** The form as it opened: typing past it is what leaving would lose. */
const formStart = ref('');
const formState = () => JSON.stringify([url.value, branch.value, path.value, authKind.value, username.value, secret.value, hostKey.value, mode.value, pollMinutes.value, allow.value]);

// No Save in the leave dialog: saving a follow asks for a step-up.
useLeaveGuard({ when: () => editing.value && formState() !== formStart.value, what: () => `Follow git for ${props.stack}` });

const defaultPath = computed(() => `${props.stack}/compose.yaml`);
const allowChoices = computed(() => [...new Set([...props.secretNames, ...allow.value])].sort());

function startEdit(): void {
  const s = sync.value;
  url.value = s?.url ?? '';
  branch.value = s?.branch ?? 'main';
  path.value = s?.path ?? defaultPath.value;
  authKind.value = s?.auth.kind ?? 'none';
  username.value = s?.auth.username ?? '';
  secret.value = '';
  hostKey.value = s?.host_key ?? '';
  mode.value = s?.mode ?? 'ask';
  pollMinutes.value = s ? Math.max(1, Math.round(s.poll_seconds / 60)) : DEFAULT_POLL_MINUTES;
  allow.value = [...(s?.secrets_allow ?? [])];
  errors.value = {};
  formError.value = '';
  tested.value = undefined;
  testError.value = '';
  editing.value = true;
  formStart.value = formState();
  void focusFirst(`${uid}-url`);
}

function cancelEdit(): void {
  editing.value = false;
  secret.value = '';
  void focusFirst(`${uid}-edit`, `${uid}-follow`, `${uid}-h`);
}

/** Whether a secret is already saved for this auth kind (an empty box keeps it). */
const secretSaved = computed(() => !!sync.value?.auth.secret_set && sync.value.auth.kind === authKind.value);

function authBody(): SyncRequest['auth'] {
  const a: SyncRequest['auth'] = { kind: authKind.value };
  if (authKind.value !== 'none') {
    if (username.value.trim()) a.username = username.value.trim();
    if (secret.value) a.secret = secret.value;
  }
  return a;
}

function validate(): boolean {
  const e: Record<string, string> = {};
  const u = url.value.trim();
  if (!u) e.url = 'Give the remote’s address.';
  else if (!/^(https?|ssh):\/\//i.test(u)) e.url = 'Start with https://, http:// or ssh://.';
  else if (/^[a-z]+:\/\/[^/]*@/i.test(u)) e.url = 'Leave the user and password out of the address; put them under Sign-in.';
  if (!branch.value.trim()) e.branch = 'Name the branch to follow.';
  const p = path.value.trim();
  if (!p) e.path = 'Name the compose file in the repository.';
  else if (p.startsWith('/') || p.split('/').includes('..')) e.path = 'A path inside the repository, such as media/compose.yaml.';
  if (authKind.value === 'https' && !username.value.trim()) e.username = 'Give the user the token belongs to.';
  if (authKind.value !== 'none' && !secret.value && !secretSaved.value)
    e.secret = authKind.value === 'ssh' ? 'Paste the private key Cha Dash signs in with.' : 'Paste the token or password.';
  if (authKind.value === 'ssh' && !hostKey.value) e.hostKey = 'Test the remote, then pin the host key it shows.';
  if (!Number.isFinite(pollMinutes.value) || pollMinutes.value < 1 || pollMinutes.value > 1440) e.poll = 'Between 1 and 1440 minutes.';
  errors.value = e;
  return !Object.keys(e).length;
}

async function save(): Promise<void> {
  if (saving.value) return;
  formError.value = '';
  if (!validate()) {
    const first = Object.keys(errors.value)[0];
    void focusFirst(`${uid}-${first}`);
    return;
  }
  const req: SyncRequest = {
    url: url.value.trim(),
    branch: branch.value.trim(),
    path: path.value.trim(),
    auth: authBody(),
    mode: mode.value,
    poll_seconds: Math.round(pollMinutes.value) * 60,
    secrets_allow: [...allow.value],
  };
  if (authKind.value === 'ssh' && hostKey.value) req.host_key = hostKey.value;
  saving.value = true;
  // The typed secret lives only in this request.
  secret.value = '';
  const creating = !sync.value;
  try {
    const taking = !creating && takeover.value;
    const label = creating ? `Make ${props.stack} follow git` : taking ? takeoverLabel(`Change what ${props.stack} follows`) : `Change what ${props.stack} follows`;
    const s = await ui.withStepUp(label, () => putSync(props.node, props.stack, req));
    sync.value = s;
    editing.value = false;
    emit('changed', s);
    void watchCheck();
    ui.toast(creating ? `${props.stack} follows ${s.branch} now. Its editor is read-only.` : taking ? `Saved. ${props.stack} now deploys as you.` : 'Saved.');
    void focusFirst(`${uid}-edit`, `${uid}-h`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) formError.value = hubWords(err, creating ? `${props.stack} doesn’t follow git yet: saving failed.` : 'The changes weren’t saved.');
  } finally {
    saving.value = false;
  }
}

// ── test ──

const testing = ref(false);
const tested = ref<CheckResult>();
/** The branch and path the last Test asked about, which the answer speaks of. */
const testedFor = ref({ branch: '', path: '' });
const testError = ref('');

/** A Test speaks only for what was tested: changing the remote, branch or sign-in clears it. */
let testRun = 0;
watch(
  [url, branch, path, authKind, username, secret],
  () => {
    testRun++;
    tested.value = undefined;
    testError.value = '';
  },
  { flush: 'sync' },
);

/** The Test's answer, in words. */
const testWords = computed(() => {
  const t = tested.value;
  if (!t) return '';
  const b = t.branch || testedFor.value.branch;
  if (!t.sha) return 'Reached the remote.';
  if (t.file?.found) return `Reached it. ${t.file.path || testedFor.value.path} is on ${b} at ${short(t.sha)}.`;
  return `Reached it. ${b} is at ${short(t.sha)}.`;
});
/** The hub looked for the compose file and it isn't there. */
const fileMissing = computed(() => (tested.value?.file && !tested.value.file.found ? tested.value.file.path || testedFor.value.path : ''));

async function test(): Promise<void> {
  if (testing.value) return;
  testError.value = '';
  tested.value = undefined;
  if (!url.value.trim()) {
    errors.value = { ...errors.value, url: 'Give the remote’s address.' };
    void focusFirst(`${uid}-url`);
    return;
  }
  testing.value = true;
  testedFor.value = { branch: branch.value.trim(), path: path.value.trim() };
  const run = testRun;
  try {
    const req: CheckRequest = { url: url.value.trim(), branch: branch.value.trim(), auth: authBody() };
    // The file too, so a wrong path fails here rather than at the first check.
    if (testedFor.value.path) req.path = testedFor.value.path;
    const res = await checkSync(props.node, props.stack, req);
    // Edited while it ran: the answer is about something no longer on screen.
    if (run === testRun) tested.value = res;
  } catch (err) {
    if (run === testRun) testError.value = hubWords(err, 'The remote couldn’t be reached.');
  } finally {
    testing.value = false;
  }
}

const keyDiffers = computed(() => !!tested.value?.host_key && tested.value.host_key !== hostKey.value);

function pin(): void {
  if (!tested.value?.host_key) return;
  hostKey.value = tested.value.host_key;
  errors.value = { ...errors.value, hostKey: '' };
}

// ── what a stack that follows git can do ──

const busy = ref('');
const actError = ref('');
const confirmUnfollow = ref(false);

async function checkNow(): Promise<void> {
  if (busy.value || !sync.value) return;
  busy.value = 'now';
  actError.value = '';
  try {
    await syncNow(props.node, props.stack);
    ui.toast(`Checking ${sync.value.branch} now.`);
    sync.value = { ...sync.value, running: true };
    void watchCheck();
  } catch (err) {
    actError.value = hubWords(err, 'Cha Dash couldn’t check now.');
  } finally {
    busy.value = '';
  }
}

async function resume(): Promise<void> {
  if (busy.value || !sync.value) return;
  busy.value = 'resume';
  actError.value = '';
  try {
    const taking = takeover.value;
    const label = taking ? takeoverLabel(`Resume ${props.stack} following git`) : `Resume ${props.stack} following git`;
    const s = await ui.withStepUp(label, () => resumeSync(props.node, props.stack));
    sync.value = s;
    emit('changed', s);
    ui.toast(taking ? `${props.stack} follows ${s.branch} again, and deploys as you.` : `${props.stack} follows ${s.branch} again.`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) actError.value = hubWords(err, `${props.stack} is still ${sync.value ? STATE_WORDS[sync.value.state].label : 'stopped'}: resuming failed.`);
  } finally {
    busy.value = '';
  }
}

function askUnfollow(): void {
  confirmUnfollow.value = true;
  void focusFirst(`${uid}-uc`);
}

function keepFollowing(): void {
  confirmUnfollow.value = false;
  void focusFirst(`${uid}-unfollow`);
}

async function unfollow(): Promise<void> {
  if (busy.value) return;
  busy.value = 'unfollow';
  actError.value = '';
  try {
    await ui.withStepUp(`Stop ${props.stack} following git`, () => deleteSync(props.node, props.stack));
    sync.value = null;
    confirmUnfollow.value = false;
    emit('changed', null);
    ui.toast(`${props.stack} no longer follows git. Its files and history stay.`);
    void focusFirst(`${uid}-follow`, `${uid}-h`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) actError.value = hubWords(err, `${props.stack} still follows git: unfollowing failed.`);
  } finally {
    busy.value = '';
  }
}

// ── a webhook for it ──

const hookSender = ref<HookSender>('github');
const makingHook = ref(false);
const hookError = ref('');
const freshHook = ref<{ hook: HookView; secret: string }>();

/** Make the deploy webhook for this remote and branch, with nothing typed again. */
async function makeHook(): Promise<void> {
  if (makingHook.value || !sync.value) return;
  makingHook.value = true;
  hookError.value = '';
  const { url: u, branch: b } = sync.value;
  try {
    const res = await ui.withStepUp('Make a webhook', () => createHook({ url: u, branch: b, sender: hookSender.value }));
    freshHook.value = { hook: { ...res.hook, syncs: res.hook.syncs ?? [] }, secret: res.secret };
    try {
      const s = await getSync(props.node, props.stack);
      if (s) sync.value = s;
    } catch {
      // The facts catch up at the next read; the secret is what matters now.
    }
    if (sync.value && !sync.value.hook) sync.value = { ...sync.value, hook: { id: res.hook.id, path: res.hook.path, sender: res.hook.sender, last_used_at: null } };
    void focusFirst(`${uid}-hs`);
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) hookError.value = hubWords(err, 'The webhook wasn’t made.');
  } finally {
    makingHook.value = false;
  }
}

function hookDone(): void {
  freshHook.value = undefined;
  void focusFirst(`${uid}-edit`, `${uid}-h`);
}

const state = computed(() => (sync.value ? STATE_WORDS[sync.value.state] : undefined));
const minutes = (s: number) => {
  const m = Math.max(1, Math.round(s / 60));
  return m === 1 ? 'every minute' : `every ${m} minutes`;
};

onMounted(load);
</script>

<template>
  <section class="sk-block sy" :aria-labelledby="`${uid}-h`">
    <h4 :id="`${uid}-h`" class="sk-sub" tabindex="-1">Follow git</h4>

    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ loadError }}</span>
      <UiButton size="sm" @click="load">Try again</UiButton>
    </div>

    <div v-else-if="props.protected && !sync" class="st-note sk-prot" role="note">
      <Glyph kind="lock" /><span>{{ protectedReason ? `${protectedReason} ` : '' }}A protected stack can’t follow git.</span>
    </div>

    <template v-else>
      <!-- not following -->
      <div v-if="!sync && !editing" class="st-empty sy-empty">
        <div class="m">Keep this stack’s compose file in your own git. Cha Dash checks the branch every few minutes, or when a webhook says it changed, and deploys through the same health gate.</div>
        <div class="st-acts">
          <UiButton :id="`${uid}-follow`" @click="startEdit">Follow git</UiButton>
        </div>
      </div>

      <!-- following -->
      <div v-if="sync" class="sy-now">
        <p class="sy-state">
          <Glyph :kind="state!.glyph" /><b>{{ state!.label }}</b>
          <span class="st-mono sy-where">{{ sync.path }}</span> on <span class="st-mono">{{ sync.branch }}</span> in <span class="st-mono sy-where">{{ sync.url }}</span>
        </p>
        <p v-if="sync.state !== 'active' && sync.state_reason" class="st-note attn" role="note"><Glyph :kind="state!.glyph" /><span>{{ sync.state_reason }}</span></p>
        <dl class="sy-facts">
          <div><dt>Mode</dt><dd>{{ MODE_WORDS[sync.mode] }}</dd></div>
          <div><dt>Checks</dt><dd>{{ minutes(sync.poll_seconds) }}<template v-if="sync.hook"> and on a {{ senderLabel(sync.hook.sender) }} webhook</template></dd></div>
          <div><dt>Acts as</dt><dd>{{ sync.owner ? sync.owner.username : 'nobody: its owner is gone' }}</dd></div>
          <div v-if="sync.last_seen_sha"><dt>Last seen</dt><dd class="st-mono">{{ short(sync.last_seen_sha) }}</dd></div>
          <div v-if="sync.last_deployed_sha"><dt>Deployed</dt><dd class="st-mono">{{ short(sync.last_deployed_sha) }}</dd></div>
          <div v-if="sync.rejected_sha"><dt>Rejected</dt><dd><span class="st-mono">{{ short(sync.rejected_sha) }}</span> · waits for a newer commit</dd></div>
          <div v-if="sync.hook"><dt>Webhook</dt><dd class="st-mono sy-where">{{ hookURL(sync.hook.path) }}<template v-if="sync.hook.last_used_at"> · used <span :title="absolute(sync.hook.last_used_at)">{{ ago(sync.hook.last_used_at, now) }}</span></template></dd></div>
        </dl>
        <p v-if="sync.last_error" class="st-note bad" role="note"><Glyph kind="down" /><span>{{ sync.last_error }}</span></p>
        <p v-if="sync.running" class="st-meta" role="status"><Glyph kind="prog" /> Checking now…</p>

        <!-- the one-time secret of a webhook made here -->
        <HookSecret v-if="freshHook" :hook="freshHook.hook" :secret="freshHook.secret" :heading-id="`${uid}-hs`" @done="hookDone" />

        <!-- no webhook yet: offer one for this remote and branch -->
        <div v-else-if="!sync.hook && !editing && !confirmUnfollow" class="sy-hook" role="group" :aria-labelledby="`${uid}-hk`">
          <p :id="`${uid}-hk`" class="sy-hook-t">
            Pushes are noticed only at the next check, {{ minutes(sync.poll_seconds) }}. A webhook for {{ sync.branch }} makes {{ stack }} follow a push at once.
          </p>
          <div class="sy-hook-row">
            <UiField label="Sent by" help="Deploy webhooks, on the Stacks page, manages it after." v-slot="{ control }">
              <select v-bind="control" v-model="hookSender">
                <option v-for="o in SENDERS" :key="o.id" :value="o.id">{{ o.label }}</option>
              </select>
            </UiField>
            <UiButton size="sm" :aria-disabled="makingHook ? 'true' : undefined" :aria-busy="makingHook || undefined" @click="makeHook">{{ makingHook ? 'Making…' : `Make a webhook for ${sync.branch}` }}</UiButton>
          </div>
          <p v-if="hookError" class="err" role="alert">{{ hookError }}</p>
        </div>

        <p v-if="actError" class="err" role="alert">{{ actError }}</p>
        <div v-if="confirmUnfollow" class="st-confirm" role="group" :aria-label="`Stop ${stack} following git?`">
          <span>Stop following git? The files and the history stay, and {{ stack }} becomes a normal stack you edit here.</span>
          <UiButton variant="danger-solid" size="sm" :aria-disabled="busy === 'unfollow' ? 'true' : undefined" :aria-busy="busy === 'unfollow' || undefined" @click="unfollow">Unfollow</UiButton>
          <UiButton size="sm" :id="`${uid}-uc`" @click="keepFollowing">Keep following</UiButton>
        </div>
        <p v-if="!editing && !confirmUnfollow && sync.state !== 'active' && takeover" class="st-note attn sy-takeover" role="note">
          <Glyph kind="attn" /><span>{{ takeoverWords('Resuming') }}</span>
        </p>
        <div v-if="!editing && !confirmUnfollow" class="st-acts">
          <UiButton v-if="sync.state === 'active'" size="sm" :aria-disabled="busy ? 'true' : undefined" :aria-busy="busy === 'now' || undefined" @click="checkNow">Check now</UiButton>
          <UiButton v-else variant="primary" size="sm" :aria-disabled="busy ? 'true' : undefined" :aria-busy="busy === 'resume' || undefined" @click="resume">Resume</UiButton>
          <UiButton :id="`${uid}-edit`" variant="ghost" size="sm" @click="startEdit">Change</UiButton>
          <UiButton :id="`${uid}-unfollow`" variant="ghost" size="sm" @click="askUnfollow">Unfollow</UiButton>
        </div>
      </div>

      <!-- the form -->
      <form v-if="editing" class="st-form sy-form" novalidate :aria-labelledby="`${uid}-fh`" @submit.prevent="save">
        <h5 :id="`${uid}-fh`" class="sr">{{ sync ? 'Change what it follows' : 'Follow a git remote' }}</h5>
        <UiField :id="`${uid}-url`" label="Remote" help="https://, http:// or ssh://, without a user or password." :error="errors.url" v-slot="{ control }">
          <input v-bind="control" v-model="url" type="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://git.example/ops/stacks.git" />
        </UiField>
        <div class="sy-row">
          <UiField :id="`${uid}-branch`" label="Branch" :error="errors.branch" v-slot="{ control }">
            <input v-bind="control" v-model="branch" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" />
          </UiField>
          <UiField :id="`${uid}-path`" label="Path" help="The compose file in the repository." :error="errors.path" v-slot="{ control }">
            <input v-bind="control" v-model="path" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" :placeholder="defaultPath" />
          </UiField>
        </div>

        <fieldset class="st-fieldset">
          <legend>Sign-in</legend>
          <div class="choice-row" role="radiogroup" aria-label="How Cha Dash signs in to the remote">
            <label><input v-model="authKind" type="radio" :name="`${uid}-auth`" value="none" />None (a public remote)</label>
            <label><input v-model="authKind" type="radio" :name="`${uid}-auth`" value="https" />HTTPS user and token</label>
            <label><input v-model="authKind" type="radio" :name="`${uid}-auth`" value="ssh" />SSH key</label>
          </div>
          <div v-if="authKind !== 'none'" class="sy-row">
            <UiField :id="`${uid}-username`" label="User" :optional="authKind === 'ssh'" :help="authKind === 'ssh' ? 'git when left empty.' : undefined" :error="errors.username" v-slot="{ control }">
              <input v-bind="control" v-model="username" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" :placeholder="authKind === 'ssh' ? 'git' : ''" />
            </UiField>
            <UiField
              :id="`${uid}-secret`"
              :label="authKind === 'ssh' ? 'Private key' : 'Token'"
              :help="secretSaved ? 'Saved. Leave it empty to keep it; typing replaces it.' : 'Write-only: Cha Dash keeps it in its vault and never shows it again.'"
              :error="errors.secret"
              v-slot="{ control }"
            >
              <textarea v-if="authKind === 'ssh'" v-bind="control" v-model="secret" class="st-mono sy-key" rows="3" spellcheck="false" autocomplete="off" :placeholder="secretSaved ? 'saved' : '-----BEGIN OPENSSH PRIVATE KEY-----'"></textarea>
              <input v-else v-bind="control" v-model="secret" type="password" autocomplete="new-password" spellcheck="false" :placeholder="secretSaved ? 'saved' : ''" />
            </UiField>
          </div>
        </fieldset>

        <!-- test, and the SSH host key -->
        <div class="sy-test">
          <UiButton size="sm" :aria-disabled="testing ? 'true' : undefined" :aria-busy="testing || undefined" @click="test">{{ testing ? 'Testing…' : 'Test' }}</UiButton>
          <div aria-live="polite" class="sy-test-out">
            <p v-if="tested" class="st-meta sy-tested"><Glyph kind="check" /> {{ testWords }}</p>
            <p v-if="fileMissing" class="st-note attn" role="note"><Glyph kind="attn" /><span>{{ testedFor.branch }} has no {{ fileMissing }}. Check the path.</span></p>
          </div>
          <p v-if="testError" class="err" role="alert">{{ testError }}</p>
        </div>
        <div v-if="authKind === 'ssh'" class="sy-hostkey">
          <UiField :id="`${uid}-hostKey`" label="Pinned host key" :error="errors.hostKey" :help="hostKey ? 'A fetch refuses any other key.' : 'Test the remote to see its key, then pin it.'" v-slot="{ control }">
            <input v-bind="control" :value="hostKey || 'none yet'" type="text" class="st-mono" readonly />
          </UiField>
          <div v-if="keyDiffers" class="st-note attn sy-newkey" role="group" :aria-labelledby="`${uid}-nk`">
            <span :id="`${uid}-nk`">The remote presents this key. Compare it with the one your git server shows before you pin it.</span>
            <code class="st-mono sy-where">{{ tested!.host_key }}</code>
            <UiButton size="sm" @click="pin">Pin this host key</UiButton>
          </div>
        </div>

        <fieldset class="st-fieldset">
          <legend>When a new commit arrives</legend>
          <div class="choice-row" role="radiogroup" aria-label="Mode">
            <label><input v-model="mode" type="radio" :name="`${uid}-mode`" value="ask" />Draft and ask</label>
            <label><input v-model="mode" type="radio" :name="`${uid}-mode`" value="deploy" />Deploy on push</label>
          </div>
          <p class="help">{{ mode === 'deploy' ? DEPLOY_ON_PUSH_WORDS + ' Turning it on asks you to confirm it’s you.' : 'The commit becomes the draft, and the Inbox asks an admin to deploy it.' }}</p>
        </fieldset>

        <UiField :id="`${uid}-poll`" label="Check every" help="Minutes. A webhook makes it follow a push at once." :error="errors.poll" v-slot="{ control }">
          <input v-bind="control" v-model.number="pollMinutes" type="number" min="1" max="1440" step="1" inputmode="numeric" class="sy-num" />
        </UiField>

        <fieldset class="st-fieldset">
          <legend>Secrets it may deploy without asking</legend>
          <p v-if="!allowChoices.length" class="help">This stack references no secrets. A commit that adds one always asks first.</p>
          <template v-else>
            <label v-for="n in allowChoices" :key="n" class="check-row">
              <input v-model="allow" type="checkbox" :value="n" />
              <span class="st-mono">{{ n }}</span>
            </label>
            <p class="help">A commit that references any other stack secret always asks first, whatever the mode.</p>
          </template>
        </fieldset>

        <p v-if="sync && takeover" class="st-note attn sy-takeover" role="note"><Glyph kind="attn" /><span>{{ takeoverWords('Saving') }}</span></p>
        <p v-if="!sync && replaces" :id="`${uid}-replaces`" class="st-note attn sy-replaces" role="note"><Glyph kind="attn" /><span>{{ replaces }}</span></p>
        <p v-if="formError" class="err" role="alert">{{ formError }}</p>
        <div class="st-acts">
          <UiButton
            type="submit"
            variant="primary"
            :aria-disabled="saving ? 'true' : undefined"
            :aria-busy="saving || undefined"
            :aria-describedby="!sync && replaces ? `${uid}-replaces` : undefined"
            >{{ saving ? 'Saving…' : sync ? 'Save' : replaces ? 'Replace them and follow' : 'Follow' }}</UiButton
          >
          <UiButton variant="ghost" @click="cancelEdit">Cancel</UiButton>
        </div>
      </form>
    </template>
  </section>
</template>

<style>
.sy-state {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin: 0 0 var(--space-2);
}
.sy-where {
  overflow-wrap: anywhere;
}
.sy-facts {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: var(--space-2) var(--space-3);
  margin: 0 0 var(--space-3);
}
.sy-facts dt {
  font-size: var(--type-caption);
  color: var(--text-3);
}
.sy-facts dd {
  margin: 0;
}
.sy-form {
  display: grid;
  gap: var(--space-3);
}
.sy-row {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}
.sy-key {
  min-height: 4.5rem;
}
.sy-num {
  max-width: 8rem;
}
.sy-test {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.sy-hook {
  display: grid;
  gap: var(--space-2);
  margin: 0 0 var(--space-3);
}
.sy-hook-t {
  margin: 0;
}
.sy-hook-row {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-2) var(--space-3);
}
.sy-takeover,
.sy-replaces {
  margin: 0 0 var(--space-2);
}
.sy-newkey {
  display: grid;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
</style>
