<script setup lang="ts">
/**
 * A deploy webhook's URL and secret, shown once: when the hook is made or
 * rotated, until "I've saved it". It also says which stacks the hook
 * reaches, or warns that it reaches none yet (the remote or branch may not
 * match the one in Follow git). Used by Deploy webhooks and by a stack's
 * Follow git section.
 */
import { computed, ref, watch } from 'vue';
import { useUi } from '../stores/ui';
import { copyText } from './recipe';
import { SENDERS, andList, hookURL, stackOn, type HookCreated, type HookView } from './sync';
import UiButton from '../ui/Button.vue';

const props = defineProps<{
  hook: HookView;
  secret: string;
  rotated?: boolean;
  notSwitched?: HookCreated['not_switched'];
  /** The heading's id, for the caller to move focus to. */
  headingId: string;
}>();
const emit = defineEmits<{ done: [] }>();

const ui = useUi();
const copied = ref('');
// A new secret (a rotate, or another hook made while this one shows) hasn't been copied yet.
watch(
  () => [props.hook.id, props.secret],
  () => (copied.value = ''),
);

async function copy(what: 'secret' | 'url', text: string): Promise<void> {
  const ok = await copyText(text);
  copied.value = ok ? what : '';
  if (!ok) ui.toast('Couldn’t copy. Select it and copy it yourself.', 'error');
}

const sender = computed(() => SENDERS.find((s) => s.id === props.hook.sender));
const reaches = computed(() => andList(props.hook.syncs.map(stackOn)));
</script>

<template>
  <div class="st-note attn skh-fresh" role="region" :aria-labelledby="headingId">
    <div class="skh-fresh-body">
      <h4 :id="headingId" tabindex="-1">{{ rotated ? 'Copy the new secret now' : 'Copy the webhook’s secret now' }}</h4>
      <p>
        This is the only time Cha Dash shows it.<template v-if="rotated"> The old secret has stopped working: update it where the webhook is set up.</template>
      </p>
      <div class="skh-copy">
        <label :for="`${headingId}-u`" class="skh-lab">URL</label>
        <input :id="`${headingId}-u`" class="st-mono" type="text" readonly :value="hookURL(hook.path)" spellcheck="false" autocomplete="off" @focus="($event.target as HTMLInputElement).select()" />
        <UiButton size="sm" @click="copy('url', hookURL(hook.path))">{{ copied === 'url' ? 'Copied' : 'Copy URL' }}</UiButton>
        <label :for="`${headingId}-s`" class="skh-lab">Secret</label>
        <input :id="`${headingId}-s`" class="st-mono" type="text" readonly :value="secret" spellcheck="false" autocomplete="off" @focus="($event.target as HTMLInputElement).select()" />
        <UiButton size="sm" @click="copy('secret', secret)">{{ copied === 'secret' ? 'Copied' : 'Copy secret' }}</UiButton>
      </div>
      <p v-if="sender" class="skh-where">{{ sender.where }}</p>
      <p v-if="hook.syncs.length" class="skh-reaches">A push to {{ hook.branch }} makes {{ reaches }} check at once.</p>
      <p v-else class="skh-reaches skh-none">
        No stack follows {{ hook.branch }} in <span class="st-mono skh-wrap">{{ hook.url }}</span> yet, so a push changes nothing. Check that the remote and branch
        match the ones in Follow git.
      </p>
      <p v-if="notSwitched?.length" class="skh-not-switched">
        Not switched to deploy on push: {{ andList(notSwitched.map(stackOn)) }}. They belong to other admins, who can switch their own in Follow git.
      </p>
      <p class="sr" aria-live="polite">{{ copied ? 'Copied to the clipboard.' : '' }}</p>
      <div class="st-acts"><UiButton variant="primary" size="sm" @click="emit('done')">I’ve saved it</UiButton></div>
    </div>
  </div>
</template>

<style>
.skh-fresh-body {
  display: grid;
  gap: var(--space-2);
  min-width: 0;
}
.skh-copy {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  align-items: center;
  gap: var(--space-2);
}
.skh-copy input {
  min-width: 0;
}
.skh-lab {
  font-size: var(--type-small);
  color: var(--text-2);
}
.skh-where,
.skh-reaches {
  font-size: var(--type-small);
}
.skh-wrap {
  overflow-wrap: anywhere;
}
@media (max-width: 480px) {
  .skh-copy {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
