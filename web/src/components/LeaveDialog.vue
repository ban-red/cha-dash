<script setup lang="ts">
/**
 * "media has unsaved edits.": the question lib/leave.ts asks before a way
 * out of a page with unsaved edits. Save (when the page can save) leaves
 * once the save works; a save that fails stays, so the page shows why.
 * Leave without saving goes on and drops the edits. Stay has focus, and Esc
 * and the × mean Stay too.
 *
 * Its own chunk: the front page mounts it while `leavePrompt` is set. A
 * native modal dialog, so it sits above Settings and Settings ignores keys
 * while it's open.
 */
import { onMounted, ref, useId, useTemplateRef } from 'vue';
import { leavePrompt, type LeaveAnswer } from '../lib/leave';
import UiButton from '../ui/Button.vue';
import UiDialog from '../ui/Dialog.vue';

const descId = `${useId()}-d`;
const busy = ref(false);
const stay = useTemplateRef<InstanceType<typeof UiButton>>('stay');

async function answer(a: LeaveAnswer): Promise<void> {
  const p = leavePrompt.value;
  if (!p || busy.value) return;
  busy.value = a === 'save';
  try {
    await p.answer(a);
  } finally {
    busy.value = false;
  }
}

onMounted(() => stay.value?.focus());
</script>

<template>
  <UiDialog
    v-if="leavePrompt"
    class="leave-dlg"
    size="sm"
    :title="leavePrompt.text"
    close-label="Stay"
    :aria-describedby="descId"
    @close="answer('stay')"
    @keydown.esc.stop
  >
    <p :id="descId">{{ leavePrompt.canSave ? 'Save them before you go, or leave and lose them.' : 'If you leave now, they’re lost.' }}</p>
    <template #foot>
      <UiButton variant="danger" :disabled="busy || undefined" @click="answer('leave')">Leave without saving</UiButton>
      <UiButton ref="stay" autofocus :disabled="busy || undefined" @click="answer('stay')">Stay</UiButton>
      <UiButton v-if="leavePrompt.canSave" variant="primary" :disabled="busy || undefined" :aria-busy="busy || undefined" @click="answer('save')">
        {{ busy ? 'Saving…' : 'Save' }}
      </UiButton>
    </template>
  </UiDialog>
</template>
