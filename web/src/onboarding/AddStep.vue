<script setup lang="ts">
/**
 * The wizard's "one by one" path: everything this hub can read, in the same
 * groups and with the same marks as Settings → Integrations → Add, each with
 * the honest label from its recipe (read-only, limited, full access only).
 * Picking one opens its add form in Settings with the recipe beside it;
 * saving it comes back here.
 */
import { computed } from 'vue';
import Glyph from '../ui/marks/Glyph.vue';
import ServiceBadge from '../settings/ServiceBadge.vue';
import { navigate } from '../lib/router';
import { accessOf } from '../settings/recipe';
import { groupCatalog } from '../model/integrations';
import { integrations } from '../stores/integrations';
import '../styles/panes.css';

const groups = computed(() => groupCatalog(integrations.catalog));

const connected = (id: string) => integrations.instances.filter((x) => x.integration === id).length;
const addPath = (id: string) => `/settings/integrations/new/${encodeURIComponent(id)}`;
</script>

<template>
  <div class="ob-add">
    <div v-if="integrations.catalogStatus === 'loading' || integrations.catalogStatus === 'idle'" class="ob-skel" aria-busy="true">
      <span class="skel"></span><span class="skel"></span><span class="skel"></span>
    </div>
    <div v-else-if="integrations.catalogStatus === 'error'" class="form-error" role="alert"><Glyph kind="down" /><span>{{ integrations.error }}</span></div>
    <template v-else>
      <section v-for="g in groups" :key="g.id" class="ob-block" :aria-label="g.label">
        <h3 class="caps">{{ g.label }}</h3>
        <ul class="ob-grid">
          <li v-for="c in g.items" :key="c.id">
            <a class="ob-item" :href="addPath(c.id)" @click.prevent="navigate(addPath(c.id))">
              <ServiceBadge :integration="c.id" :name="c.name" />
              <span class="ob-item-main">
                <b>{{ c.name }}</b>
                <span class="ob-m">
                  <template v-if="accessOf(c.recipe)">{{ accessOf(c.recipe)!.label }}</template>
                  <template v-if="connected(c.id)"> · {{ connected(c.id) }} connected</template>
                </span>
              </span>
              <span aria-hidden="true" class="ob-chev">›</span>
            </a>
          </li>
        </ul>
      </section>
    </template>
  </div>
</template>
