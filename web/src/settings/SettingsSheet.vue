<script setup lang="ts">
/**
 * Settings: a sheet over the front page, not a separate admin app
 * (02 · Experience → Surfaces). The route picks the pane (/settings/<pane>);
 * the board, the socket and the Inbox stay live underneath, and Esc or the
 * scrim goes back.
 *
 * The nav is model/settingsNav.ts: six groups of one-line names, with "Find
 * a setting" above them to filter by what a pane holds ("passkey" finds
 * Account). The panes listed are the ones the viewer's role can use
 * (model/roles.ts); the hub enforces it either way.
 *
 * Its own chunk, loaded the first time Settings opens. Data sits on a solid
 * surface; glass stays on the page's chrome.
 *
 * It is aria-modal and keeps Tab inside, so the toasts move in while it's
 * open (`<Toasts inside />` at the end of the panel): an Undo is announced
 * and reachable by Tab, or by Alt+N (components/Toasts.vue).
 *
 * Every way out goes through the router (Esc, the scrim and the × go back;
 * the nav and the command bar navigate), so unsaved edits on a pane
 * (lib/leave.ts) ask before Settings closes or changes pane.
 */
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import IntegrationsPane from './IntegrationsPane.vue';
import AccountPane from './AccountPane.vue';
import GeneralPane from './GeneralPane.vue';
import { back, navigate, settingsPath, view, type SettingsPane } from '../lib/router';
import { layerAbove, trapTab } from '../lib/trap';
import { GROUPS, PANES as INFO, paneMatches } from '../model/settingsNav';
import { useUi } from '../stores/ui';
import UiCloseButton from '../ui/CloseButton.vue';
import Toasts from '../components/Toasts.vue';
import '../styles/panes.css';

// Rarely opened: each its own chunk, loaded with the pane.
const StacksPane = defineAsyncComponent(() => import('./StacksPane.vue'));
const NodesPane = defineAsyncComponent(() => import('./NodesPane.vue'));
const UpdatesPane = defineAsyncComponent(() => import('./UpdatesPane.vue'));
const BackupsPane = defineAsyncComponent(() => import('./BackupsPane.vue'));
const BackupPane = defineAsyncComponent(() => import('./BackupPane.vue'));
const HistoryPane = defineAsyncComponent(() => import('./HistoryPane.vue'));
const TimelinePane = defineAsyncComponent(() => import('./TimelinePane.vue'));
const BringInPane = defineAsyncComponent(() => import('../import/BringInPane.vue'));
const UsersPane = defineAsyncComponent(() => import('./UsersPane.vue'));
const AuditPane = defineAsyncComponent(() => import('./AuditPane.vue'));
const NotificationsPane = defineAsyncComponent(() => import('./NotificationsPane.vue'));
const TokensPane = defineAsyncComponent(() => import('./TokensPane.vue'));
const DisplaysPane = defineAsyncComponent(() => import('./DisplaysPane.vue'));
const SecurityPane = defineAsyncComponent(() => import('./SecurityPane.vue'));
const SignInPane = defineAsyncComponent(() => import('./SignInPane.vue'));

const ui = useUi();

const panel = ref<HTMLElement | null>(null);
let lastFocus: Element | null = null;

/** Below admin, Notifications is only this device. */
const infoOf = (id: SettingsPane) =>
  id === 'notifications' && !ui.can.value.users ? { ...INFO[id], note: 'Get notified on this device.' } : INFO[id];

const find = ref('');
const has = (id: SettingsPane) => ui.can.value.panes.includes(id);
/** The nav in groups; a group with no pane for this role, or none matching the filter, is left out. */
const NAV = computed(() =>
  GROUPS.map((g) => ({ label: g.label, panes: g.ids.filter(has).map(infoOf).filter((p) => paneMatches(find.value, p)) })).filter((g) => g.panes.length),
);
const found = computed(() => NAV.value.flatMap((g) => g.panes));

/**
 * The route's pane, or the first one this role has. Security used to hold
 * everyone's passkeys: below the owner, an old link to it opens Account.
 */
const pane = computed<SettingsPane>(() => {
  const want = view.value.name === 'settings' ? view.value.pane : 'integrations';
  if (has(want)) return want;
  if (want === 'security' || want === 'signin') return 'account';
  return ui.can.value.panes[0] ?? 'account';
});
const info = computed(() => infoOf(pane.value));

/** Keep the current pane's name in view: on a phone the nav is one row that scrolls sideways. */
watch(
  pane,
  async () => {
    await nextTick();
    panel.value?.querySelector<HTMLElement>('.st-nav a[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  },
  { flush: 'post' },
);

function go(id: SettingsPane): void {
  navigate(settingsPath(id), { replace: true });
}

/** Enter in "Find a setting" opens the first match and clears the filter. */
function openFound(): void {
  const first = found.value[0];
  if (!first) return;
  go(first.id);
  find.value = '';
}

function close(): void {
  back('/');
}

function onKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Tab')) return;
  // A layer above Settings (the command bar, the Inbox, a confirm, the
  // step-up or any other modal <dialog>) handles its own keys.
  if (layerAbove(ui.state) || document.querySelector('.layer-palette, .layer:not(.inert) .inbox')) return;
  if (e.key === 'Tab') {
    // aria-modal: Tab stays in the sheet (its toasts included), not on the task strip behind it.
    trapTab(e, panel.value);
    return;
  }
  e.preventDefault();
  close();
}

onMounted(async () => {
  lastFocus = document.activeElement;
  document.addEventListener('keydown', onKey);
  await nextTick();
  // A pane may focus a field itself (a repair's Reconnect); otherwise the sheet takes focus.
  if (!panel.value?.contains(document.activeElement)) panel.value?.focus({ preventScroll: true });
  panel.value?.querySelector<HTMLElement>('.st-nav a[aria-current="page"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
});
onBeforeUnmount(() => {
  document.removeEventListener('keydown', onKey);
  if (lastFocus instanceof HTMLElement && lastFocus.isConnected) lastFocus.focus({ preventScroll: true });
});
</script>

<template>
  <Teleport to="body">
    <div class="layer layer-settings">
      <div class="scrim st-scrim" @click="close"></div>
      <section ref="panel" class="settings" role="dialog" aria-modal="true" aria-labelledby="settings-h" tabindex="-1">
        <header class="st-head">
          <div class="st-title">
            <span class="caps">Settings</span>
            <h2 id="settings-h">{{ info.label }}</h2>
            <p class="st-sub">{{ info.note }}</p>
          </div>
          <UiCloseButton label="Close settings" @click="close" />
        </header>
        <div class="st-body">
          <nav class="st-nav" aria-label="Settings sections">
            <div class="st-find">
              <label for="st-find" class="sr">Find a setting</label>
              <input
                id="st-find"
                v-model="find"
                type="search"
                placeholder="Find a setting"
                autocomplete="off"
                spellcheck="false"
                @keydown.enter.prevent="openFound"
                @keydown.esc.stop.prevent="find = ''"
              />
            </div>
            <div v-for="g in NAV" :key="g.label" class="st-group" role="group" :aria-label="g.label">
              <span class="st-group-h" aria-hidden="true">{{ g.label }}</span>
              <a
                v-for="p in g.panes"
                :key="p.id"
                :href="settingsPath(p.id)"
                :title="p.note"
                :aria-current="pane === p.id ? 'page' : undefined"
                @click.prevent="go(p.id)"
              >{{ p.label }}</a>
            </div>
            <p v-if="!found.length" class="st-find-none" role="status">Nothing matches “{{ find }}”.</p>
          </nav>
          <div class="st-pane">
            <IntegrationsPane v-if="pane === 'integrations'" />
            <StacksPane v-else-if="pane === 'stacks'" />
            <NodesPane v-else-if="pane === 'nodes'" />
            <UpdatesPane v-else-if="pane === 'updates'" />
            <BackupsPane v-else-if="pane === 'backups'" />
            <BringInPane v-else-if="pane === 'import'" />
            <BackupPane v-else-if="pane === 'backup'" />
            <HistoryPane v-else-if="pane === 'history'" />
            <TimelinePane v-else-if="pane === 'timeline'" />
            <UsersPane v-else-if="pane === 'users'" />
            <AuditPane v-else-if="pane === 'audit'" />
            <NotificationsPane v-else-if="pane === 'notifications'" />
            <TokensPane v-else-if="pane === 'tokens'" />
            <DisplaysPane v-else-if="pane === 'displays'" />
            <GeneralPane v-else-if="pane === 'general'" />
            <SecurityPane v-else-if="pane === 'security'" />
            <SignInPane v-else-if="pane === 'signin'" />
            <AccountPane v-else />
          </div>
        </div>
        <Toasts inside />
      </section>
    </div>
  </Teleport>
</template>

<style>
/* ───────────── Settings sheet ───────────── */
.layer-settings {
  z-index: 35;
}
.st-scrim {
  animation: st-fade var(--motion-sheet-duration) var(--motion-sheet-easing);
}
.settings {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  width: min(960px, 100%);
  background: var(--bg);
  background-image: var(--backdrop);
  border-left: var(--hairline) solid var(--line-2);
  box-shadow: var(--shadow-overlay);
  outline: none;
  animation: st-in var(--motion-sheet-duration) var(--motion-sheet-easing);
}
@keyframes st-in {
  from {
    transform: translateX(32px);
    opacity: 0;
  }
}
@keyframes st-fade {
  from {
    opacity: 0;
  }
}
@media (prefers-reduced-motion: reduce) {
  html:not([data-motion='full']) .settings {
    animation-name: st-fade;
  }
}
.st-head {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: var(--space-4);
  padding: calc(var(--space-6) + env(safe-area-inset-top)) var(--space-6) var(--space-4);
  border-bottom: var(--hairline) solid var(--line);
}
.st-title {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.st-head h2 {
  font: var(--weight-medium) var(--type-title-2) / 1.1 var(--font-ui);
  letter-spacing: -0.012em;
}
.st-sub {
  font-size: var(--type-small);
  color: var(--text-3);
}
:root[data-briefing='headline'] .st-head h2 {
  font: var(--weight-regular) 30px/1.05 var(--font-head);
}
.st-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 184px minmax(0, 1fr);
}
.st-nav {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-3);
  border-right: var(--hairline) solid var(--line);
  overflow-y: auto;
}
.st-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.st-group-h {
  padding: 0 10px 4px;
  font: var(--weight-medium) var(--type-micro) / 1 var(--font-num);
  letter-spacing: var(--tracking-caps);
  text-transform: uppercase;
  color: var(--text-3);
}
.st-nav a {
  display: block;
  padding: 7px 10px;
  border-radius: var(--radius-md);
  text-decoration: none;
  font: var(--weight-medium) var(--type-body) / 1.2 var(--font-ui);
  color: var(--text-2);
}
.st-nav a:hover {
  background: var(--surface-hover);
  color: var(--text);
}
.st-nav a[aria-current='page'] {
  background: var(--surface);
  box-shadow: 0 0 0 var(--hairline) var(--line-2);
  color: var(--text);
}
.st-find input {
  width: 100%;
  min-height: 32px;
  padding: 6px 10px;
  border: var(--hairline) solid var(--line-2);
  border-radius: var(--radius-md);
  background: var(--surface);
  font: var(--weight-regular) var(--type-small) / 1.2 var(--font-ui);
  color: var(--text);
}
.st-find input::placeholder {
  color: var(--text-3);
}
.st-find-none {
  padding: 0 10px;
  font-size: var(--type-small);
  color: var(--text-3);
}
.st-pane {
  min-width: 0;
  overflow: auto;
  overscroll-behavior: contain;
  /* A field Tab reaches scrolls clear of a form's sticky Save bar (WCAG 2.4.11). */
  scroll-padding-bottom: 72px;
  padding: var(--space-6) var(--space-6) calc(var(--space-12) + env(safe-area-inset-bottom));
}
@media (max-width: 719px) {
  .st-head {
    padding: calc(var(--space-4) + env(safe-area-inset-top)) 16px var(--space-3);
  }
  .st-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto minmax(0, 1fr);
  }
  .st-nav {
    flex-direction: row;
    gap: var(--space-2);
    overflow-x: auto;
    overflow-y: hidden;
    padding: var(--space-2) 12px;
    border-right: 0;
    border-bottom: var(--hairline) solid var(--line);
  }
  .st-group {
    flex-direction: row;
    gap: 2px;
  }
  .st-group-h,
  .st-sub {
    display: none;
  }
  .st-nav a {
    flex: none;
    display: flex;
    align-items: center;
    min-height: var(--target-min);
    white-space: nowrap;
  }
  .st-find {
    flex: none;
    width: 9.5rem;
  }
  .st-find input {
    min-height: var(--target-min);
  }
  .st-pane {
    padding: var(--space-5) 16px calc(var(--space-12) + env(safe-area-inset-bottom));
  }
}

</style>
