<script setup lang="ts">
/**
 * Settings → Integrations: the instances Cha Dash reads, with their status and
 * warnings, and the catalog to add one from. The route picks the view:
 *
 *   /settings/integrations             the list
 *   /settings/integrations/new         the catalog
 *   /settings/integrations/new/{type}  the add form
 *   /settings/integrations/{id}        the edit form (?field=… focuses a field)
 *
 * Below the list, folded under "More": Dozzle's address and (the owner's)
 * integrations installed from spec files. "Guided setup" opens the first-run
 * wizard again.
 */
import { computed, defineAsyncComponent, onMounted, ref } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import IntegrationEditor from './IntegrationEditor.vue';
import ServiceBadge from './ServiceBadge.vue';
import { ago } from '../lib/format';
import { navigate, route, settingsPath, view } from '../lib/router';
import { rank } from '../lib/fuzzy';
import { groupCatalog, STATUS_WORDS, statusGlyph } from '../model/integrations';
import { catalogEntry, integrations, loadCatalog, loadInstances } from '../stores/integrations';
import { accessOf } from './recipe';
import { openWizard } from '../onboarding/state';
import UiButton from '../ui/Button.vue';
import UiField from '../ui/Field.vue';
import { useUi } from '../stores/ui';

// The owner's only, and rarely opened: its own chunk.
const InstalledSpecs = defineAsyncComponent(() => import('./InstalledSpecs.vue'));
// Dozzle's address, for links to a container's logs: rarely changed, its own chunk.
const DozzleSetting = defineAsyncComponent(() => import('./DozzleSetting.vue'));
const ui = useUi();
const owner = computed(() => ui.can.value.securitySettings);

/** Focus the filter when the catalog opens. */
const vFocus = { mounted: (el: HTMLElement) => el.focus({ preventScroll: true }) };

const v = computed(() => (view.value.name === 'settings' ? view.value : undefined));
const query = ref('');

const catalogShown = computed(() => rank(query.value, integrations.catalog.map((c) => ({ ...c, label: c.name, keywords: `${c.id} ${(c.aliases ?? []).join(' ')} ${(c.capabilities ?? []).join(' ')}` }))));
const now = computed(() => Date.now());
/** No filter typed: the catalog in groups. With one: a flat list, best match first. */
const groups = computed(() => (query.value.trim() ? [] : groupCatalog(catalogShown.value)));

/** Trouble first: what needs a hand sits at the top, the rest by name. */
const URGENCY: Record<string, number> = { repair: 0, error: 1, degraded: 2, ok: 4, disabled: 5 };
const listQuery = ref('');
const sorted = computed(() =>
  [...integrations.instances].sort((a, b) => (URGENCY[a.status] ?? 3) - (URGENCY[b.status] ?? 3) || a.name.localeCompare(b.name)),
);
const listShown = computed(() =>
  rank(listQuery.value, sorted.value.map((x) => ({ ...x, label: x.name, keywords: `${x.integration} ${catalogEntry(x.integration)?.name ?? ''}` }))),
);
const needHelp = computed(() => integrations.instances.filter((x) => x.status !== 'ok' && x.status !== 'disabled').length);
const FILTER_FROM = 7;

/** How many of each kind are connected, for the catalog's "Connected" mark. */
const connected = computed(() => {
  const n = new Map<string, number>();
  for (const x of integrations.instances) n.set(x.integration, (n.get(x.integration) ?? 0) + 1);
  return n;
});
const addPath = (id: string) => `/settings/integrations/new/${encodeURIComponent(id)}`;
/** Enter in the filter opens the only match, or the best one. */
function openFirst(): void {
  const first = catalogShown.value[0];
  if (first) navigate(addPath(first.id));
}
const warnCount = (n: number) => `${n} warning${n === 1 ? '' : 's'}`;

/** The first-run wizard, again: over the front page. */
function openGuide(): void {
  openWizard();
  navigate('/', { replace: true });
}

onMounted(() => {
  void loadCatalog();
  void loadInstances(true);
});
</script>

<template>
  <!-- Edit or add -->
  <IntegrationEditor
    v-if="v?.id || v?.add"
    :key="(v.id ?? '') + '|' + (v.add ?? '')"
    :instance-ref="v.id"
    :integration-id="v.add || undefined"
    :focus="route.query['field']"
    :reason="route.query['reason']"
    :section="route.query['section']"
  />

  <!-- The catalog -->
  <section v-else-if="v?.add === ''" class="st-section" aria-labelledby="catalog-h">
    <a class="st-crumb" :href="settingsPath('integrations')" @click.prevent="navigate(settingsPath('integrations'), { replace: true })">‹ Integrations</a>
    <header><h3 id="catalog-h">Add an integration</h3><span class="st-meta">{{ integrations.catalog.length }} available</span></header>
    <p class="st-lede">Pick the service to read. Each one shows how to make a read-only credential, and Cha Dash tests what that credential can actually do before you save.</p>
    <UiField id="catalog-q" label="Filter integrations" hide-label v-slot="{ control }">
      <input
        v-bind="control"
        v-model="query"
        v-focus
        type="search"
        placeholder="Filter: plex, proxmox, docker…"
        autocomplete="off"
        spellcheck="false"
        @keydown.enter.prevent="openFirst"
      />
    </UiField>
    <div v-if="integrations.catalogStatus === 'loading'" class="st-skel" aria-busy="true"><span class="skel"></span><span class="skel"></span><span class="skel"></span></div>
    <div v-else-if="integrations.catalogStatus === 'error'" class="st-note bad" role="alert">
      <Glyph kind="down" /><span>{{ integrations.error }}</span>
      <UiButton size="sm" @click="loadCatalog(true)">Try again</UiButton>
    </div>
    <template v-else>
      <section v-for="g in groups" :key="g.id" class="cat-group" :aria-labelledby="`cat-${g.id}`">
        <h4 :id="`cat-${g.id}`" class="cat-h">{{ g.label }}<small v-if="g.note">{{ g.note }}</small></h4>
        <ul class="catalog">
          <li v-for="c in g.items" :key="c.id">
            <a class="cat-card" :href="addPath(c.id)" @click.prevent="navigate(addPath(c.id))">
              <ServiceBadge :integration="c.id" :name="c.name" />
              <span class="t">{{ c.name }}<span v-if="c.installed" class="chip">installed</span></span>
              <span class="m">
                <span v-if="connected.get(c.id)" class="cat-on"><Glyph kind="ok" />{{ connected.get(c.id) }} connected</span>
                <template v-else>{{ accessOf(c.recipe)?.label ?? 'Add' }}</template>
              </span>
            </a>
          </li>
        </ul>
      </section>
      <ul v-if="query.trim()" class="catalog">
        <li v-for="c in catalogShown" :key="c.id">
          <a class="cat-card" :href="addPath(c.id)" @click.prevent="navigate(addPath(c.id))">
            <ServiceBadge :integration="c.id" :name="c.name" />
            <span class="t">{{ c.name }}<span v-if="c.installed" class="chip">installed</span></span>
            <span class="m">
              <span v-if="connected.get(c.id)" class="cat-on"><Glyph kind="ok" />{{ connected.get(c.id) }} connected</span>
              <template v-else>{{ accessOf(c.recipe)?.label ?? 'Add' }}</template>
            </span>
          </a>
        </li>
        <li v-if="!catalogShown.length" class="cat-none">Nothing matches “{{ query }}”. Not every service has an integration yet; <a href="/settings/import" @click.prevent="navigate('/settings/import')">import a Homepage config</a> or check the checks integration for a plain HTTP or TCP probe.</li>
      </ul>
    </template>
  </section>

  <!-- The list -->
  <template v-else>
    <section class="st-section" aria-labelledby="inst-h">
      <header>
        <h3 id="inst-h">Connected</h3>
        <span v-if="integrations.instances.length" class="st-meta">{{ integrations.instances.length }}<template v-if="needHelp"> · {{ needHelp }} need{{ needHelp === 1 ? 's' : '' }} attention</template></span>
        <UiButton variant="ghost" size="sm" @click="openGuide">Guided setup</UiButton>
        <UiButton v-if="integrations.instances.length" variant="primary" size="sm" :href="'/settings/integrations/new'" @click.prevent="navigate('/settings/integrations/new')">Add integration</UiButton>
      </header>
      <div v-if="integrations.instancesStatus === 'loading' && !integrations.instances.length" class="st-skel" aria-busy="true">
        <span class="skel"></span><span class="skel"></span><span class="skel"></span>
      </div>
      <div v-else-if="integrations.instancesStatus === 'error' && !integrations.instances.length" class="st-note bad" role="alert">
        <Glyph kind="down" /><span>{{ integrations.error }}</span>
        <UiButton size="sm" @click="loadInstances(true)">Try again</UiButton>
      </div>
      <div v-else-if="!integrations.instances.length" class="st-empty">
        <div class="t">Nothing connected yet</div>
        <div class="m">Add an integration to read a service: Proxmox, Docker, Plex and the rest. Coming from Homepage? Import its config and every service comes along, secrets into the vault.</div>
        <div class="st-acts">
          <UiButton variant="primary" href="/settings/integrations/new" @click.prevent="navigate('/settings/integrations/new')">Add integration</UiButton>
          <UiButton href="/settings/import" @click.prevent="navigate('/settings/import')">Import a config</UiButton>
        </div>
      </div>
      <template v-else>
      <UiField v-if="integrations.instances.length >= FILTER_FROM" id="inst-q" label="Filter connected integrations" hide-label v-slot="{ control }">
        <input v-bind="control" v-model="listQuery" type="search" placeholder="Filter by name or kind" autocomplete="off" spellcheck="false" />
      </UiField>
      <ul class="st-list">
        <li v-for="x in listShown" :key="x.id">
          <a class="st-row" :href="settingsPath('integrations', x.id)" @click.prevent="navigate(settingsPath('integrations', x.id))">
            <ServiceBadge :integration="x.integration" :name="catalogEntry(x.integration)?.name ?? x.name" :instance="x.id" />
            <span>
              <span class="t">{{ x.name }}</span>
              <span class="m">
                {{ catalogEntry(x.integration)?.name ?? x.integration }}{{ x.version ? ` · ${x.version}` : '' }}
                <template v-if="x.status !== 'ok' && x.last_error"> · {{ x.last_error }}</template>
                <template v-else-if="x.last_ok"> · read {{ ago(x.last_ok, now) }}</template>
              </span>
            </span>
            <span class="end">
              <span v-if="x.warnings?.length" class="st-status"><Glyph kind="attn" />{{ warnCount(x.warnings.length) }}</span>
              <span class="st-status"><Glyph :kind="statusGlyph(x.status)" :label="STATUS_WORDS[x.status] ?? x.status" /><span aria-hidden="true">{{ STATUS_WORDS[x.status] ?? x.status }}</span></span>
              <span aria-hidden="true">›</span>
            </span>
          </a>
        </li>
        <li v-if="!listShown.length" class="cat-none">Nothing connected matches “{{ listQuery }}”.</li>
      </ul>
      </template>
    </section>
    <!-- Rarely changed: folded, so the list stays the pane. -->
    <details class="st-more">
      <summary>More: <span>Dozzle log links{{ owner ? ', integrations from spec files' : '' }}</span></summary>
      <DozzleSetting />
      <InstalledSpecs v-if="owner" />
    </details>
  </template>
</template>

<style>
.catalog {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(176px, 1fr));
  gap: var(--space-2);
}
.cat-card {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  grid-template-rows: auto auto;
  column-gap: var(--space-3);
  align-items: center;
  padding: var(--space-3);
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-md);
  background: var(--surface);
  color: inherit;
  text-decoration: none;
  transition:
    background-color var(--motion-press-duration) var(--motion-press-easing),
    transform var(--motion-press-duration) var(--motion-press-easing);
}
.cat-card:hover {
  background: var(--surface-hover);
}
.cat-card:hover .m {
  color: var(--text-2); /* text-3 is too faint on a hover row (WCAG AA) */
}
.cat-card:active {
  transform: scale(0.98);
}
.cat-card .mono-badge {
  grid-row: 1 / span 2;
}
.cat-card .t {
  font: var(--weight-medium) var(--type-body) / 1.2 var(--font-ui);
}
.cat-card .m {
  font: var(--weight-regular) var(--type-caption) / 1.3 var(--font-num);
  color: var(--text-3);
}
.cat-group + .cat-group {
  margin-top: var(--space-5);
}
.cat-h {
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  margin: 0 0 var(--space-2);
  font: var(--weight-medium) var(--type-small) / 1.2 var(--font-ui);
  color: var(--text);
}
.cat-h small {
  font: var(--weight-regular) var(--type-caption) / 1.2 var(--font-num);
  color: var(--text-3);
}
.cat-on {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-2);
}
.cat-none a {
  color: inherit;
  text-decoration: underline;
}
.cat-none {
  grid-column: 1 / -1;
  padding: var(--space-4) 0;
  font-size: var(--type-small);
  color: var(--text-3);
}
</style>
