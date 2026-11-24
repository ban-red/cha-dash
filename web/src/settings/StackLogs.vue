<script setup lang="ts">
/**
 * A stack's logs on its page (plan 16 · 4): every service interleaved, each
 * line tagged with its service, from `GET /api/stacks/{node}/{stack}/logs`.
 * Nothing streams until "Follow the logs"; Stop, leaving the page or another
 * stack ends the stream. Operator and up (`can.readData`): StackEditor.vue
 * shows it only then, for a managed stack that exists.
 *
 * Follow and Stop following are one button whose words change, so focus
 * stays on it. `follow()` (exposed) starts the stream from elsewhere on the
 * page, such as a failed deploy's "Follow the logs", and moves focus here.
 */
import { computed, defineAsyncComponent, nextTick, ref, useId, useTemplateRef, watch } from 'vue';
import UiButton from '../ui/Button.vue';
import { stackLogsUrl } from '../lib/logstream';

const LogView = defineAsyncComponent(() => import('../components/LogView.vue'));

const { node, stack } = defineProps<{ node: string; stack: string }>();

const uid = useId();
const following = ref(false);
const url = computed(() => stackLogsUrl(node, stack));
watch(url, () => (following.value = false));

const root = useTemplateRef<HTMLElement>('root');

/** Start following, bring the section into view and put focus on its button. */
async function follow(): Promise<void> {
  following.value = true;
  await nextTick();
  root.value?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  document.getElementById(`${uid}-b`)?.focus();
}

defineExpose({ follow });
</script>

<template>
  <section ref="root" class="sk-block sk-logs" :aria-labelledby="`${uid}-h`">
    <h4 :id="`${uid}-h`" class="sk-sub">Logs</h4>
    <p class="st-meta">All its services together, newest at the bottom, each line with its service. Following stops after 30 minutes.</p>
    <div class="st-acts">
      <UiButton :id="`${uid}-b`" size="sm" :variant="following ? 'ghost' : 'default'" @click="following = !following">
        {{ following ? 'Stop following' : 'Follow the logs' }}
      </UiButton>
    </div>
    <LogView v-if="following" :key="url" :url="url" :name="stack" />
  </section>
</template>
