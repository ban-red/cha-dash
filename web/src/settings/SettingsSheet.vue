<script setup lang="ts">
/**
 * Settings: a sheet over the front page, not a separate admin app
 * (02 · Experience → Surfaces). The route picks the pane:
 * /settings/integrations, /settings/stacks, /settings/nodes, /settings/updates, /settings/backups, /settings/import, /settings/backup, /settings/history,
 * /settings/users, /settings/audit, /settings/notifications, /settings/tokens, /settings/displays,
 * /settings/security, /settings/general. The board, the
 * socket and the Inbox stay live underneath; Esc or the scrim goes back.
 *
 * Only owners and admins open Settings; the panes listed are the ones the
 * viewer's role can use (model/roles.ts). The hub enforces it either way.
 *
 * Its own chunk, loaded the first time Settings opens. Data sits on a solid
 * surface; glass stays on the page's chrome.
 */
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref } from 'vue';
import IntegrationsPane from './IntegrationsPane.vue';
import SecurityPane from './SecurityPane.vue';
import GeneralPane from './GeneralPane.vue';
import { back, navigate, settingsPath, view, type SettingsPane } from '../lib/router';
import { layerAbove, trapTab } from '../lib/trap';
import { useUi } from '../stores/ui';
import UiCloseButton from '../ui/CloseButton.vue';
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

const ui = useUi();

const panel = ref<HTMLElement | null>(null);
let lastFocus: Element | null = null;

const ALL_PANES: { id: SettingsPane; label: string; note: string }[] = [
  { id: 'general', label: 'General', note: 'how this device shows things' },
  { id: 'integrations', label: 'Integrations', note: 'what Cha Dash reads' },
  { id: 'stacks', label: 'Stacks', note: 'compose, deploy, roll back' },
  { id: 'nodes', label: 'Nodes', note: 'hosts Cha Dash acts on' },
  { id: 'updates', label: 'Updates', note: 'newer images, hold, snooze' },
  { id: 'backups', label: 'Backups', note: 'what’s covered, what’s stale' },
  { id: 'import', label: 'Bring in', note: 'import and discover' },
  { id: 'backup', label: 'Backup', note: 'export and restore' },
  { id: 'history', label: 'History', note: 'what Cha Dash keeps' },
  { id: 'timeline', label: 'Timeline', note: 'what happened, and when' },
  { id: 'users', label: 'Users', note: 'people and roles' },
  { id: 'audit', label: 'Audit', note: 'who did what' },
  { id: 'notifications', label: 'Notifications', note: 'push, ntfy, webhooks' },
  { id: 'tokens', label: 'API tokens', note: 'scripts and automations' },
  { id: 'displays', label: 'Displays', note: 'wall screens, one board each' },
  { id: 'security', label: 'Security', note: 'level, step-up, passkeys' },
];
const PANES = computed(() =>
  ALL_PANES.filter((p) => ui.can.value.panes.includes(p.id)).map((p) =>
    p.id === 'security' && !ui.can.value.securitySettings ? { ...p, note: 'passkeys' } : p.id === 'notifications' && !ui.can.value.users ? { ...p, note: 'this device' } : p,
  ),
);
/**
 * The nav in groups, so many panes read as a few decisions. Docker (stacks,
 * nodes, image updates) has its own group under Connect. A group with no
 * pane for this role is left out.
 */
const GROUPS: { label: string; ids: SettingsPane[] }[] = [
  { label: 'This device', ids: ['general'] },
  { label: 'Connect', ids: ['integrations', 'backups', 'import'] },
  { label: 'Docker', ids: ['stacks', 'nodes', 'updates'] },
  { label: 'Keep', ids: ['backup', 'history', 'timeline'] },
  { label: 'People & access', ids: ['users', 'tokens', 'displays', 'security', 'notifications', 'audit'] },
];
const NAV = computed(() =>
  GROUPS.map((g) => ({ label: g.label, panes: g.ids.flatMap((id) => PANES.value.filter((p) => p.id === id)) })).filter((g) => g.panes.length),
);
const note = computed(() => PANES.value.find((p) => p.id === pane.value)?.note ?? '');
/** The route's pane, or the first one this role has. */
const pane = computed<SettingsPane>(() => {
  const want = view.value.name === 'settings' ? view.value.pane : 'integrations';
  return ui.can.value.panes.includes(want) ? want : (ui.can.value.panes[0] ?? 'integrations');
});
const TITLES: Record<SettingsPane, string> = {
  integrations: 'Integrations',
  stacks: 'Stacks',
  nodes: 'Nodes',
  updates: 'Updates',
  backups: 'Backups',
  import: 'Bring in',
  backup: 'Backup',
  history: 'History',
  timeline: 'Timeline',
  users: 'Users',
  audit: 'Audit',
  notifications: 'Notifications',
  tokens: 'API tokens',
  displays: 'Displays',
  security: 'Security',
  general: 'General',
};
const title = computed(() => TITLES[pane.value]);

function close(): void {
  back('/');
}

function onKey(e: KeyboardEvent): void {
  if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Tab')) return;
  // A layer above Settings (the command bar, the Inbox, a confirm, the
  // step-up or any other modal <dialog>) handles its own keys.
  if (layerAbove(ui.state) || document.querySelector('.layer-palette, .layer:not(.inert) .inbox')) return;
  if (e.key === 'Tab') {
    // aria-modal: Tab stays in the sheet, not on the task strip or toasts behind it.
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
            <h2 id="settings-h">{{ title }}</h2>
            <p v-if="note" class="st-sub">{{ note }}</p>
          </div>
          <UiCloseButton label="Close settings" @click="close" />
        </header>
        <div class="st-body">
          <nav class="st-nav" aria-label="Settings sections">
            <div v-for="g in NAV" :key="g.label" class="st-group" role="group" :aria-label="g.label">
              <span class="st-group-h" aria-hidden="true">{{ g.label }}</span>
              <a
                v-for="p in g.panes"
                :key="p.id"
                :href="settingsPath(p.id)"
                :aria-current="pane === p.id ? 'page' : undefined"
                @click.prevent="navigate(settingsPath(p.id), { replace: true })"
              >
                <span>{{ p.label }}</span><small>{{ p.note }}</small>
              </a>
            </div>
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
            <SecurityPane v-else />
          </div>
        </div>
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
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  text-decoration: none;
  font: var(--weight-medium) var(--type-body) / 1.2 var(--font-ui);
  color: var(--text-2);
}
.st-nav a small {
  font: var(--weight-regular) var(--type-caption) / 1.2 var(--font-num);
  color: var(--text-3);
}
.st-nav a:hover {
  background: var(--surface-hover);
  color: var(--text);
}
.st-nav a:hover small {
  color: var(--text-2); /* text-3 is too faint on a hover row (WCAG AA) */
}
.st-nav a[aria-current='page'] {
  background: var(--surface);
  box-shadow: 0 0 0 var(--hairline) var(--line-2);
  color: var(--text);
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
    min-height: var(--target-min);
    justify-content: center;
  }
  .st-nav a small {
    display: none;
  }
  .st-pane {
    padding: var(--space-5) 16px calc(var(--space-12) + env(safe-area-inset-bottom));
  }
}

</style>
