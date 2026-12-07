/**
 * The map of Settings: every pane's name, a few words on what it holds, the
 * words people search for, and the groups the nav shows them in. The sheet,
 * the masthead menu and ⌘K read it, so a pane is called one thing everywhere.
 *
 * Groups answer the question someone arrives with: what Cha Dash reads
 * (Home), what it runs (Docker), what happened (Activity), who gets in
 * (Access), the hub itself (This hub), and you (You). Which panes a role sees
 * is `permissions().panes` (model/roles.ts); a group with none is left out.
 *
 * Route ids stay what they were (`backup` is Export & restore, `history` is
 * Retention, `general` is Preferences), so old links and notifications land.
 */
import type { SettingsPane } from '../lib/router';

export interface PaneInfo {
  id: SettingsPane;
  label: string;
  /** What it holds, in a few words: the sheet's subtitle. */
  note: string;
  /** What someone might type to find it: its sections and the words they use. */
  keywords: string;
}

export const PANES: Record<SettingsPane, PaneInfo> = {
  integrations: { id: 'integrations', label: 'Integrations', note: 'What Cha Dash reads, and how to add more.', keywords: 'connect add service credential token key proxmox docker plex unraid home assistant reconnect repair dozzle logs spec yaml installed' },
  import: { id: 'import', label: 'Import & discover', note: 'Bring in another dashboard’s config, or let Cha Dash look around.', keywords: 'bring in homepage homarr yaml services.yaml migrate discover scan find leads history revert' },
  backups: { id: 'backups', label: 'Backup health', note: 'What in your home is backed up, and what’s stale.', keywords: 'backups coverage stale objectives pbs proxmox backup verify run now snapshot' },
  stacks: { id: 'stacks', label: 'Stacks', note: 'Compose stacks Cha Dash owns: deploy, roll back, secrets.', keywords: 'compose docker deploy rollback adopt git webhooks stack secrets env' },
  nodes: { id: 'nodes', label: 'Nodes', note: 'The Docker hosts Cha Dash can act on, and where it runs itself.', keywords: 'chadash-node agent host pair join token docker socket where cha dash runs' },
  updates: { id: 'updates', label: 'Updates', note: 'Newer images, rollouts and maintenance windows.', keywords: 'image update upgrade rollout hold snooze maintenance window release notes self-update update cha dash' },
  notifications: { id: 'notifications', label: 'Notifications', note: 'Where alerts go: this device, ntfy, webhooks.', keywords: 'push notify alerts phone device ntfy webhook email channels rules digest delivery log' },
  timeline: { id: 'timeline', label: 'Timeline', note: 'What happened, and when.', keywords: 'incidents history events health changes actions ran' },
  audit: { id: 'audit', label: 'Audit log', note: 'Who did what, in a chain that shows tampering.', keywords: 'audit log who did what actions events chain hash' },
  users: { id: 'users', label: 'Users', note: 'People who sign in, and their roles.', keywords: 'people roles accounts household operator viewer owner admin invite ban banned addresses' },
  signin: { id: 'signin', label: 'Sign-in', note: 'Sign in through your identity provider or a proxy.', keywords: 'oidc sso identity provider pocket id authelia authentik keycloak forward-auth proxy headers groups roles mapping' },
  tokens: { id: 'tokens', label: 'API tokens', note: 'Tokens for scripts and automations.', keywords: 'api bearer script automation curl scopes agent mcp' },
  displays: { id: 'displays', label: 'Wall displays', note: 'A tablet or TV that shows one board, with no account.', keywords: 'wall tablet kiosk screen tv display e-ink link' },
  security: { id: 'security', label: 'Security', note: 'How loudly findings speak, how actions are confirmed, AI agents.', keywords: 'security level posture relaxed strict step-up confirm destructive agents ai mcp' },
  backup: { id: 'backup', label: 'Export & restore', note: 'This hub as one Home file, and a file back in.', keywords: 'backup export restore home file yaml secrets move migrate' },
  history: { id: 'history', label: 'Retention', note: 'How much history the hub keeps, and clearing it.', keywords: 'history metrics retention keep days storage history.db clear incidents' },
  account: { id: 'account', label: 'Account', note: 'Your passkeys and linked sign-ins.', keywords: 'passkey webauthn touch id face id windows hello security key linked sign-in identity password' },
  general: { id: 'general', label: 'Preferences', note: 'How this device shows things.', keywords: 'general time format 12 hour 24 hour clock am pm device appearance theme font text size board spacing density compact dark light' },
};

export const GROUPS: readonly { label: string; ids: readonly SettingsPane[] }[] = [
  { label: 'Home', ids: ['integrations', 'import', 'backups'] },
  { label: 'Docker', ids: ['stacks', 'nodes', 'updates'] },
  { label: 'Activity', ids: ['notifications', 'timeline', 'audit'] },
  { label: 'Access', ids: ['users', 'signin', 'tokens', 'displays', 'security'] },
  { label: 'This hub', ids: ['backup', 'history'] },
  { label: 'You', ids: ['account', 'general'] },
];

/** Every pane in nav order. */
export const ORDER: readonly SettingsPane[] = GROUPS.flatMap((g) => g.ids);

/** The panes this role has, in nav order. */
export function inOrder(panes: readonly SettingsPane[]): SettingsPane[] {
  return ORDER.filter((id) => panes.includes(id));
}

/** Does every word typed match the pane's name, note or keywords? */
export function paneMatches(query: string, p: PaneInfo): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${p.label} ${p.note} ${p.keywords}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}
