<script setup lang="ts">
/**
 * One stack's page, or a new stack (`fresh`). Top to bottom: the stack's
 * name as the page title with its node and status, what it is (path, .env,
 * notes), its services' live state; then the compose file in UiCodeEditor,
 * checked by the hub as you type (600 ms after the last key, nothing
 * saved), with its messages, the secrets it references, the plan per
 * service and the line diff against the committed file, then Save draft
 * and Deploy; the task working on it and how it ended; Manage (StackManage:
 * the lifecycle, with rare and destructive actions in its menu); logs,
 * history and Follow git.
 *
 * Save draft keeps the file on the hub (`PUT` with the draft's revision). A
 * 409 says who saved theirs and when; Load theirs keeps a copy of yours to
 * put back. Unsaved edits, on a stack or a new one, guard every way out
 * (lib/leave.ts): the leave dialog can save the draft first.
 *
 * A secret the file references that isn't set is a warning, not an error
 * (the hub still plans with a placeholder); Deploy names it, and each one
 * can be set right here, write-only, through the step-up.
 *
 * Deploy plans `stack.deploy` through the safety ladder, so the hold ring
 * shows the plan's steps and blast radius, then this page follows the task
 * on the `tasks` topic: its step, progress and log, and how it ended, with
 * the next steps for a failure (roll back to the version before, follow the
 * logs, accept edits made outside Cha Dash). History rolls back with
 * `stack.rollback`, after showing what that version changes (the hub checks
 * that commit's file: `validate` with `at`).
 *
 * Opening a stack puts focus on its title; leaving for the list puts it back
 * on that stack's row.
 *
 * No editor library: UiCodeEditor is our own textarea over a highlight layer,
 * in the Stacks chunk.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, useTemplateRef, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { ago, absolute, plural } from '../lib/format';
import { hubWords, isDone } from '../lib/actions';
import { ApiError } from '../lib/api';
import { focusFirst } from '../lib/focus';
import { useLeaveGuard } from '../lib/leave';
import { navigate, route, settingsPath, stackPath } from '../lib/router';
import type { Task } from '../model/types';
import { StepUpCancelled } from '../stores/actions';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import {
  DRIFT_BLOCKS,
  KIND_WORDS,
  PLAN_WORDS,
  PROTECTED_WORDS,
  SEVERITY_GLYPH,
  STACK_NAME_RE,
  STARTER,
  STATUS_GLYPH,
  andList,
  conflictRevision,
  discardDraft,
  getStack,
  outcomeHeadline,
  putSecret,
  saveDraft,
  serviceWords,
  statusWords,
  targetOf,
  twoWriters,
  validateStack,
  validateStackAt,
  type HistoryEntry,
  type StackDetail,
  type StackNode,
  type Validation,
} from './stacks';
import UiButton from '../ui/Button.vue';
import UiDialog from '../ui/Dialog.vue';
import UiField from '../ui/Field.vue';
import UiCodeEditor from '../ui/CodeEditor.vue';
import StackSync from './StackSync.vue';
import { editWhere, sourceWords, type SyncView } from './sync';
import StackManage from './StackManage.vue';
import StackLogs from './StackLogs.vue';

const props = withDefaults(
  defineProps<{
    node?: string;
    name?: string;
    fresh?: boolean;
    nodes?: StackNode[];
    /** New stack: where the list of nodes is (StacksPane's load), so "no node online" is said only once it's known. */
    nodesStatus?: 'loading' | 'ready' | 'error' | 'absent';
    nodesError?: string;
    debounceMs?: number;
  }>(),
  {
    node: '',
    name: '',
    fresh: false,
    nodes: () => [],
    nodesStatus: 'ready',
    nodesError: '',
    debounceMs: 600,
  },
);
/** New stack: load the nodes again. */
const emit = defineEmits<{ retry: [] }>();

const ui = useUi();
const live = useLive();
const uid = useId();
/** The hub's clock, not the browser's: the Demo Home's runs shifted. */
const now = ref(live.now.value);

// ── loading ──

const detail = ref<StackDetail>();
const status = ref<'loading' | 'ready' | 'error'>(props.fresh ? 'ready' : 'loading');
const loadError = ref('');
const loadCode = ref('');
const content = ref(props.fresh ? STARTER : '');
const newNode = ref('');
const newName = ref('');

/** What's saved on the hub: the draft, else the committed file. */
const base = computed(() => detail.value?.draft?.content ?? detail.value?.content ?? '');
/** Edits that would be lost: on a new stack, a name or a changed file. */
const dirty = computed(() => (props.fresh ? content.value !== STARTER || !!newName.value.trim() : !!detail.value && content.value !== base.value));

async function load(opts: { reset?: boolean } = {}): Promise<void> {
  if (props.fresh) return;
  try {
    const keep = !opts.reset && detail.value && dirty.value;
    detail.value = await getStack(props.node, props.name);
    if (!keep) content.value = base.value;
    status.value = 'ready';
    now.value = live.now.value;
  } catch (err) {
    status.value = 'error';
    loadCode.value = err instanceof ApiError ? err.code : '';
    loadError.value =
      err instanceof ApiError && err.status === 404 && err.code === 'not_found'
        ? `Cha Dash doesn’t manage a stack called ${props.name} on ${nodeLabel.value}.`
        : hubWords(err, 'This stack couldn’t be loaded.');
  }
}

const isProtected = computed(() => !!detail.value?.protected);
/** Another manager (Dockhand, Komodo, Arcane) lists a stack of this name. */
const writers = computed(() => (detail.value ? twoWriters(detail.value.name, detail.value.also_managed_by) : ''));
const protectedWords = computed(() => detail.value?.protected_reason || PROTECTED_WORDS);
/** A stack that follows git is edited in git: the file here is read-only. */
const synced = computed(() => detail.value?.sync ?? null);
const readOnly = computed(() => isProtected.value || !!synced.value);
/** Only ever a draft: no committed file and no history. Discarding the draft removes it. */
const neverDeployed = computed(() => !!detail.value && !detail.value.content && !detail.value.history.length);

const headerStatus = computed(() => {
  const d = detail.value;
  if (!d) return undefined;
  if (neverDeployed.value && d.draft && !d.services.length) return { glyph: 'off' as const, words: 'draft · not deployed yet' };
  return {
    glyph: STATUS_GLYPH[d.status] ?? 'repair',
    words: statusWords({ status: d.status, services: d.services.length, running: d.services.filter((s) => s.state === 'running').length }),
  };
});

function onSyncChanged(s: SyncView | null): void {
  if (!detail.value) return;
  detail.value = { ...detail.value, sync: s };
  if (s) content.value = base.value;
  // A check that finished may have made a new draft.
  if (s && !s.running) void load();
}

/** What starting to follow git would replace, said in the Follow form before it's saved. */
const followReplaces = computed(() => {
  const d = detail.value;
  if (!d || d.sync) return '';
  const draft = d.draft && !d.draft.source?.startsWith('git:') ? d.draft : null;
  const what =
    dirty.value && draft
      ? `the unsaved edits on screen and the saved draft (revision ${draft.revision})`
      : dirty.value
        ? 'the unsaved edits on screen'
        : draft
          ? `the saved draft (revision ${draft.revision}, saved by ${draft.updated_by})`
          : '';
  return what ? `Following git replaces ${what} with the file from git. They can’t be got back.` : '';
});

// What people call the node: its name, or its ID when the list doesn't have it.
const nodeLabel = computed(() => props.nodes.find((n) => n.node === props.node)?.name || props.node);

// ── unsaved edits ask before they're lost ──

useLeaveGuard({
  when: () => dirty.value && !readOnly.value,
  what: () => (props.fresh ? newName.value.trim() || 'The new stack' : props.name),
  save: () => save(undefined, { leaving: true }),
});

// ── a new stack: where and what it's called ──

const onlineNodes = computed(() => props.nodes.filter((n) => n.online && !n.error));
/** `?node=` from the list's "New stack on <node>". */
const wantNode = props.fresh ? (route.value.query['node'] ?? '') : '';
watch(
  onlineNodes,
  (ns) => {
    if (ns.some((n) => n.node === newNode.value)) return;
    newNode.value = ns.find((n) => n.node === wantNode)?.node ?? ns[0]?.node ?? '';
  },
  { immediate: true },
);
const nameProblem = computed(() => {
  if (!props.fresh) return '';
  const n = newName.value.trim();
  if (!n) return 'Give it a name.';
  if (!STACK_NAME_RE.test(n)) return 'Lowercase letters, digits, _ and -, starting with a letter or digit.';
  const node = props.nodes.find((x) => x.node === newNode.value);
  if (node?.stacks.some((s) => s.name === n)) return `${n} already exists on ${node.name || node.node}.`;
  if (node?.detected.some((d) => d.name === n)) return `A compose project called ${n} already runs on ${node.name || node.node}: adopt it instead.`;
  return '';
});
const nameTouched = ref(false);

/** The node and name the hub is asked about: the route's, or the new form's once it's valid. */
const where = computed(() => (props.fresh ? (newNode.value && !nameProblem.value ? { node: newNode.value, name: newName.value.trim() } : undefined) : { node: props.node, name: props.name }));
const target = computed(() => (where.value ? targetOf(where.value.node, where.value.name) : ''));

// ── live validation ──

const validation = ref<Validation>();
const validating = ref(false);
const validateError = ref('');
/** The content the shown validation is for. */
const validatedFor = ref<string | undefined>();
let timer: ReturnType<typeof setTimeout> | undefined;
let inflight: AbortController | undefined;
let seq = 0;
/** What the last check asked about, so an unchanged file isn't sent twice. */
let asked = '';
const key = () => (where.value ? `${where.value.node}/${where.value.name}\n${content.value}` : '');

async function validate(): Promise<void> {
  const w = where.value;
  if (!w) {
    validation.value = undefined;
    validatedFor.value = undefined;
    return;
  }
  inflight?.abort();
  const ctl = new AbortController();
  inflight = ctl;
  const mine = ++seq;
  const text = content.value;
  asked = key();
  validating.value = true;
  try {
    const v = await validateStack(w.node, w.name, text, ctl.signal);
    if (mine !== seq) return;
    validation.value = v;
    validatedFor.value = text;
    validateError.value = '';
  } catch (err) {
    if ((err as Error).name === 'AbortError' || mine !== seq) return;
    asked = '';
    validation.value = undefined;
    validatedFor.value = undefined;
    validateError.value = hubWords(err, 'The file couldn’t be checked. Try again.');
  } finally {
    if (mine === seq) validating.value = false;
  }
}

function schedule(): void {
  clearTimeout(timer);
  if (key() === asked) return;
  timer = setTimeout(() => void validate(), props.debounceMs);
}

watch(content, schedule);
watch(where, (w, before) => {
  if (w?.node !== before?.node || w?.name !== before?.name) schedule();
});

const pending = computed(() => validating.value || validatedFor.value !== content.value);
const counts = computed(() => {
  const m = validation.value?.messages ?? [];
  return { error: m.filter((x) => x.severity === 'error').length, warning: m.filter((x) => x.severity === 'warning').length };
});
const summary = computed(() => {
  if (!where.value) return '';
  if (validateError.value) return validateError.value;
  if (!validation.value) return 'Checking the file…';
  const { error, warning } = counts.value;
  const parts = [error ? plural(error, 'error') : '', warning ? plural(warning, 'warning') : ''].filter(Boolean);
  if (parts.length) return parts.join(', ');
  return validation.value.ok ? 'The file is valid.' : 'The file isn’t valid yet.';
});
const secrets = computed(() => validation.value?.secrets ?? detail.value?.secrets ?? []);
const unset = computed(() => secrets.value.filter((s) => !s.set).map((s) => s.name));
const changes = computed(() => (validation.value?.diff ?? []).some((d) => d.op === '+' || d.op === '-'));
const downtime = computed(() => {
  const s = validation.value?.plan?.downtime_s ?? 0;
  return s > 0 ? `About ${Math.round(s)} s of downtime while services are recreated.` : 'No downtime expected.';
});

// ── the editor ──

const area = ref<InstanceType<typeof UiCodeEditor> | null>(null);
const lineMarks = computed(() => {
  const marks: Record<number, 'e' | 'w'> = {};
  for (const m of validation.value?.messages ?? []) {
    if (!m.line) continue;
    if (m.severity === 'error') marks[m.line] = 'e';
    else if (m.severity === 'warning' && !marks[m.line]) marks[m.line] = 'w';
  }
  return marks;
});

/** Put the caret on a line the hub named, and scroll it into view. */
function gotoLine(line: number): void {
  area.value?.revealLine(line);
}

// ── setting a secret the file needs, right here ──

/** The unset secret whose Set form is open. */
const setting = ref('');
const setValue = ref('');
const setError = ref('');
const setSaving = ref(false);
const setId = (n: string) => `${uid}-set-${n}`;

async function openSet(n: string): Promise<void> {
  if (setting.value === n) return closeSet(n);
  setting.value = n;
  setValue.value = '';
  setError.value = '';
  await focusFirst(`${uid}-sv`);
}

function closeSet(n: string): void {
  setting.value = '';
  setValue.value = '';
  setError.value = '';
  void focusFirst(setId(n), `${uid}-sec-h`);
}

async function saveSecret(n: string): Promise<void> {
  // aria-disabled, not disabled, while saving: the button keeps focus for the step-up to return to.
  if (setSaving.value) return;
  const typed = setValue.value;
  if (!typed) {
    setError.value = `Type the value for ${n}.`;
    void focusFirst(`${uid}-sv`);
    return;
  }
  setError.value = '';
  setSaving.value = true;
  try {
    await ui.withStepUp(`Set the stack secret ${n}`, () => putSecret(n, typed));
    setting.value = '';
    setValue.value = '';
    const mark = <T extends { name: string; set: boolean }>(xs: T[]) => xs.map((s) => (s.name === n ? { ...s, set: true } : s));
    if (validation.value) validation.value = { ...validation.value, secrets: mark(validation.value.secrets) };
    if (detail.value) detail.value = { ...detail.value, secrets: mark(detail.value.secrets) };
    ui.toast(`${n} is set. Cha Dash keeps it and never shows it again.`);
    const next = unset.value.find((x) => x !== n);
    void focusFirst(next ? setId(next) : '', `${uid}-sec-h`);
    // The hub's messages and plan follow the secret's new state.
    clearTimeout(timer);
    await validate();
  } catch (err) {
    setError.value =
      err instanceof StepUpCancelled
        ? 'Not saved. The value is still in the field: press Save to try again.'
        : `${hubWords(err, `${n} wasn’t saved.`)} The value is still in the field.`;
    void focusFirst(`${uid}-sv`);
  } finally {
    setSaving.value = false;
  }
}

// ── drafts ──

const saving = ref(false);
const saveError = ref('');
const conflict = ref<number>();
/** Who saved the draft that beat ours, and when (read after the 409). */
const theirs = ref<{ by: string; at: string }>();
/** Your text, kept after Load theirs so it can be put back. */
const mine = ref<string>();
const confirmDiscard = ref(false);

/** The save on its way to the hub, so a second one waits for it instead of racing it with the old revision. */
let saveRun: Promise<boolean> | null = null;

/**
 * Save the draft. Resolves true when the edits are safe on the hub. From the
 * leave dialog (`leaving`) a new stack doesn't open its page: the way out
 * goes on instead. While a save is running, another waits for it, then
 * saves again (with the new revision) only if the text changed meanwhile.
 */
async function save(revision?: number, opts: { leaving?: boolean } = {}): Promise<boolean> {
  while (saveRun) {
    const ok = await saveRun;
    if (!ok) return false;
    // A new stack's save made it: what's on screen is in it.
    if (props.fresh) return true;
    revision = undefined;
  }
  const run = props.fresh ? saveNew(opts.leaving) : saveOnce(revision);
  saveRun = run;
  try {
    return await run;
  } finally {
    if (saveRun === run) saveRun = null;
  }
}

/** Save draft: aria-disabled rather than disabled, so a keyboard user's focus stays on it after the save. */
const saveBlocked = computed(() => saving.value || (props.fresh ? !where.value || !onlineNodes.value.length : !dirty.value));

function onSaveDraft(): void {
  if (!saveBlocked.value) void save();
}

async function saveOnce(revision?: number): Promise<boolean> {
  if (revision === undefined && !dirty.value) return true;
  saving.value = true;
  saveError.value = '';
  try {
    const d = await saveDraft(props.node, props.name, content.value, revision ?? detail.value?.draft?.revision ?? 0);
    if (detail.value) detail.value = { ...detail.value, draft: d };
    conflict.value = undefined;
    theirs.value = undefined;
    mine.value = undefined;
    ui.toast('Draft saved. Deploy it when you’re ready.');
    return true;
  } catch (err) {
    const rev = conflictRevision(err);
    if (rev !== undefined) {
      conflict.value = rev;
      void readTheirs();
    } else saveError.value = hubWords(err, 'The draft wasn’t saved.');
    return false;
  } finally {
    saving.value = false;
  }
}

async function readTheirs(): Promise<void> {
  try {
    const d = await getStack(props.node, props.name);
    theirs.value = d.draft ? { by: d.draft.updated_by, at: d.draft.updated_at } : undefined;
    now.value = live.now.value;
  } catch {
    // The note says enough without a name.
  }
}

const conflictWords = computed(() => {
  const who = theirs.value ? `${theirs.value.by} saved this draft ${ago(theirs.value.at, now.value)}, after you opened it` : 'Someone saved this draft since you opened it';
  return `${who} (now revision ${conflict.value}). Load theirs to see it, or save yours over it.`;
});

async function loadTheirs(): Promise<void> {
  const keep = content.value;
  const by = theirs.value?.by;
  conflict.value = undefined;
  await load({ reset: true });
  mine.value = keep;
  theirs.value = by ? { by, at: '' } : undefined;
}

function putMineBack(): void {
  if (mine.value !== undefined) content.value = mine.value;
  mine.value = undefined;
  theirs.value = undefined;
}

async function saveNew(leaving = false): Promise<boolean> {
  nameTouched.value = true;
  const w = where.value;
  if (!w) {
    if (!onlineNodes.value.length) saveError.value = 'There’s no node online to save it on.';
    else void focusFirst(`${uid}-name`);
    return false;
  }
  saving.value = true;
  saveError.value = '';
  try {
    await saveDraft(w.node, w.name, content.value, 0);
    ui.toast(`Draft saved for ${w.name}. Deploy it when you’re ready.`);
    if (!leaving) navigate(stackPath(w.node, w.name), { replace: true, force: true });
    return true;
  } catch (err) {
    saveError.value = hubWords(err, 'The draft wasn’t saved.');
    return false;
  } finally {
    saving.value = false;
  }
}

function askDiscard(): void {
  confirmDiscard.value = true;
  void focusFirst(`${uid}-keep`);
}

function keepDraft(): void {
  confirmDiscard.value = false;
  void focusFirst(`${uid}-discard`, `${uid}-save`, 'ske-h');
}

async function discard(): Promise<void> {
  if (saving.value) return;
  const gone = neverDeployed.value;
  saving.value = true;
  saveError.value = '';
  try {
    await discardDraft(props.node, props.name);
    confirmDiscard.value = false;
    if (detail.value) detail.value = { ...detail.value, draft: null };
    content.value = detail.value?.content ?? '';
    ui.toast(gone ? `${props.name} is gone: it was only ever a draft.` : 'Draft discarded.');
    if (gone) navigate(stackPath(), { replace: true, force: true });
    else void focusFirst(`${uid}-save`, 'ske-h');
  } catch (err) {
    saveError.value = hubWords(err, 'The draft wasn’t discarded.');
  } finally {
    saving.value = false;
  }
}

// ── tasks on this stack ──

/** Tasks on this stack seen running while the page is open; only those show how they ended. */
const seen = ref(new Set<string>());
const dismissed = ref(new Set<string>());
const onTarget = computed(() => Object.values(ui.tasks.value).filter((t) => !!target.value && t.target === target.value && t.action.startsWith('stack.')));
watch(
  onTarget,
  (ts) => {
    const add = ts.filter((t) => !isDone(t) && !seen.value.has(t.id));
    if (add.length) seen.value = new Set([...seen.value, ...add.map((t) => t.id)]);
  },
  { immediate: true },
);
const task = computed<Task | undefined>(() =>
  onTarget.value
    .filter((t) => (!isDone(t) || seen.value.has(t.id)) && !dismissed.value.has(t.id))
    .sort((a, b) => (b.started_at ?? '').localeCompare(a.started_at ?? ''))[0],
);
const running = computed(() => !!task.value && !isDone(task.value));
const pct = computed(() => (typeof task.value?.progress === 'number' ? Math.round(Math.min(1, Math.max(0, task.value.progress)) * 100) : undefined));
const taskStep = computed(() => {
  const t = task.value;
  if (!t) return '';
  return t.state === 'queued' ? 'Waiting its turn' : t.state === 'verifying' ? 'Checking it worked' : t.step || 'Working';
});
const outcome = computed(() => {
  const t = task.value;
  if (!t || !isDone(t)) return undefined;
  if (t.state === 'succeeded') {
    const words =
      t.action === 'stack.deploy'
        ? 'Deployed. The new version passed its health check.'
        : t.action === 'stack.rollback'
          ? 'Rolled back. That version is running again.'
          : t.action === 'stack.adopt'
            ? 'Done. Cha Dash keeps the file’s history from here.'
            : `Done: ${t.label}.`;
    return { tone: 'ok' as const, headline: words, message: '', code: '' };
  }
  if (t.state === 'cancelled') return { tone: 'attn' as const, headline: `Cancelled: ${t.label}.`, message: '', code: '' };
  const code = t.error?.code ?? '';
  return { tone: code === 'rolled_back' || code === 'blocked' ? ('attn' as const) : ('bad' as const), headline: outcomeHeadline(code), message: t.error?.message ?? '', code };
});

watch(
  () => (task.value && isDone(task.value) ? task.value.id : ''),
  (id) => {
    if (id) void load();
  },
);

function dismiss(): void {
  if (task.value) dismissed.value = new Set([...dismissed.value, task.value.id]);
  void focusFirst(`${uid}-deploy`, 'ske-h');
}

/** Tasks that change which version runs: after one fails, rolling back is a next step. */
const CHANGES_VERSION = new Set(['stack.deploy', 'stack.redeploy', 'stack.update', 'stack.rollback']);
/** The commit the failed task made, from its log ("Commit abc1234"). */
const attempt = computed(() => {
  for (const l of task.value?.log ?? []) {
    const m = /^Commit ([0-9a-f]{7,40})/.exec(l);
    if (m?.[1]) return m[1];
  }
  return '';
});
/** The version before a failed deploy: what "Roll back to …" offers. Undefined when the failure changed nothing. */
const goodBefore = computed<HistoryEntry | undefined>(() => {
  const t = task.value;
  const o = outcome.value;
  const hist = detail.value?.history ?? [];
  if (!t || !o || o.tone !== 'bad' || !CHANGES_VERSION.has(t.action)) return undefined;
  const at = attempt.value ? hist.findIndex((h) => h.commit.startsWith(attempt.value)) : -1;
  if (at >= 0) return hist[at + 1];
  return o.code === 'stuck' ? hist[1] : undefined;
});
const canRollBack = computed(() => canHold.value && !isProtected.value);
const nextWords = computed(() => {
  const o = outcome.value;
  if (!o || o.tone === 'ok') return '';
  const back = goodBefore.value && canRollBack.value ? goodBefore.value.short : '';
  if (o.code === 'stuck') return back ? `Next: check its logs, then roll back to ${back} or fix the file and deploy again.` : 'Next: check its logs, then fix the file and deploy again.';
  if (o.code === 'rolled_back') return 'The version before runs again. Its logs may say why the new one failed.';
  if (o.code === 'drift') return 'Accept the edits made outside Cha Dash, then try again.';
  if (back) return `To get back to the version before, roll back to ${back}. Its logs may say what went wrong.`;
  return '';
});
const logsShown = computed(() => !!detail.value?.managed && !props.fresh && ui.can.value.readData);
const logs = useTemplateRef<InstanceType<typeof StackLogs>>('logs');
function followLogs(): void {
  void logs.value?.follow();
}

// ── actions ──

const canHold = computed(() => ui.can.value.act('T2'));
const canUndoable = computed(() => ui.can.value.act('T1'));

const deployBlock = computed(() => {
  const d = detail.value;
  if (!d) return 'Loading…';
  if (isProtected.value) return `${protectedWords.value}.`;
  if (running.value) return 'A task is working on this stack.';
  if (d.drift) return 'The file on disk was edited outside Cha Dash. Accept those edits first, or deploying would overwrite them.';
  if (dirty.value) return 'Save the draft first: Deploy runs the saved draft.';
  if (!d.draft) return 'Nothing to deploy: edit the file and save a draft.';
  if (pending.value) return 'Checking the file…';
  if (validateError.value) return validateError.value;
  if (!validation.value?.ok) return 'Fix the errors in the file first.';
  if (unset.value.length) return `Set ${andList(unset.value)} first.`;
  if (!validation.value.plan) return 'The hub has no plan for this file yet.';
  if (!changes.value && validation.value.plan.services.every((s) => s.action === 'unchanged')) return 'Nothing changed against what’s deployed.';
  return '';
});

function deploy(): void {
  if (deployBlock.value) return;
  void ui.runAction({ action: 'stack.deploy', target: target.value, label: `Deploy ${props.name}`, tier: 'T2' });
}

/** Why Roll back can't run now, said beside it. */
const rollbackBlock = computed(() => (running.value ? 'A task is working on this stack.' : detail.value?.drift ? DRIFT_BLOCKS : ''));

function rollback(h: HistoryEntry): void {
  void ui.runAction({ action: 'stack.rollback', target: target.value, params: { commit: h.commit }, label: `Roll back ${props.name} to ${h.short}`, tier: 'T2' });
}

/** Roll back to this: first what that version changes, from the hub's check of its file. */
const review = ref<{ h: HistoryEntry; state: 'loading' | 'ready' | 'error'; v?: Validation; error?: string }>();
let reviewOpener: HTMLElement | null = null;
const reviewChanges = computed(() => (review.value?.v?.diff ?? []).some((d) => d.op === '+' || d.op === '-'));
const reviewUnset = computed(() => (review.value?.v?.secrets ?? []).filter((s) => !s.set).map((s) => s.name));

async function reviewRollback(h: HistoryEntry): Promise<void> {
  if (rollbackBlock.value || review.value) return;
  reviewOpener = document.activeElement as HTMLElement | null;
  review.value = { h, state: 'loading' };
  try {
    const v = await validateStackAt(props.node, props.name, h.commit);
    if (review.value?.h.commit === h.commit) review.value = { h, state: 'ready', v };
  } catch (err) {
    if (review.value?.h.commit === h.commit) review.value = { h, state: 'error', error: hubWords(err, 'What that version changes couldn’t be read.') };
  }
}

function closeReview(): void {
  review.value = undefined;
  const back = reviewOpener;
  reviewOpener = null;
  void focusFirst(back, 'ske-h');
}

function confirmRollback(): void {
  const h = review.value?.h;
  review.value = undefined;
  reviewOpener = null;
  if (h && !rollbackBlock.value) rollback(h);
}

function acceptDrift(): void {
  if (running.value) return;
  void ui.runAction({ action: 'stack.adopt', target: target.value, label: `Accept the edits made outside Cha Dash to ${props.name}`, tier: 'T1' });
}

const metaLine = computed(() =>
  Object.entries(detail.value?.meta ?? {})
    .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
    .map(([k, v]) => `${k} ${String(v)}`)
    .join(' · '),
);

const updatesPath = `${settingsPath('updates')}#self-update`;
const secretsPath = computed(() => settingsPath('stacks', undefined, { secret: unset.value[0] }));

// ── focus: on the title when the page opens, back on the stack's row when it closes ──

/**
 * After this page goes, focus the list's row for this stack once the list
 * shows it, unless something else already took focus. Gives up when the
 * route moves on or after five seconds.
 */
function backToRow(href: string): void {
  if (typeof MutationObserver === 'undefined') return;
  const from = route.value;
  if (from.path !== stackPath()) return;
  let obs: MutationObserver | undefined;
  let stopAt: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    obs?.disconnect();
    clearTimeout(stopAt);
  };
  const tryFocus = (): boolean => {
    if (route.value !== from) return true;
    const a = document.activeElement;
    if (a && a !== document.body && a.isConnected) return true;
    const row = [...document.querySelectorAll<HTMLElement>('a.sk-row')].find((el) => el.getAttribute('href') === href);
    row?.focus();
    return !!row;
  };
  void nextTick(() => {
    if (tryFocus()) return;
    obs = new MutationObserver(() => tryFocus() && stop());
    obs.observe(document.body, { childList: true, subtree: true });
    stopAt = setTimeout(stop, 5000);
  });
}

onMounted(async () => {
  if (!props.fresh) document.getElementById('ske-h')?.focus();
  await load();
  if (status.value === 'ready') {
    clearTimeout(timer);
    void validate();
  }
  if (props.fresh) {
    await nextTick();
    (document.getElementById(`${uid}-name`) ?? document.getElementById('ske-h'))?.focus();
  }
});
onBeforeUnmount(() => {
  clearTimeout(timer);
  inflight?.abort();
  if (!props.fresh) backToRow(stackPath(props.node, props.name));
});
</script>

<template>
  <section class="st-section sk-editor" aria-labelledby="ske-h" :data-subject="detail && !fresh ? target : undefined" :data-subject-name="name">
    <a class="st-crumb" :href="stackPath()" @click.prevent="navigate(stackPath(), { replace: true })">‹ Stacks</a>

    <!-- the page's title: the stack, its node and its state -->
    <div class="ske-head">
      <h3 v-if="fresh" id="ske-h" class="ske-title" tabindex="-1">New stack</h3>
      <h3 v-else id="ske-h" class="ske-title" tabindex="-1">{{ name }} <span class="sk-on">on {{ nodeLabel }}</span></h3>
      <span v-if="headerStatus" class="st-status ske-status"><Glyph :kind="headerStatus.glyph" />{{ headerStatus.words }}</span>
      <span v-if="dirty" class="chip">unsaved edits</span>
    </div>

    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'error'" :class="['st-note', loadCode === 'node_unavailable' ? 'hatched' : 'bad']" role="alert">
      <Glyph :kind="loadCode === 'node_unavailable' ? 'off' : 'down'" /><span>{{ loadError }}</span>
      <UiButton v-if="loadCode !== 'not_found'" size="sm" @click="load()">Try again</UiButton>
    </div>

    <template v-else>
      <!-- what this stack is -->
      <p v-if="detail" class="st-lede sk-path">
        <span class="st-mono">{{ detail.path }}/{{ detail.file }}</span>
        <template v-if="detail.location === 'external'"> · adopted in place</template>
        <template v-if="detail.env.present"> · .env with {{ detail.env.keys.length ? detail.env.keys.join(', ') : 'no keys' }}</template>
        <template v-if="metaLine"> · x-chadash: {{ metaLine }}</template>
      </p>
      <div v-if="isProtected" class="st-note sk-prot" role="note">
        <Glyph kind="lock" />
        <span
          >{{ protectedWords }}. You can read it and see what would change. Update Cha Dash, in
          <a :href="updatesPath" @click.prevent="navigate(updatesPath)">Settings → Updates</a>, changes its image.</span
        >
      </div>
      <div v-if="synced" class="st-note sk-synced" role="note"><Glyph kind="link" /><span>This stack follows git. {{ editWhere(synced) }}</span></div>
      <div v-if="detail && writers" class="st-note attn" role="note"><Glyph kind="attn" /><span>{{ writers }}</span></div>
      <div v-if="detail?.drift && !isProtected" class="st-note attn" role="note">
        <Glyph kind="attn" />
        <span>The file on disk was edited outside Cha Dash since its last commit. Accept those edits to make them the stack’s history, or deploying will refuse.</span>
        <UiButton v-if="canUndoable" size="sm" :aria-disabled="running ? 'true' : undefined" @click="acceptDrift">Accept edits made outside Cha Dash<span class="tier">T1</span></UiButton>
      </div>

      <!-- services: what runs now -->
      <section v-if="detail && !fresh" class="sk-block sk-services" :aria-labelledby="`${uid}-svc`">
        <h4 :id="`${uid}-svc`" class="sk-sub">Services</h4>
        <p v-if="!detail.services.length" class="st-meta">{{ neverDeployed ? 'Not deployed yet, so nothing runs.' : 'No containers for this stack right now.' }}</p>
        <ul v-else class="st-list">
          <li v-for="s in detail.services" :key="s.name" class="st-row sk-svc">
            <Glyph :kind="serviceWords(s).glyph" />
            <span>
              <span class="t st-mono">{{ s.name }}</span>
              <span class="m st-mono">{{ s.image }}</span>
            </span>
            <span class="end">{{ serviceWords(s).words }}<template v-if="s.restarts"> · restarted {{ s.restarts }}×</template></span>
          </li>
        </ul>
      </section>

      <!-- a new stack's node and name -->
      <div v-if="fresh" class="sk-new">
        <div v-if="nodesStatus === 'loading'" class="st-skel" aria-busy="true" aria-label="Loading the nodes"><span class="skel"></span><span class="skel"></span></div>
        <div v-else-if="nodesStatus === 'absent'" class="st-note hatched" role="status"><Glyph kind="off" /><span>This hub doesn’t serve stacks, so there’s nowhere to put a new one.</span></div>
        <div v-else-if="nodesStatus === 'error'" class="st-note bad" role="alert">
          <Glyph kind="down" /><span>{{ nodesError || 'The nodes couldn’t be loaded.' }} Without them there’s nowhere to put a new stack.</span>
          <UiButton size="sm" @click="emit('retry')">Try again</UiButton>
        </div>
        <div v-else-if="!onlineNodes.length" class="st-note hatched" role="status"><Glyph kind="off" /><span>No node is online, so there’s nowhere to put a new stack right now.</span></div>
        <template v-else>
          <UiField label="Node" v-slot="{ control }">
            <select v-bind="control" v-model="newNode">
              <option v-for="n in onlineNodes" :key="n.node" :value="n.node">{{ n.name || n.node }} · {{ n.root }}</option>
            </select>
          </UiField>
          <UiField
            :id="`${uid}-name`"
            label="Name"
            help="The compose project name. Deploying creates its folder and compose.yaml in the node’s stacks root."
            :error="nameTouched && nameProblem"
            v-slot="{ control }"
          >
            <input
              v-bind="control"
              v-model="newName"
              type="text"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              maxlength="64"
              placeholder="media"
              @blur="nameTouched = true"
            />
          </UiField>
        </template>
      </div>

      <!-- the editor -->
      <div class="sk-ed-head">
        <label :for="`${uid}-yaml`" class="sk-label">{{ fresh ? 'compose.yaml' : detail?.file || 'compose.yaml' }}</label>
        <span v-if="detail?.draft && !fresh" class="st-meta">
          draft · revision {{ detail.draft.revision }} · {{ sourceWords(detail.draft.source) || `saved by ${detail.draft.updated_by}` }} <span :title="absolute(detail.draft.updated_at)">{{ ago(detail.draft.updated_at, now) }}</span>
        </span>
        <span v-else-if="!fresh" class="st-meta">no draft · showing the committed file</span>
      </div>
      <UiCodeEditor
        :id="`${uid}-yaml`"
        ref="area"
        v-model="content"
        class="sk-ed"
        language="yaml"
        :marks="lineMarks"
        :readonly="readOnly"
        :aria-invalid="counts.error ? true : undefined"
        :aria-describedby="`${uid}-sum`"
      />

      <!-- what the hub says about it -->
      <div class="sk-check">
        <p :id="`${uid}-sum`" :class="['sk-sum', { bad: counts.error || validateError, busy: pending && !validateError }]" role="status" aria-live="polite">
          <Glyph :kind="validateError || counts.error ? 'down' : pending ? 'prog' : counts.warning ? 'attn' : 'check'" />
          <span>{{ where ? summary : fresh ? 'Name the stack and Cha Dash checks the file as you type.' : '' }}</span>
        </p>
        <ul v-if="validation?.messages.length" class="sk-msgs" aria-label="What the hub found in the file">
          <li v-for="(m, i) in validation.messages" :key="i" :class="['sk-msg', m.severity]">
            <Glyph :kind="SEVERITY_GLYPH[m.severity] ?? 'off'" :label="m.severity" />
            <button v-if="m.line" type="button" class="sk-line" :aria-label="`Go to line ${m.line}`" @click="gotoLine(m.line)">line {{ m.line }}</button>
            <span v-if="m.service" class="st-mono">{{ m.service }}</span>
            <span class="sk-msg-t">{{ m.message }}</span>
          </li>
        </ul>
      </div>

      <section v-if="secrets.length" class="sk-secrets" :aria-labelledby="`${uid}-sec-h`">
        <h4 :id="`${uid}-sec-h`" class="sk-sub" tabindex="-1">Secrets it references</h4>
        <ul class="sk-chips" aria-label="Secrets the file references">
          <li v-for="s in secrets" :key="s.name" :class="['chip', { unset: !s.set }]">
            <Glyph :kind="s.set ? 'check' : 'attn'" /><span class="st-mono">{{ s.name }}</span> · {{ s.set ? 'set' : 'not set' }}
          </li>
        </ul>
        <template v-if="unset.length && !isProtected">
          <p class="st-meta">
            {{ andList(unset) }} {{ unset.length === 1 ? 'isn’t' : 'aren’t' }} set yet, so Deploy waits. Set {{ unset.length === 1 ? 'it' : 'each one' }} here: Cha Dash keeps
            the value and never shows it again. Every secret is in
            <a :href="secretsPath" @click.prevent="navigate(secretsPath)">Stack secrets</a>.
          </p>
          <ul class="sk-setlist" aria-label="Secrets to set">
            <li v-for="n in unset" :key="n">
              <UiButton :id="setId(n)" size="sm" :aria-expanded="setting === n ? 'true' : 'false'" :aria-controls="setting === n ? `${uid}-sf` : undefined" @click="openSet(n)"
                >Set <span class="st-mono">{{ n }}</span></UiButton
              >
              <form v-if="setting === n" :id="`${uid}-sf`" class="sk-setform" novalidate :aria-label="`Set ${n}`" @submit.prevent="saveSecret(n)" @keydown.esc.prevent.stop="closeSet(n)">
                <UiField :id="`${uid}-sv`" :label="`Value for ${n}`" :error="setError" v-slot="{ control }">
                  <input v-bind="control" v-model="setValue" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" />
                </UiField>
                <span class="st-acts sk-setacts">
                  <UiButton type="submit" variant="primary" size="sm" :aria-disabled="setSaving ? 'true' : undefined" :aria-busy="setSaving || undefined">{{ setSaving ? 'Saving…' : 'Save' }}</UiButton>
                  <UiButton size="sm" variant="ghost" @click="closeSet(n)">Cancel</UiButton>
                </span>
              </form>
            </li>
          </ul>
        </template>
      </section>

      <div v-if="validation?.plan" class="sk-plan">
        <h4 class="sk-sub">What deploying does</h4>
        <div class="st-scroll" tabindex="0" role="group" aria-label="What deploying does, per service">
          <table class="sk-table">
            <caption class="sr">The plan per service</caption>
            <thead>
              <tr><th scope="col">Service</th><th scope="col">Change</th><th scope="col">Image</th><th scope="col">Why</th></tr>
            </thead>
            <tbody>
              <tr v-for="s in validation.plan.services" :key="s.name" :class="s.action">
                <th scope="row" class="st-mono">{{ s.name }}</th>
                <td>{{ PLAN_WORDS[s.action] ?? s.action }}<template v-if="s.pull"> · pull</template></td>
                <td class="st-mono">{{ s.image ?? '' }}</td>
                <td>{{ s.reason ?? '' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p class="st-meta">{{ downtime }}</p>
      </div>

      <div v-if="changes" class="sk-diffwrap">
        <h4 class="sk-sub">{{ fresh || !detail?.content ? 'The new file' : 'Changes against the committed file' }}</h4>
        <pre class="sk-diff" tabindex="0"><span v-for="(d, i) in validation!.diff" :key="i" :class="['dl', d.op === '+' ? 'add' : d.op === '-' ? 'del' : d.op === '…' ? 'fold' : 'eq']"><span v-if="d.op === '+'" class="sr">added: </span><span v-else-if="d.op === '-'" class="sr">removed: </span><span aria-hidden="true">{{ d.op === '…' ? '⋯' : d.op }} </span>{{ d.text }}</span></pre>
      </div>

      <!-- save, discard, deploy -->
      <div v-if="conflict !== undefined" class="st-note attn sk-conflict" role="alert">
        <Glyph kind="attn" />
        <span>{{ conflictWords }}</span>
        <span class="st-acts sk-note-acts">
          <UiButton size="sm" @click="loadTheirs">Load theirs (drops your edits)</UiButton>
          <UiButton size="sm" :aria-disabled="saving ? 'true' : undefined" @click="!saving && save(conflict)">Save mine over theirs</UiButton>
        </span>
      </div>
      <div v-if="mine !== undefined" class="st-note sk-mine" role="status">
        <Glyph kind="off" />
        <span>This is {{ theirs?.by ? `${theirs.by}’s` : 'their' }} draft. Your edits aren’t in the editor now, but they’re kept until you choose.</span>
        <span class="st-acts sk-note-acts">
          <UiButton size="sm" @click="putMineBack">Put mine back</UiButton>
          <UiButton size="sm" variant="ghost" @click="mine = undefined">Keep theirs</UiButton>
        </span>
      </div>
      <p v-if="saveError" class="err" role="alert">{{ saveError }}</p>
      <div v-if="confirmDiscard" class="st-confirm" role="group" :aria-label="neverDeployed ? `Delete the new stack ${name}?` : 'Discard the draft?'">
        <span v-if="neverDeployed">Delete the new stack {{ name }}? It has never been deployed, so nothing else is kept.</span>
        <span v-else>Discard the draft? The saved edits go; the committed file stays as it is.</span>
        <UiButton variant="danger-solid" size="sm" :aria-disabled="saving ? 'true' : undefined" :aria-busy="saving || undefined" @click="discard">{{ neverDeployed ? 'Delete stack' : 'Discard draft' }}</UiButton>
        <UiButton :id="`${uid}-keep`" size="sm" @click="keepDraft">Keep it</UiButton>
      </div>

      <div v-if="!isProtected" class="st-acts sk-acts">
        <UiButton v-if="!synced" :id="`${uid}-save`" :aria-disabled="saveBlocked ? 'true' : undefined" :aria-busy="saving || undefined" @click="onSaveDraft">
          {{ saving ? 'Saving…' : 'Save draft' }}
        </UiButton>
        <UiButton v-if="!fresh && detail?.draft && !confirmDiscard && !synced" :id="`${uid}-discard`" variant="ghost" :aria-disabled="saving ? 'true' : undefined" @click="!saving && askDiscard()">Discard draft</UiButton>
        <template v-if="!fresh && canHold">
          <UiButton :id="`${uid}-deploy`" variant="primary" class="sk-deploy" :aria-disabled="deployBlock ? 'true' : undefined" :aria-describedby="deployBlock ? `${uid}-why` : undefined" @click="deploy">
            Deploy<span class="tier">T2</span>
          </UiButton>
          <span v-if="deployBlock" :id="`${uid}-why`" class="st-meta sk-why">{{ deployBlock }}</span>
        </template>
      </div>
      <p v-else-if="!fresh && canHold" class="st-acts sk-acts">
        <UiButton :id="`${uid}-deploy`" variant="primary" class="sk-deploy" aria-disabled="true" :aria-describedby="`${uid}-why`">Deploy<span class="tier">T2</span></UiButton>
        <span :id="`${uid}-why`" class="st-meta sk-why">{{ deployBlock }}</span>
      </p>

      <!-- the task working on it, and how it ended (TaskPresence announces it; not a live region here) -->
      <div v-if="task" :class="['sk-task', running ? 'live' : outcome?.tone]">
        <template v-if="running">
          <div class="sk-task-h">
            <Glyph kind="prog" />
            <b>{{ task.label }}</b>
            <span>· {{ taskStep }}<template v-if="pct !== undefined"> · {{ pct }}%</template></span>
          </div>
          <div v-if="pct !== undefined" class="sk-bar" aria-hidden="true"><span :style="{ width: `${pct}%` }"></span></div>
        </template>
        <template v-else-if="outcome">
          <div class="sk-task-h">
            <Glyph :kind="outcome.tone === 'ok' ? 'check' : outcome.tone === 'attn' ? 'attn' : 'down'" />
            <b>{{ outcome.headline }}</b>
          </div>
          <p v-if="outcome.message" class="sk-task-m">{{ outcome.message }}</p>
          <p v-if="nextWords" class="sk-task-m sk-next">{{ nextWords }}</p>
        </template>
        <pre v-if="task.log?.length" class="sk-log" tabindex="0">{{ task.log.slice(-12).join('\n') }}</pre>
        <div v-if="!running" class="st-acts sk-task-acts">
          <UiButton
            v-if="goodBefore && canRollBack"
            size="sm"
            :aria-disabled="rollbackBlock ? 'true' : undefined"
            :aria-describedby="rollbackBlock ? `${uid}-tkwhy` : undefined"
            @click="reviewRollback(goodBefore)"
          >
            Roll back to {{ goodBefore.short }}<span class="tier">T2</span>
          </UiButton>
          <UiButton v-if="outcome && outcome.tone !== 'ok' && logsShown" size="sm" @click="followLogs">Follow the logs</UiButton>
          <UiButton v-if="outcome && outcome.tone !== 'ok' && (outcome.code === 'drift' || detail?.drift) && canUndoable && !isProtected" size="sm" @click="acceptDrift">
            Accept edits made outside Cha Dash<span class="tier">T1</span>
          </UiButton>
          <UiButton variant="ghost" size="sm" @click="dismiss">Dismiss</UiButton>
        </div>
        <p v-if="!running && goodBefore && canRollBack && rollbackBlock" :id="`${uid}-tkwhy`" class="st-meta sk-why">{{ rollbackBlock }}</p>
      </div>

      <!-- the stack's lifecycle: everyday actions as buttons, rare and destructive ones in its menu -->
      <section v-if="detail && !fresh && detail.managed && !detail.protected && canUndoable" class="sk-block sk-manage" :aria-labelledby="`${uid}-mng`">
        <h4 :id="`${uid}-mng`" class="sk-sub">Manage</h4>
        <StackManage :detail="detail" :busy="running" :unsaved="dirty" :refuses="detail.refuses" />
      </section>

      <!-- logs: managed stacks, Operator and up -->
      <StackLogs v-if="detail && logsShown" ref="logs" :node="detail.node" :stack="detail.name" />

      <!-- history -->
      <section v-if="detail && !fresh" class="sk-block" :aria-labelledby="`${uid}-hist`">
        <h4 :id="`${uid}-hist`" class="sk-sub">History</h4>
        <p v-if="!detail.history.length" class="st-meta">Nothing deployed yet. The first deploy starts the history.</p>
        <template v-else>
          <p v-if="rollbackBlock && detail.history.length > 1 && canRollBack" :id="`${uid}-rbwhy`" class="st-meta sk-why"><Glyph kind="attn" />{{ rollbackBlock }}</p>
          <ol class="st-list sk-hist">
            <li v-for="(h, i) in detail.history" :key="h.commit" :class="['st-row', 'sk-h', h.kind]">
              <span :class="['sk-kind', h.kind]"><Glyph :kind="(KIND_WORDS[h.kind] ?? KIND_WORDS.other).glyph" />{{ (KIND_WORDS[h.kind] ?? KIND_WORDS.other).label }}</span>
              <span>
                <span class="t">{{ h.subject }}</span>
                <span class="m"><span class="st-mono">{{ h.short }}</span> · {{ h.author }} · <span :title="absolute(h.at)">{{ ago(h.at, now) }}</span><template v-if="i === 0"> · current</template></span>
              </span>
              <span class="end">
                <UiButton
                  v-if="i > 0 && canRollBack"
                  variant="ghost"
                  size="sm"
                  :aria-disabled="rollbackBlock ? 'true' : undefined"
                  :aria-describedby="rollbackBlock ? `${uid}-rbwhy` : undefined"
                  :aria-label="`Roll back to this: ${h.short}, ${h.subject}`"
                  aria-haspopup="dialog"
                  @click="reviewRollback(h)"
                >
                  Roll back to this<span class="tier">T2</span>
                </UiButton>
              </span>
            </li>
          </ol>
        </template>
      </section>

      <StackSync
        v-if="detail && !fresh"
        :node="node"
        :stack="name"
        :protected="isProtected"
        :protected-reason="detail.protected_reason ?? ''"
        :secret-names="detail.secrets.map((s) => s.name)"
        :replaces="followReplaces"
        @changed="onSyncChanged"
      />
    </template>

    <!-- Roll back to this: what that version changes, before the hold -->
    <UiDialog v-if="review" size="lg" class="sk-rb" :title="`Roll back ${name} to ${review.h.short}?`" close-label="Cancel" @close="closeReview">
      <p class="st-lede">
        {{ review.h.subject }} · {{ review.h.author }} · <span :title="absolute(review.h.at)">{{ ago(review.h.at, now) }}</span>. Rolling back restores that version’s file as a new
        commit, pinned to the images it last ran.
      </p>
      <div v-if="review.state === 'loading'" class="st-meta" role="status"><Glyph kind="prog" /> Reading what that version changes…</div>
      <div v-else-if="review.state === 'error'" class="st-note attn" role="alert"><Glyph kind="attn" /><span>{{ review.error }} You can still roll back; the next step lists what it does.</span></div>
      <template v-else-if="review.v">
        <div v-if="reviewUnset.length" class="st-note attn" role="note">
          <Glyph kind="attn" /><span>That version references {{ andList(reviewUnset) }}, which {{ reviewUnset.length === 1 ? 'isn’t' : 'aren’t' }} set. Rolling back fails until {{ reviewUnset.length === 1 ? 'it is' : 'they are' }}.</span>
        </div>
        <template v-if="reviewChanges">
          <h3 class="sk-sub">Changes from the committed file to {{ review.h.short }}</h3>
          <pre class="sk-diff" tabindex="0" :aria-label="`Changes from the committed file to ${review.h.short}`"><span v-for="(d, i) in review.v.diff" :key="i" :class="['dl', d.op === '+' ? 'add' : d.op === '-' ? 'del' : d.op === '…' ? 'fold' : 'eq']"><span v-if="d.op === '+'" class="sr">added: </span><span v-else-if="d.op === '-'" class="sr">removed: </span><span aria-hidden="true">{{ d.op === '…' ? '⋯' : d.op }} </span>{{ d.text }}</span></pre>
        </template>
        <p v-else class="st-meta">Its file is the same as the committed one: rolling back puts back the images it last ran.</p>
        <template v-if="review.v.plan">
          <h3 class="sk-sub">What it does per service</h3>
          <div class="st-scroll" tabindex="0" role="group" aria-label="What rolling back does, per service">
            <table class="sk-table">
              <caption class="sr">The rollback per service</caption>
              <thead>
                <tr><th scope="col">Service</th><th scope="col">Change</th><th scope="col">Why</th></tr>
              </thead>
              <tbody>
                <tr v-for="s in review.v.plan.services" :key="s.name" :class="s.action">
                  <th scope="row" class="st-mono">{{ s.name }}</th>
                  <td>{{ PLAN_WORDS[s.action] ?? s.action }}</td>
                  <td>{{ s.reason ?? '' }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </template>
      <template #foot>
        <UiButton @click="closeReview">Cancel</UiButton>
        <UiButton variant="primary" :aria-disabled="review.state === 'loading' ? 'true' : undefined" @click="review.state !== 'loading' && confirmRollback()">
          Roll back to {{ review.h.short }}<span class="tier">T2</span>
        </UiButton>
      </template>
    </UiDialog>
  </section>
</template>

<style>
.ske-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2) var(--space-3);
}
.ske-title {
  font: var(--weight-medium) var(--type-title) / 1.2 var(--font-ui);
  letter-spacing: -0.006em;
  color: var(--text);
  overflow-wrap: anywhere;
}
.ske-title:focus {
  outline: none;
}
.ske-title:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
  border-radius: var(--radius-sm);
}
.sk-on {
  font: var(--weight-regular) var(--type-body) / 1.2 var(--font-ui);
  color: var(--text-3);
  text-transform: none;
  letter-spacing: 0;
}
.sk-path {
  overflow-wrap: anywhere;
}
.sk-services {
  margin-top: 0;
}
.sk-new {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}
.sk-ed-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.sk-label {
  font: var(--weight-medium) var(--type-small) / 1.2 var(--font-num);
  color: var(--text-2);
}
.sk-ed {
  --ce-height: clamp(16rem, 48vh, 34rem);
}
.sk-check {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.sk-sum {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--type-small);
  color: var(--text-2);
}
.sk-sum.bad {
  color: var(--down-text);
}
.sk-msgs {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.sk-msg {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: var(--type-small);
  line-height: 1.45;
  color: var(--text);
}
/* 24 px at least, so a tap on one line number doesn't land on the next (WCAG 2.5.8). */
.sk-line {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 24px;
  min-height: 24px;
  padding: 0 6px;
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-xs);
  background: none;
  font: var(--weight-medium) var(--type-caption) / 1.4 var(--font-num);
  color: var(--text-2);
}
.sk-line:hover {
  color: var(--text);
}
.sk-secrets {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.sk-secrets .st-meta {
  margin: 0;
  line-height: 1.45;
}
.sk-chips,
.sk-setlist {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.sk-setlist {
  flex-direction: column;
  align-items: flex-start;
}
.sk-chips .chip.unset {
  border-color: color-mix(in oklch, var(--attention) 55%, var(--line-2));
}
.sk-setform {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-2);
}
.sk-setform .field {
  flex: 1 1 14rem;
  margin: 0;
}
.sk-setacts,
.sk-note-acts {
  margin: 0;
}
.sk-plan,
.sk-diffwrap {
  min-width: 0;
  max-width: 100%;
}
.sk-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--type-small);
}
.sk-table th,
.sk-table td {
  padding: 6px 8px;
  border-bottom: var(--hairline) solid var(--line);
  text-align: left;
  vertical-align: top;
  overflow-wrap: anywhere;
}
.sk-table thead th {
  font: var(--weight-medium) var(--type-micro) / 1 var(--font-num);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
  color: var(--text-3);
}
.sk-table tr.unchanged td,
.sk-table tr.unchanged th {
  color: var(--text-3);
}
.sk-table tr.remove td:nth-child(2) {
  color: var(--down-text);
}
.sk-diff,
.sk-log {
  margin: 0;
  max-width: 100%;
  max-height: 22rem;
  overflow: auto;
  padding: 8px 0;
  border: var(--hairline) solid var(--line);
  border-radius: var(--radius-md);
  font: var(--weight-regular) var(--type-caption) / 1.55 var(--font-num);
  color: var(--text-2);
}
.sk-diff .dl {
  display: block;
  width: max-content;
  min-width: 100%;
  padding-inline: 10px;
  white-space: pre;
}
.sk-diff .add {
  background: color-mix(in oklch, var(--progress) 14%, transparent);
  color: var(--text);
}
.sk-diff .del {
  background: var(--down-bg);
  color: var(--text);
}
.sk-diff .fold {
  color: var(--text-3);
  font-style: italic;
}
.sk-log {
  padding-inline: 10px;
  white-space: pre-wrap;
  max-height: 12rem;
}
.sk-acts {
  margin-top: var(--space-2);
}
.sk-why {
  flex: 1 1 16rem;
}
p.sk-why {
  display: flex;
  gap: 6px;
  align-items: flex-start;
  margin: 0;
}
.sk-task {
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
.sk-task > pre {
  align-self: stretch;
}
.sk-task.attn {
  border-color: color-mix(in oklch, var(--attention) 55%, var(--line));
  background: var(--attention-bg);
}
.sk-task.bad {
  border-color: color-mix(in oklch, var(--down) 55%, var(--line));
  background: var(--down-bg);
}
.sk-task-h {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}
.sk-task-m {
  color: var(--text-2);
  line-height: 1.45;
}
.sk-next {
  color: var(--text);
}
.sk-task-acts {
  margin: 0;
}
.sk-bar {
  align-self: stretch;
  height: 3px;
  border-radius: var(--radius-full);
  background: color-mix(in oklch, var(--text) 9%, transparent);
  overflow: hidden;
}
.sk-bar > span {
  display: block;
  height: 100%;
  background: var(--progress);
  transition: width var(--motion-fade-duration) var(--motion-fade-easing);
}
.sk-block {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
.sk-svc,
.sk-h {
  grid-template-columns: auto minmax(0, 1fr) auto;
}
.sk-kind {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-width: 7.5em;
  font: var(--weight-medium) var(--type-caption) / 1.2 var(--font-num);
  color: var(--text-2);
}
.sk-kind.rollback {
  color: var(--attention-text);
}
.sk-hist {
  padding: 0;
}
.sk-rb .st-lede,
.sk-rb .st-note,
.sk-rb > .dlg-body > .st-meta {
  margin: 0 0 var(--space-3);
}
.sk-rb .sk-sub {
  margin: var(--space-3) 0 var(--space-2);
}
@media (max-width: 719px) {
  .sk-h {
    grid-template-columns: minmax(0, 1fr);
  }
  .sk-h .end {
    justify-content: flex-start;
  }
}
</style>
