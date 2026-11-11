<script setup lang="ts">
/**
 * Stack secrets: the values compose files reference as `${secret:<name>}`,
 * resolved in memory at deploy time. Write-only: the hub only ever names them
 * and says whether each is set. A typed value lives in one password field,
 * goes out once on Save, and is cleared straight after, whatever the answer.
 *
 * Show (aria-pressed) turns what's being typed into plain text, in the field
 * and in the bulk editor; stored values still never come back. Edit in bulk
 * opens a text editor of `name=value` lines (stored names listed, values
 * blank, blank meaning keep), saved in one all-or-nothing request and
 * emptied straight after.
 */
import { computed, nextTick, onMounted, ref, useId } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { ago } from '../lib/format';
import { hubWords } from '../lib/actions';
import { StepUpCancelled } from '../stores/actions';
import { focusFirst } from '../lib/focus';
import { useUi } from '../stores/ui';
import { SECRET_NAME_RE, deleteSecret, listSecrets, parseSecretBulk, putSecret, putSecrets, secretBulkTemplate, type StackSecret } from './stacks';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';

const ui = useUi();
const uid = useId();
const secrets = ref<StackSecret[]>([]);
const status = ref<'loading' | 'ready' | 'error'>('loading');
const loadError = ref('');
const now = ref(Date.now());

const name = ref('');
const value = ref('');
const nameError = ref('');
const formError = ref('');
const saving = ref(false);
const deleting = ref('');
const confirmDelete = ref('');
const rowError = ref<Record<string, string>>({});
/** Show typed values as plain text, here and in the bulk editor. */
const reveal = ref(false);

const bulkOpen = ref(false);
const bulkText = ref('');
const bulkError = ref('');
const bulkSaving = ref(false);
const bulk = computed(() => parseSecretBulk(bulkText.value));
const bulkCount = computed(() => Object.keys(bulk.value.set).length);

async function openBulk(): Promise<void> {
  bulkText.value = secretBulkTemplate(secrets.value.map((s) => s.name));
  bulkError.value = '';
  bulkOpen.value = true;
  await nextTick();
  document.getElementById(`${uid}-bulk`)?.focus();
}

function closeBulk(): void {
  bulkOpen.value = false;
  bulkText.value = '';
  bulkError.value = '';
  void focusFirst(`${uid}-bulk-open`, 'sks-h');
}

async function saveBulk(): Promise<void> {
  if (bulkSaving.value) return;
  const { set, errors } = bulk.value;
  if (errors.length) {
    bulkError.value = errors.map((e) => `Line ${e.line}: ${e.message}`).join(' ');
    return;
  }
  const names = Object.keys(set);
  if (!names.length) {
    bulkError.value = 'Type a value after at least one name.';
    return;
  }
  bulkError.value = '';
  bulkSaving.value = true;
  try {
    await ui.withStepUp(`Set ${names.length} stack secret${names.length === 1 ? '' : 's'}`, () => putSecrets(set));
    ui.toast(`Saved ${names.length === 1 ? names[0] : `${names.length} secrets`}. Stacks that reference them can use them on their next deploy.`);
    bulkOpen.value = false;
    bulkText.value = '';
    await load();
    void focusFirst(`${uid}-bulk-open`, 'sks-h');
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) bulkError.value = hubWords(err, 'Nothing was saved.');
  } finally {
    clear(set);
    bulkSaving.value = false;
  }
}

function clear(o: Record<string, string>): void {
  for (const k of Object.keys(o)) delete o[k];
}

async function load(): Promise<void> {
  try {
    secrets.value = (await listSecrets()).sort((a, b) => a.name.localeCompare(b.name));
    status.value = 'ready';
    now.value = Date.now();
  } catch (err) {
    status.value = 'error';
    loadError.value = hubWords(err, 'Stack secrets couldn’t be loaded.');
  }
}

async function replace(s: StackSecret): Promise<void> {
  name.value = s.name;
  value.value = '';
  nameError.value = '';
  formError.value = '';
  await nextTick();
  document.getElementById(`${uid}-val`)?.focus();
}

async function save(): Promise<void> {
  // aria-disabled, not disabled, while saving: the button keeps focus, so the
  // step-up dialog hands it back there when it closes.
  if (saving.value) return;
  const n = name.value.trim();
  nameError.value = SECRET_NAME_RE.test(n) ? '' : 'Letters, digits and . _ -, starting with a letter or digit; at most 64.';
  formError.value = value.value ? '' : 'Type the value to store.';
  if (nameError.value || formError.value) return;
  saving.value = true;
  const typed = value.value;
  // The field empties now: the value exists only in this request.
  value.value = '';
  try {
    await ui.withStepUp(`Set the stack secret ${n}`, () => putSecret(n, typed));
    ui.toast(`Saved ${n}. Stacks that reference it can use it on their next deploy.`);
    name.value = '';
    await load();
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) formError.value = hubWords(err, `${n} wasn’t saved.`);
  } finally {
    saving.value = false;
  }
}

/** Open the confirm group and put focus on its Cancel, the safe choice. */
function askDelete(s: StackSecret): void {
  confirmDelete.value = s.name;
  void focusFirst(`${uid}-dc-${s.name}`);
}

function cancelDelete(s: StackSecret): void {
  confirmDelete.value = '';
  void focusFirst(`${uid}-del-${s.name}`, 'sks-h');
}

async function remove(s: StackSecret): Promise<void> {
  if (deleting.value) return;
  deleting.value = s.name;
  rowError.value = { ...rowError.value, [s.name]: '' };
  try {
    await ui.withStepUp(`Delete the stack secret ${s.name}`, () => deleteSecret(s.name));
    confirmDelete.value = '';
    ui.toast(`Deleted ${s.name}.`);
    await load();
    // The row is gone: back to the list's heading.
    void focusFirst('sks-h');
  } catch (err) {
    if (!(err instanceof StepUpCancelled)) rowError.value = { ...rowError.value, [s.name]: hubWords(err, `${s.name} wasn’t deleted.`) };
  } finally {
    deleting.value = '';
  }
}

onMounted(load);
</script>

<template>
  <section id="stack-secrets" class="st-section" aria-labelledby="sks-h">
    <header class="sks-head">
      <h3 id="sks-h" tabindex="-1">Stack secrets</h3>
      <span class="end">
        <UiButton variant="ghost" size="sm" :aria-pressed="reveal" @click="reveal = !reveal">{{ reveal ? 'Hide values' : 'Show values' }}</UiButton>
        <UiButton v-if="!bulkOpen && status === 'ready'" :id="`${uid}-bulk-open`" size="sm" @click="openBulk">Edit in bulk</UiButton>
      </span>
    </header>
    <p class="st-lede">
      Reference one in a compose file as <code>${secret:name}</code>. Cha Dash fills it in at deploy time and never writes it to disk or git. Values can be
      replaced, never read back.
    </p>

    <div v-if="status === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="status === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ loadError }}</span>
      <UiButton size="sm" @click="load">Try again</UiButton>
    </div>
    <p v-else-if="!secrets.length" class="st-meta">No stack secrets yet.</p>
    <ul v-else class="st-list sks-list" aria-label="Stack secrets">
      <li v-for="s in secrets" :key="s.name">
        <div class="st-row sks-row">
          <Glyph :kind="s.set ? 'check' : 'attn'" />
          <span>
            <span class="t st-mono">{{ s.name }}</span>
            <span class="m">{{ s.set ? 'set' : 'not set' }}<template v-if="s.updated_at"> · changed {{ ago(s.updated_at, now) }}</template></span>
            <span v-if="rowError[s.name]" class="err" role="alert">{{ rowError[s.name] }}</span>
          </span>
          <span class="end">
            <UiButton variant="ghost" size="sm" :aria-label="`${s.set ? 'Replace' : 'Set'} ${s.name}`" @click="replace(s)">{{ s.set ? 'Replace' : 'Set' }}</UiButton>
            <UiButton v-if="confirmDelete !== s.name" variant="ghost" size="sm" :id="`${uid}-del-${s.name}`" :aria-label="`Delete ${s.name}`" @click="askDelete(s)">Delete</UiButton>
          </span>
        </div>
        <div v-if="confirmDelete === s.name" class="st-confirm sks-confirm" role="group" :aria-label="`Delete ${s.name}?`">
          <span>Delete <b class="st-mono">{{ s.name }}</b>? Stacks that reference it won’t deploy until it’s set again.</span>
          <UiButton variant="danger-solid" size="sm" :aria-disabled="deleting === s.name ? 'true' : undefined" :aria-busy="deleting === s.name || undefined" @click="remove(s)">Delete</UiButton>
          <UiButton size="sm" :id="`${uid}-dc-${s.name}`" @click="cancelDelete(s)">Cancel</UiButton>
        </div>
      </li>
    </ul>

    <form v-if="bulkOpen" class="st-form sks-form" novalidate aria-labelledby="sks-bulk-h" @submit.prevent="saveBulk">
      <h4 id="sks-bulk-h" class="sk-sub">Edit in bulk</h4>
      <UiField
        :id="`${uid}-bulk`"
        label="Secrets"
        help="One name=value per line, like a .env file. Blank values keep what’s stored; # starts a comment. Nothing is saved unless every line reads."
        :error="bulkError"
        v-slot="{ control }"
      >
        <textarea
          v-bind="control"
          v-model="bulkText"
          :class="['sks-bulk', 'st-mono', { masked: !reveal }]"
          rows="10"
          wrap="off"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        ></textarea>
      </UiField>
      <div class="st-acts">
        <UiButton type="submit" :aria-disabled="bulkSaving ? 'true' : undefined" :aria-busy="bulkSaving || undefined">
          {{ bulkSaving ? 'Saving…' : bulkCount ? `Save ${bulkCount} secret${bulkCount === 1 ? '' : 's'}` : 'Save secrets' }}
        </UiButton>
        <UiButton variant="ghost" @click="closeBulk">Cancel</UiButton>
      </div>
    </form>

    <form class="st-form sks-form" novalidate aria-labelledby="sks-add-h" @submit.prevent="save">
      <h4 id="sks-add-h" class="sk-sub">Set a secret</h4>
      <div class="sks-fields">
        <UiField label="Name" :error="nameError" v-slot="{ control }">
          <input
            v-bind="control"
            v-model="name"
            type="text"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            maxlength="64"
            placeholder="db_password"
          />
        </UiField>
        <UiField :id="`${uid}-val`" label="Value" help="Write-only. Saving replaces any value already stored." v-slot="{ control }">
          <input v-bind="control" v-model="value" :type="reveal ? 'text' : 'password'" autocomplete="new-password" autocapitalize="off" spellcheck="false" />
        </UiField>
      </div>
      <p v-if="formError" class="err" role="alert">{{ formError }}</p>
      <div class="st-acts">
        <UiButton type="submit" :aria-disabled="saving ? 'true' : undefined" :aria-busy="saving || undefined">{{ saving ? 'Saving…' : 'Save secret' }}</UiButton>
      </div>
    </form>
  </section>
</template>

<style>
.sks-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.sks-head .end {
  margin-left: auto;
  display: flex;
  gap: var(--space-2);
}
.sks-bulk {
  width: 100%;
  min-height: 10lh;
  resize: vertical;
  tab-size: 2;
}
/* Hidden values: the characters drawn as dots, as a password field draws them. */
.sks-bulk.masked {
  -webkit-text-security: disc;
}
.sks-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: var(--space-3);
}
.sks-confirm {
  margin: 0 var(--space-2) var(--space-3);
}
.sks-form {
  margin-top: var(--space-3);
}
</style>
