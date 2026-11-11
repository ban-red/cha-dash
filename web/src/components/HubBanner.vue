<script setup lang="ts">
/**
 * Hub offline / stale: the page keeps its last-known values under a clear
 * banner. Appears after a short grace period, so a quick reconnect doesn't
 * flash it. Otherwise, in demo mode, a standing note that the page is the
 * Demo Home on its own clock, with a way to sign out of it and, for admins,
 * Reset: after a confirm, the hub starts the scripted day again and puts the
 * boards back to the starter Home (`POST /api/demo/reset`); the page then
 * reloads its board (`reset`).
 *
 * Above all of those, while test automation is on (`automation`), a
 * standing warning: a key on the hub signs in as the owner without a passkey.
 */
import { computed, ref, useId } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { api, ApiError } from '../lib/api';
import { hhmm, shortDate } from '../lib/format';
import { useLive } from '../stores/live';
import { useUi } from '../stores/ui';
import UiButton from '../ui/Button.vue';
import UiDialog from '../ui/Dialog.vue';

defineProps<{ automation?: boolean }>();
const emit = defineEmits<{ signOut: []; reset: [] }>();
const live = useLive();
const ui = useUi();
const uid = useId();

/** Reset is for whoever may edit boards (admins and the owner), as the route is. */
const canReset = computed(() => ui.can.value.editBoards);
const confirming = ref(false);
const resetting = ref(false);
async function reset(): Promise<void> {
  resetting.value = true;
  try {
    await api('/api/demo/reset', { method: 'POST' });
    confirming.value = false;
    emit('reset');
    ui.toast('The Demo Home is back at the start of its day.');
  } catch (err) {
    ui.toast(err instanceof ApiError && err.status === 0 ? 'Can’t reach the hub to reset the Demo Home.' : 'Couldn’t reset the Demo Home. Try again.', 'error');
  } finally {
    resetting.value = false;
  }
}
const GRACE_MS = 3000;

const wall = live.wall;
/** Opened on a stored snapshot and nothing live has arrived since. */
const restored = computed(() => live.restoredAt.value !== undefined && !live.conn.lastFrameAt);
const mode = computed<'offline' | 'stale' | 'incompatible' | ''>(() => {
  const c = live.conn;
  if (c.status === 'incompatible') return 'incompatible';
  // Last-known values from storage: say so straight away, no grace period.
  if (restored.value && c.status !== 'live') return 'offline';
  if (c.status === 'reconnecting' && c.offlineSince !== undefined) {
    return wall.value - c.offlineSince > GRACE_MS || c.attempt > 1 ? 'offline' : '';
  }
  if (c.status === 'live' && live.stale.value) return 'stale';
  return '';
});
const since = computed(() => hhmm(live.offlineAt.value));
const asOf = computed(() => {
  const t = live.offlineAt.value;
  if (t === undefined) return '';
  return live.now.value - t > 20 * 3_600_000 ? `${shortDate(t)}, ${hhmm(t)}` : hhmm(t);
});
const retryIn = computed(() => {
  const at = live.conn.nextRetryAt;
  if (!at) return '';
  const s = Math.max(0, Math.ceil((at - wall.value) / 1000));
  return s > 0 ? `Retrying in ${s} s` : 'Retrying now';
});
const reload = () => location.reload();
</script>

<template>
  <div v-if="automation" class="banner automation" role="alert" aria-label="Test automation">
    <Glyph kind="attn" label="warning" />
    <span><b>Test automation is on.</b> Anyone who can read this hub's automation key signs in as the owner and confirms actions without a passkey. For automated tests only: restart the hub without <code>CHADASH_TEST_AUTOMATION</code> before it holds anything real.</span>
  </div>
  <div v-if="mode === 'offline' && restored" class="banner" role="status">
    <Glyph kind="down" label="unreachable" />
    <span><b>Cha Dash hub unreachable.</b> You're looking at the last-known page, as of <span class="n nb">{{ asOf }}</span>. <span class="n nb">{{ retryIn }}</span></span>
    <UiButton size="sm" @click="live.retry()">Retry now</UiButton>
  </div>
  <div v-else-if="mode === 'offline'" class="banner" role="status">
    <Glyph kind="down" label="unreachable" />
    <span><b>Cha Dash hub unreachable since {{ since }}.</b> You're looking at the last-known page. <span class="n nb">{{ retryIn }}</span></span>
    <UiButton size="sm" @click="live.retry()">Retry now</UiButton>
  </div>
  <div v-else-if="mode === 'stale'" class="banner" role="status">
    <Glyph kind="repair" label="stale" />
    <span><b>No word from the hub since {{ since }}.</b> Values may be out of date while Cha Dash checks the connection.</span>
    <UiButton size="sm" @click="live.retry()">Reconnect</UiButton>
  </div>
  <div v-else-if="mode === 'incompatible'" class="banner" role="alert">
    <Glyph kind="attn" label="update" />
    <span><b>The hub was updated.</b> Reload to get the matching version of this page.</span>
    <UiButton size="sm" @click="reload">Reload</UiButton>
  </div>
  <div v-else-if="live.demo.value" class="banner demo" role="note" aria-label="Demo mode">
    <span class="demo-tag">Demo</span>
    <span><b>You're looking at the Demo Home</b>, a simulated lab replaying a scripted day. Its hosts, incidents and fixes are all made up.</span>
    <span class="banner-acts">
      <UiButton v-if="canReset" size="sm" @click="confirming = true">Reset</UiButton>
      <UiButton size="sm" @click="emit('signOut')">Sign out</UiButton>
    </span>
    <UiDialog v-if="confirming" size="sm" title="Reset the Demo Home?" :aria-describedby="`${uid}-d`" @close="confirming = false">
      <p :id="`${uid}-d`" class="reset-lead">The scripted day starts again: every incident opens again and every fix is undone. The boards go back to the starter Home, so your layout changes are lost. Nothing outside the Demo Home changes.</p>
      <template #foot>
        <UiButton :disabled="resetting" @click="confirming = false">Cancel</UiButton>
        <UiButton variant="primary" :disabled="resetting" @click="reset">Reset</UiButton>
      </template>
    </UiDialog>
  </div>
</template>
