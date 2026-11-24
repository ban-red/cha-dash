<script setup lang="ts">
/**
 * Settings → Security (the owner's): the security level (SecurityLevel.vue:
 * how much security findings interrupt you), how destructive actions are
 * confirmed (StepUpSetting.vue), and whether AI agents may connect
 * (AgentsSetting.vue). Your own passkeys are in Account, signing in through
 * a provider or a proxy in Sign-in.
 *
 * Step-up's "Passkey only" warns when you have no passkey, so this reads
 * how many you have, quietly: on failure it just doesn't warn.
 */
import { onMounted, ref } from 'vue';
import AgentsSetting from './AgentsSetting.vue';
import SecurityLevel from './SecurityLevel.vue';
import StepUpSetting from './StepUpSetting.vue';

const hasPasskey = ref<boolean | undefined>(undefined);

onMounted(async () => {
  try {
    hasPasskey.value = (await (await import('../lib/passkeys')).listPasskeys()).length > 0;
  } catch {
    /* unknown: StepUpSetting doesn't warn */
  }
});
</script>

<template>
  <SecurityLevel />
  <StepUpSetting :has-passkey="hasPasskey" />
  <AgentsSetting />
</template>
