<script setup lang="ts">
/**
 * Stack secrets: the values compose files reference as `${secret:<name>}`,
 * resolved in memory at deploy time. Write-only: the hub names them, says
 * whether each is set and which stacks use it (`used_by`), and lists the
 * names a stack references that aren't stored yet as "not set".
 *
 * - Set and Replace edit in the row: a password field labelled with the
 *   secret's name, Save and Cancel, focus back on the row's button after.
 * - Add a secret is its own small form. Under Name it says, as you type,
 *   whether the name is new, replaces a stored one, or differs from one only
 *   in case (names are case-sensitive), and it states the name rule.
 * - Delete names the stacks that use the secret and what breaks. The hub
 *   refuses an in-use delete (409 secret_in_use) unless forced: when the
 *   stacks it names are the ones the confirm showed, it goes ahead;
 *   otherwise the confirm shows the hub's sentence and offers Delete anyway.
 * - Edit in bulk is one masked field per secret (names stay readable), plus
 *   a paste box that reads .env lines (parseSecretBulk) into those fields.
 * - "Show what I type" is a checkbox beside the fields it affects. Stored
 *   values never come back.
 *
 * A typed value stays in its field until it's saved, so a cancelled step-up
 * or a refusal can be retried; it's cleared on success and on Cancel.
 * `?secret=<name>` in the address opens that secret's row in set mode (the
 * stack page links here when a secret is missing).
 */
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { ApiError } from '../lib/api';
import { ago } from '../lib/format';
import { hubWords } from '../lib/actions';
import { navigate, route, stackPath } from '../lib/router';
import { useLeaveGuard } from '../lib/leave';
import { StepUpCancelled } from '../stores/actions';
import { focusFirst } from '../lib/focus';
import { useUi } from '../stores/ui';
import {
  SECRET_BULK_HELP,
  SECRET_NAME_RULE,
  andList,
  deleteSecret,
  listSecrets,
  parseSecretBulk,
  putSecret,
  putSecrets,
  secretInUse,
  secretNameKind,
  secretNameProblem,
  secretUseWords,
  type SecretUse,
  type StackSecret,
} from './stacks';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';

const ui = useUi();
const uid = useId();
const secrets = ref<StackSecret[]>([]);
/** absent: the hub has no stacks API (a 404, as on the Demo Home). */
const status = ref<'loading' | 'ready' | 'absent' | 'error'>('loading');
const loadError = ref('');
const now = ref(Date.now());

const ids = {
  set: (n: string) => `${uid}-set-${n}`,
  del: (n: string) => `${uid}-del-${n}`,
  delCancel: (n: string) => `${uid}-dc-${n}`,
  edit: `${uid}-edit`,
  editVal: `${uid}-edit-val`,
  addName: `${uid}-add-name`,
  addVal: `${uid}-add-val`,
  bulkOpen: `${uid}-bulk-open`,
  bulkVal: (i: number) => `${uid}-bv-${i}`,
  paste: `${uid}-paste`,
  pasteRules: `${uid}-paste-rules`,
};

const stillHere = 'The value is still in the field: press Save to try again.';

// ── words ──

const usedWords = (uses: SecretUse[]) => andList(secretUseWords(uses));
const verb = (uses: SecretUse[], one: string, many: string) => (uses.length === 1 ? one : many);

/** The toast after a save: who picks it up, or that nobody does yet. */
function savedWords(names: string[]): string {
  if (names.length === 1) {
    const n = names[0]!;
    const uses = secrets.value.find((s) => s.name === n)?.used_by ?? [];
    return uses.length
      ? `Saved ${n}. ${usedWords(uses)} ${verb(uses, 'uses', 'use')} it from the next deploy.`
      : `Saved ${n}. No stack uses it yet: reference it as \${secret:${n}}.`;
  }
  const fresh = names.filter((n) => !secrets.value.some((s) => s.name === n));
  return `Saved ${andList(names)}.${fresh.length ? ` ${andList(fresh)} ${fresh.length === 1 ? 'is' : 'are'} new.` : ''}`;
}

// ── loading ──

function loadWords(err: unknown): string {
  if (err instanceof ApiError && err.status === 0) return 'Can’t reach the Cha Dash hub, so stack secrets can’t be shown.';
  if (err instanceof ApiError && err.status === 403) return 'Your role can’t see stack secrets.';
  return 'Stack secrets couldn’t be loaded.';
}

async function load(): Promise<void> {
  try {
    secrets.value = (await listSecrets()).sort((a, b) => a.name.localeCompare(b.name));
    status.value = 'ready';
    now.value = Date.now();
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) status.value = 'absent';
    else {
      status.value = 'error';
      loadError.value = loadWords(err);
    }
  }
}

function retry(): void {
  status.value = 'loading';
  void load();
}

// ── set or replace, in the row ──

const editing = ref('');
const editValue = ref('');
const editError = ref('');
const editReveal = ref(false);
const editSaving = ref(false);

function resetEdit(): void {
  editing.value = '';
  editValue.value = '';
  editError.value = '';
  editReveal.value = false;
}

async function openEdit(s: StackSecret): Promise<void> {
  if (editing.value === s.name) return cancelEdit(s);
  resetEdit();
  editing.value = s.name;
  await nextTick();
  document.getElementById(ids.editVal)?.focus();
}

function cancelEdit(s: StackSecret): void {
  resetEdit();
  void focusFirst(ids.set(s.name), 'sks-h');
}

async function saveEdit(s: StackSecret): Promise<void> {
  // aria-disabled, not disabled, while saving: the button keeps focus, so the
  // step-up dialog hands it back there when it closes.
  if (editSaving.value) return;
  const typed = editValue.value;
  if (!typed) {
    editError.value = `Type the ${s.set ? 'new ' : ''}value for ${s.name}.`;
    document.getElementById(ids.editVal)?.focus();
    return;
  }
  editError.value = '';
  editSaving.value = true;
  try {
    await ui.withStepUp(`${s.set ? 'Replace' : 'Set'} the stack secret ${s.name}`, () => putSecret(s.name, typed));
    ui.toast(savedWords([s.name]));
    resetEdit();
    await load();
    void focusFirst(ids.set(s.name), 'sks-h');
  } catch (err) {
    editError.value = err instanceof StepUpCancelled ? `Not saved. ${stillHere}` : `${hubWords(err, `${s.name} wasn’t saved.`)} ${stillHere}`;
  } finally {
    editSaving.value = false;
  }
}

// ── add a secret ──

const addName = ref('');
const addValue = ref('');
const addNameError = ref('');
const addError = ref('');
const addReveal = ref(false);
const addSaving = ref(false);
const addKind = computed(() => secretNameKind(addName.value.trim(), secrets.value));
watch(addName, () => (addNameError.value = ''));

/** The hint under Name, live as it's typed. */
const addHint = computed(() => {
  const k = addKind.value;
  const n = addName.value.trim();
  switch (k.kind) {
    case 'empty':
      return `Names are case-sensitive: DB_PASSWORD and db_password are two secrets. ${SECRET_NAME_RULE}`;
    case 'invalid':
      return k.message;
    case 'stored':
      return `${n} is stored already. Saving replaces its value${k.secret.used_by.length ? `, used by ${usedWords(k.secret.used_by)}` : ''}.`;
    case 'wanted':
      return `New. ${usedWords(k.secret.used_by)} ${verb(k.secret.used_by, 'needs', 'need')} it.`;
    case 'twin':
      return `New secret. Names are case-sensitive, so this isn’t ${k.secret.name}.`;
    default:
      return `New secret. No stack uses ${n} yet.`;
  }
});
/** The short version, announced when it changes (the hint itself is the field's description). */
const addKindWords = computed(() => {
  const k = addKind.value.kind;
  return k === 'stored' ? 'Replaces a stored secret.' : k === 'invalid' ? 'Not a valid name.' : k === 'empty' ? '' : 'New secret.';
});

async function saveAdd(): Promise<void> {
  if (addSaving.value) return;
  const n = addName.value.trim();
  addNameError.value = secretNameProblem(n);
  addError.value = addValue.value ? '' : 'Type the value to store.';
  if (addNameError.value) return void document.getElementById(ids.addName)?.focus();
  if (addError.value) return void document.getElementById(ids.addVal)?.focus();
  addSaving.value = true;
  const typed = addValue.value;
  try {
    await ui.withStepUp(`Set the stack secret ${n}`, () => putSecret(n, typed));
    ui.toast(savedWords([n]));
    addName.value = '';
    addValue.value = '';
    addReveal.value = false;
    // Focus stays on the Save button, where the step-up dialog handed it back.
    await load();
  } catch (err) {
    addError.value = err instanceof StepUpCancelled ? `Not saved. ${stillHere}` : `${hubWords(err, `${n} wasn’t saved.`)} ${stillHere}`;
  } finally {
    addSaving.value = false;
  }
}

// ── delete ──

const confirmDelete = ref('');
const deleting = ref('');
const deleteError = ref('');
/** The hub's 409: stacks use it that the confirm didn't name. */
const inUse = ref<{ message: string } | null>(null);

/** Open the confirm group and put focus on its Cancel, the safe choice. */
function askDelete(s: StackSecret): void {
  confirmDelete.value = s.name;
  deleteError.value = '';
  inUse.value = null;
  void focusFirst(ids.delCancel(s.name));
}

function cancelDelete(s: StackSecret): void {
  confirmDelete.value = '';
  inUse.value = null;
  deleteError.value = '';
  void focusFirst(ids.del(s.name), 'sks-h');
}

async function remove(s: StackSecret, force = false): Promise<void> {
  if (deleting.value) return;
  deleting.value = s.name;
  deleteError.value = '';
  const shown = new Set(s.used_by.map((u) => `${u.node}/${u.stack}`));
  const before = secrets.value.map((x) => x.name);
  try {
    await ui.withStepUp(`Delete the stack secret ${s.name}`, async () => {
      if (force) return deleteSecret(s.name, { force: true });
      try {
        return await deleteSecret(s.name);
      } catch (err) {
        // The confirm named these stacks, so the person has seen what breaks.
        const refused = secretInUse(err);
        if (refused && refused.stacks.length && refused.stacks.every((x) => shown.has(`${x.node}/${x.stack}`))) return deleteSecret(s.name, { force: true });
        throw err;
      }
    });
    confirmDelete.value = '';
    inUse.value = null;
    ui.toast(s.used_by.length ? `Deleted ${s.name}. ${usedWords(s.used_by)} won’t deploy until it’s set again.` : `Deleted ${s.name}.`);
    await load();
    // A stack still references it: the row stays, now "not set". Otherwise
    // the next row, the one before, the Add form, the heading.
    const i = before.indexOf(s.name);
    const near = [s.name, before[i + 1], before[i - 1]].filter((n): n is string => !!n).map(ids.set);
    void focusFirst(...near, ids.addName, 'sks-h');
  } catch (err) {
    const refused = secretInUse(err);
    if (refused) inUse.value = { message: refused.message };
    else deleteError.value = err instanceof StepUpCancelled ? `${s.name} wasn’t deleted.` : hubWords(err, `${s.name} wasn’t deleted.`);
  } finally {
    deleting.value = '';
  }
}

// ── edit in bulk ──

interface BulkRow {
  name: string;
  value: string;
  /** Not in the list: a name the paste box brought in. */
  fresh: boolean;
}

const bulkOpen = ref(false);
const bulkRows = ref<BulkRow[]>([]);
const bulkError = ref('');
const bulkReveal = ref(false);
const bulkSaving = ref(false);
const pasteText = ref('');
const pasteError = ref('');
const pasteNote = ref('');
const bulkCount = computed(() => bulkRows.value.filter((r) => r.value).length);

async function openBulk(): Promise<void> {
  bulkRows.value = secrets.value.map((s) => ({ name: s.name, value: '', fresh: false }));
  bulkError.value = '';
  pasteText.value = '';
  pasteError.value = '';
  pasteNote.value = '';
  bulkReveal.value = false;
  bulkOpen.value = true;
  await nextTick();
  document.getElementById(bulkRows.value.length ? ids.bulkVal(0) : ids.paste)?.focus();
}

function closeBulk(): void {
  bulkOpen.value = false;
  bulkRows.value = [];
  pasteText.value = '';
  bulkError.value = '';
  void focusFirst(ids.bulkOpen, 'sks-h');
}

/**
 * Put .env lines into the rows. Returns the lines that didn't read, with
 * their errors, so typed text keeps only those (pasted text never shows).
 */
function fill(text: string, where: string): string[] {
  const { set, errors } = parseSecretBulk(text);
  const names = Object.keys(set);
  for (const n of names) {
    const row = bulkRows.value.find((r) => r.name === n);
    if (row) row.value = set[n]!;
    else bulkRows.value.push({ name: n, value: set[n]!, fresh: true });
    delete set[n];
  }
  const fresh = names.filter((n) => bulkRows.value.find((r) => r.name === n)?.fresh);
  pasteNote.value = names.length
    ? `Filled in ${names.length === 1 ? 'a value' : `${names.length} values`}: ${andList(names)}.${fresh.length ? ` ${andList(fresh)} ${fresh.length === 1 ? 'is' : 'are'} new.` : ''}`
    : '';
  const lines = text.split(/\r?\n/);
  pasteError.value = errors.map((e, i) => `Line ${where === 'kept' ? i + 1 : e.line}${where === 'pasted' ? ' of what you pasted' : ''}: ${e.message}`).join(' ');
  return errors.map((e) => lines[e.line - 1] ?? '');
}

function onPaste(e: ClipboardEvent): void {
  const text = e.clipboardData?.getData('text/plain');
  if (!text) return;
  // Straight into the masked fields: the pasted values never show in the box.
  e.preventDefault();
  fill(text, 'pasted');
}

function fillTyped(): void {
  if (!pasteText.value.trim()) {
    pasteError.value = 'Paste or type name=value lines first.';
    return;
  }
  // Typed text is on screen already; what didn't read stays to be fixed.
  pasteText.value = fill(pasteText.value, 'kept').join('\n');
}

async function saveBulk(): Promise<void> {
  if (bulkSaving.value) return;
  if (pasteText.value.trim()) {
    bulkError.value = 'The paste box still has text. Press Fill in, or clear it.';
    return;
  }
  // Read the rows afresh on every Save, so a retry sends what's on screen.
  const set: Record<string, string> = {};
  for (const r of bulkRows.value) if (r.value) set[r.name] = r.value;
  const names = Object.keys(set);
  if (!names.length) {
    bulkError.value = 'Type a value for at least one secret.';
    return;
  }
  bulkError.value = '';
  bulkSaving.value = true;
  try {
    await ui.withStepUp(`Set ${names.length} stack secret${names.length === 1 ? '' : 's'}`, () => putSecrets(set));
    ui.toast(savedWords(names));
    bulkOpen.value = false;
    bulkRows.value = [];
    await load();
    void focusFirst(ids.bulkOpen, 'sks-h');
  } catch (err) {
    const kept = 'Your values are still in the fields: press Save to try again.';
    bulkError.value = err instanceof StepUpCancelled ? `Not saved. ${kept}` : `${hubWords(err, 'Nothing was saved.')} ${kept}`;
  } finally {
    for (const k of Object.keys(set)) delete set[k];
    bulkSaving.value = false;
  }
}

function dropRow(i: number): void {
  bulkRows.value.splice(i, 1);
  void focusFirst(ids.bulkVal(Math.min(i, bulkRows.value.length - 1)), ids.paste);
}

// ── ?secret=<name> ──

// ── a typed value isn't lost by leaving ──

// A value typed but not saved asks before Settings closes or the page goes
// (lib/leave.ts). No Save there: saving asks for step-up, so it's done here.
useLeaveGuard({
  when: () => !!editValue.value || !!addValue.value || !!pasteText.value.trim() || bulkRows.value.some((r) => r.value),
  what: () => 'Stack secrets',
});

let opened = '';
watch(
  [() => route.value.query['secret'], status],
  ([want, st]) => {
    if (!want) opened = '';
    if (!want || st !== 'ready' || want === opened) return;
    opened = want;
    const s = secrets.value.find((x) => x.name === want);
    if (s) void openEdit(s);
    else {
      addName.value = want;
      void focusFirst(ids.addVal);
    }
  },
  { immediate: true },
);

onMounted(load);
</script>

<template>
  <section id="stack-secrets" class="st-section" aria-labelledby="sks-h">
    <header>
      <h3 id="sks-h" tabindex="-1">Stack secrets</h3>
      <UiButton v-if="status === 'ready' && !bulkOpen" :id="ids.bulkOpen" size="sm" @click="openBulk">Edit in bulk</UiButton>
    </header>
    <p class="st-lede">
      Reference one in a compose file as <code>${secret:name}</code>. Cha Dash fills it in at deploy time and never writes it to disk or git. Values can be
      replaced, never read back.
    </p>

    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'absent'" class="st-note hatched" role="status">
      <Glyph kind="off" /><span>This hub doesn’t keep stack secrets, so there’s nothing to set here.</span>
      <UiButton size="sm" @click="retry">Try again</UiButton>
    </div>
    <div v-else-if="status === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ loadError }}</span>
      <UiButton size="sm" @click="retry">Try again</UiButton>
    </div>

    <template v-else>
      <p v-if="!secrets.length" class="st-meta">No stack secrets yet, and no stack references one.</p>
      <ul v-else class="st-list sks-list" aria-label="Stack secrets">
        <li v-for="s in secrets" :key="s.name">
          <div class="st-row sks-row">
            <Glyph :kind="s.set ? 'check' : 'attn'" />
            <span>
              <span class="t st-mono">{{ s.name }}</span>
              <span class="m sks-use">
                <template v-if="s.set">set<template v-if="s.updated_at"> · changed {{ ago(s.updated_at, now) }}</template> · </template>
                <template v-else>not set · </template>
                <template v-if="!s.used_by.length">Not used by any stack</template>
                <template v-else>
                  <template v-if="s.set">Used by </template>
                  <template v-for="(u, i) in s.used_by" :key="`${u.node}/${u.stack}`">
                    <template v-if="i">, </template>
                    <a :href="stackPath(u.node, u.stack)" @click.prevent="navigate(stackPath(u.node, u.stack))">{{ u.stack }}</a> on {{ u.node_name || u.node }}
                  </template>
                  <template v-if="!s.set">{{ ` ${verb(s.used_by, 'needs', 'need')} it` }}</template>
                </template>
              </span>
            </span>
            <span class="end">
              <UiButton
                :id="ids.set(s.name)"
                :variant="s.set ? 'ghost' : 'default'"
                size="sm"
                :aria-label="`${s.set ? 'Replace' : 'Set'} ${s.name}`"
                :aria-expanded="editing === s.name"
                :aria-controls="editing === s.name ? ids.edit : undefined"
                @click="openEdit(s)"
              >
                {{ s.set ? 'Replace' : 'Set' }}
              </UiButton>
              <UiButton v-if="s.set && confirmDelete !== s.name" :id="ids.del(s.name)" variant="ghost" size="sm" :aria-label="`Delete ${s.name}`" @click="askDelete(s)">
                Delete
              </UiButton>
            </span>
          </div>

          <form v-if="editing === s.name" :id="ids.edit" class="sks-edit" novalidate :aria-label="`${s.set ? 'Replace' : 'Set'} ${s.name}`" @submit.prevent="saveEdit(s)">
            <UiField
              :id="ids.editVal"
              :label="`${s.set ? 'New value for' : 'Value for'} ${s.name}`"
              :help="s.set ? 'Saving replaces the stored value. It can’t be read back.' : 'Write-only: once saved, it can’t be read back.'"
              :error="editError"
              alert
              v-slot="{ control }"
            >
              <input v-bind="control" v-model="editValue" :type="editReveal ? 'text' : 'password'" autocomplete="new-password" autocapitalize="off" spellcheck="false" />
            </UiField>
            <UiField check label="Show what I type" v-slot="{ control }">
              <input v-bind="control" v-model="editReveal" type="checkbox" :aria-controls="ids.editVal" />
            </UiField>
            <div class="st-acts">
              <UiButton type="submit" variant="primary" size="sm" :aria-disabled="editSaving ? 'true' : undefined" :aria-busy="editSaving || undefined">
                {{ editSaving ? 'Saving…' : 'Save' }}
              </UiButton>
              <UiButton variant="ghost" size="sm" @click="cancelEdit(s)">Cancel</UiButton>
            </div>
          </form>

          <div v-if="confirmDelete === s.name" class="st-confirm sks-confirm" role="group" :aria-label="`Delete ${s.name}?`">
            <span v-if="inUse" role="alert">{{ inUse.message }} The value can’t be read back.</span>
            <span v-else-if="s.used_by.length">
              Delete <b class="st-mono">{{ s.name }}</b>? {{ usedWords(s.used_by) }} {{ verb(s.used_by, 'uses', 'use') }} it: the next deploy, Start, Update or roll back
              of {{ verb(s.used_by, 'it', 'each') }} fails until it’s set again. Running containers keep going. The value can’t be read back.
            </span>
            <span v-else>Delete <b class="st-mono">{{ s.name }}</b>? No stack uses it. The value can’t be read back.</span>
            <UiButton
              variant="danger-solid"
              size="sm"
              :aria-disabled="deleting === s.name ? 'true' : undefined"
              :aria-busy="deleting === s.name || undefined"
              @click="remove(s, !!inUse)"
            >
              {{ inUse ? 'Delete anyway' : 'Delete' }}
            </UiButton>
            <UiButton :id="ids.delCancel(s.name)" size="sm" @click="cancelDelete(s)">Cancel</UiButton>
            <span v-if="deleteError" class="err" role="alert">{{ deleteError }}</span>
          </div>
        </li>
      </ul>

      <form v-if="bulkOpen" class="st-form sks-bulk-form" novalidate aria-labelledby="sks-bulk-h" @submit.prevent="saveBulk">
        <h4 id="sks-bulk-h" class="sk-sub">Edit in bulk</h4>
        <p class="st-lede">Type a value beside each secret to set or replace it. A blank field keeps what’s stored. Nothing is saved until you press Save.</p>
        <ul v-if="bulkRows.length" class="sks-bulk-list" aria-label="Values to save">
          <li v-for="(r, i) in bulkRows" :key="r.name">
            <UiField
              :id="ids.bulkVal(i)"
              :help="r.fresh ? 'New secret' : secrets.find((s) => s.name === r.name)?.set ? undefined : 'Not set yet'"
            >
              <template #label><span class="st-mono">{{ r.name }}</span></template>
              <template #default="{ control }">
                <input
                  v-bind="control"
                  v-model="r.value"
                  :type="bulkReveal ? 'text' : 'password'"
                  :placeholder="secrets.find((s) => s.name === r.name)?.set ? 'Keep the stored value' : ''"
                  autocomplete="new-password"
                  autocapitalize="off"
                  spellcheck="false"
                />
              </template>
            </UiField>
            <UiButton v-if="r.fresh" variant="ghost" size="sm" :aria-label="`Remove ${r.name}`" @click="dropRow(i)">Remove</UiButton>
          </li>
        </ul>
        <UiField check label="Show what I type" v-slot="{ control }">
          <input v-bind="control" v-model="bulkReveal" type="checkbox" :aria-controls="bulkRows.map((_, i) => ids.bulkVal(i)).join(' ') || undefined" />
        </UiField>

        <UiField
          :id="ids.paste"
          label="Paste from a .env file"
          help="Pasted lines go straight into the fields above and don’t show here. Typed lines show as you type; Fill in moves them up."
          :error="pasteError"
          v-slot="{ control }"
        >
          <textarea
            v-bind="control"
            v-model="pasteText"
            :aria-describedby="`${control['aria-describedby'] ?? ''} ${ids.pasteRules}`.trim()"
            class="sks-paste st-mono"
            rows="3"
            wrap="off"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            @paste="onPaste"
          ></textarea>
        </UiField>
        <p :id="ids.pasteRules" class="st-meta sks-rules">{{ SECRET_BULK_HELP }}</p>
        <div class="st-acts">
          <UiButton size="sm" @click="fillTyped">Fill in</UiButton>
          <span class="st-meta" role="status">{{ pasteNote }}</span>
        </div>

        <p v-if="bulkError" class="err" role="alert">{{ bulkError }}</p>
        <div class="st-acts">
          <UiButton type="submit" variant="primary" :aria-disabled="bulkSaving ? 'true' : undefined" :aria-busy="bulkSaving || undefined">
            {{ bulkSaving ? 'Saving…' : bulkCount ? `Save ${bulkCount} secret${bulkCount === 1 ? '' : 's'}` : 'Save secrets' }}
          </UiButton>
          <UiButton variant="ghost" @click="closeBulk">Cancel</UiButton>
        </div>
      </form>

      <form class="st-form sks-form" novalidate aria-labelledby="sks-add-h" @submit.prevent="saveAdd">
        <h4 id="sks-add-h" class="sk-sub">Add a secret</h4>
        <div class="sks-fields">
          <UiField :id="ids.addName" label="Name" :help="addHint" :invalid="addKind.kind === 'invalid'" :error="addNameError" v-slot="{ control }">
            <input
              v-bind="control"
              v-model="addName"
              type="text"
              :list="`${uid}-names`"
              autocomplete="off"
              autocapitalize="off"
              spellcheck="false"
              maxlength="64"
              placeholder="db_password"
            />
          </UiField>
          <UiField :id="ids.addVal" label="Value" help="Write-only: once saved, it can’t be read back." :error="addError" alert v-slot="{ control }">
            <input v-bind="control" v-model="addValue" :type="addReveal ? 'text' : 'password'" autocomplete="new-password" autocapitalize="off" spellcheck="false" />
          </UiField>
        </div>
        <datalist :id="`${uid}-names`">
          <option v-for="s in secrets" :key="s.name" :value="s.name"></option>
        </datalist>
        <span class="sr" role="status">{{ addKindWords }}</span>
        <UiField check label="Show what I type" v-slot="{ control }">
          <input v-bind="control" v-model="addReveal" type="checkbox" :aria-controls="ids.addVal" />
        </UiField>
        <div class="st-acts">
          <UiButton type="submit" :aria-disabled="addSaving ? 'true' : undefined" :aria-busy="addSaving || undefined">
            {{ addSaving ? 'Saving…' : addKind.kind === 'stored' ? 'Replace secret' : 'Save secret' }}
          </UiButton>
        </div>
      </form>
    </template>
  </section>
</template>

<style>
.sks-use a {
  color: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
}
.sks-edit,
.sks-confirm {
  margin: 0 var(--space-2) var(--space-3);
}
.sks-edit {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  max-width: 620px;
  padding: 10px 12px;
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-md);
}
.sks-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}
.sks-form,
.sks-bulk-form {
  margin-top: var(--space-3);
}
.sks-bulk-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.sks-bulk-list > li {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
}
.sks-bulk-list > li > .field {
  flex: 1;
  min-width: 0;
}
@media (min-width: 560px) {
  .sks-bulk-list > li > .field {
    display: grid;
    grid-template-columns: minmax(8rem, 14rem) minmax(0, 1fr);
    column-gap: var(--space-3);
    align-items: center;
  }
  .sks-bulk-list > li > .field > .help {
    grid-column: 2;
  }
}
.sks-paste {
  width: 100%;
  resize: vertical;
  tab-size: 2;
}
.sks-rules {
  max-width: 62ch;
  line-height: 1.45;
}
</style>
