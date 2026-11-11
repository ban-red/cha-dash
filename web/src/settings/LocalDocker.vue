<script setup lang="ts">
/**
 * Docker → Nodes → Found on this host: Docker engines the hub can reach on
 * its own machine, looked for as soon as the pane opens, with one click to
 * add each that Cha Dash doesn't read yet.
 *
 *   POST /api/discover {sidecar: true, docker: LOCAL_DOCKER} → {found, checked}
 *
 * Only this host is asked: the compose sidecar (chadash-node or the socket
 * proxy beside the hub), the Docker socket if it's mounted, and the host's
 * Docker API on 2375 through host.docker.internal or the default bridge's
 * gateway. Never a range or another machine; Bring in → Discover does that
 * when the owner names one. Docker needs no credential, so a ready engine is
 * added in one click; anything else opens the add form, filled in.
 */
import { computed, onMounted, reactive, ref } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import { api } from '../lib/api';
import { navigate } from '../lib/router';
import type { InstanceDetail } from '../model/integrations';
import { candidateKey, targetOf, type Candidate, type DiscoverResult } from '../onboarding/discover';
import { setDraft } from '../onboarding/draft';
import { createInstance, errorWords, integrations, loadInstances } from '../stores/integrations';
import { useUi } from '../stores/ui';
import UiButton from '../ui/Button.vue';
import { LOCAL_DOCKER } from './nodes';

const ui = useUi();
const state = ref<'checking' | 'done' | 'error'>('checking');
const error = ref('');
const found = ref<Candidate[]>([]);
const adding = ref('');
const added = reactive(new Map<string, string>());

const same = (a: string, b: string) => a.trim().replace(/\/+$/, '').toLowerCase() === b.trim().replace(/\/+$/, '').toLowerCase();
function isAdded(c: Candidate): boolean {
  if (c.added || added.has(candidateKey(c))) return true;
  return (integrations.instances as InstanceDetail[]).some((x) => x.integration === c.integration && x.config && same(targetOf({ config: x.config }), targetOf(c)));
}
/** One engine can answer at two addresses (the socket and 2375): show it once, by its target. */
const engines = computed(() => {
  const seen = new Set<string>();
  return found.value.filter((c) => c.integration === 'docker' && !seen.has(targetOf(c)) && seen.add(targetOf(c)));
});
const fresh = computed(() => engines.value.filter((c) => !isAdded(c)));
const known = computed(() => engines.value.length - fresh.value.length);

async function look(): Promise<void> {
  state.value = 'checking';
  error.value = '';
  try {
    const res = await api<DiscoverResult>('/api/discover', { method: 'POST', body: { sidecar: true, docker: [...LOCAL_DOCKER] } });
    found.value = res?.found ?? [];
    state.value = 'done';
  } catch (err) {
    state.value = 'error';
    error.value = errorWords(err, 'The hub couldn’t look for Docker on this host.');
  }
}

async function add(c: Candidate): Promise<void> {
  if (!c.ready) {
    setDraft(c.integration, { name: c.name, config: c.config });
    navigate(`/settings/integrations/new/${encodeURIComponent(c.integration)}`);
    return;
  }
  const key = candidateKey(c);
  if (adding.value) return;
  adding.value = key;
  try {
    added.set(key, await createInstance({ integration: c.integration, name: c.name, config: c.config, secrets: {} }));
    ui.toast(`Added ${c.name}. Cha Dash is reading it now.`);
    void loadInstances(true);
  } catch (err) {
    ui.toast(errorWords(err, `Couldn’t add ${c.name}.`), 'error');
  } finally {
    adding.value = '';
  }
}

onMounted(() => {
  void loadInstances();
  void look();
});
</script>

<template>
  <section class="st-section ld" aria-labelledby="ld-h" :aria-busy="state === 'checking' || undefined">
    <header class="ld-head">
      <h3 id="ld-h">Found on this host</h3>
      <UiButton v-if="state !== 'checking'" variant="ghost" size="sm" class="ld-again" @click="look">Look again</UiButton>
    </header>
    <p v-if="state === 'checking'" class="st-meta">Looking for Docker on the hub’s own machine…</p>
    <div v-else-if="state === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ error }}</span>
    </div>
    <template v-else>
      <ul v-if="fresh.length" class="st-list" aria-label="Docker engines not added yet">
        <li v-for="c in fresh" :key="candidateKey(c)" class="st-row">
          <Glyph kind="attn" />
          <span>
            <span class="t">{{ c.name }}</span>
            <span class="m st-mono">{{ targetOf(c) }}<template v-if="c.version"> · Docker {{ c.version }}</template></span>
            <span v-for="w in c.warnings.filter((x) => x.severity !== 'info')" :key="w.message" class="m">{{ w.message }}</span>
          </span>
          <span class="end">
            <UiButton
              size="sm"
              :aria-label="`Add ${c.name}`"
              :aria-disabled="adding ? 'true' : undefined"
              :aria-busy="adding === candidateKey(c) || undefined"
              @click="add(c)"
            >
              {{ adding === candidateKey(c) ? 'Adding…' : 'Add' }}
            </UiButton>
          </span>
        </li>
      </ul>
      <p v-else class="st-meta" role="status">
        {{ known ? 'Every Docker engine on this host is already added.' : 'No Docker engine answered on this host. Mount the socket or run chadash-node beside the hub, or add one on another host below.' }}
      </p>
    </template>
  </section>
</template>

<style>
.ld-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.ld-again {
  margin-left: auto;
}
</style>
