/**
 * Fleet stacks (v0.3, wave 14): moving a running project into a node's stacks
 * root, and Cha Dash updating itself. The hub's routes and the words the
 * Stacks pane uses for them.
 *
 *   POST /api/stacks/{node}/{stack}/move/preview  {from_path} → rewrites, plan, refusal (saves nothing)
 *   GET  /api/nodes/{id}/self-update              the last update, and whether this node may run one
 *
 * Moving is the `stack.move` action (T1; the hub's plan says what its Undo
 * runs), un-adopting is `stack.unadopt` (T1), and updating is
 * `chadash.update` (T3: typed "Cha Dash" and a step-up) on `node:<id>`.
 * The Stacks and Updates chunks import this file.
 *
 * Also here: `hubPathWords`, which reads the Home Graph for a stack this page
 * reaches Cha Dash through (so stopping it asks first), and
 * `reloadOnStaleChunks` (from lib/stale.ts, armed at start by main.ts).
 */
import { api } from '../lib/api';
import { attr, label, outgoing } from '../model/graph';
import { hubOf, hubPlace } from '../model/hub';
import type { GraphDoc, Resource } from '../model/types';
import type { GlyphKind } from '../ui/marks/Glyph.vue';
import type { PlanAction } from './stacks';

export interface Rewrite {
  line: number;
  from: string;
  to: string;
}

export interface MovePlan {
  services: { name: string; action: PlanAction; image?: string; reason?: string; pull?: boolean }[];
  downtime_s: number;
  recreate_all?: boolean;
  root_equivalent?: string[];
}

export interface MovePreview {
  ok: boolean;
  rewrites: Rewrite[];
  plan: MovePlan | null;
  /** Where the stack would live, in the root. */
  path: string;
  refusal: { code: string; message: string } | null;
}

export type SelfUpdateOutcome = 'deployed' | 'unchanged' | 'blocked' | 'rolled_back' | 'stuck' | 'running';

export interface SelfUpdateResult {
  outcome: SelfUpdateOutcome;
  previous: string;
  current: string;
  ref?: string;
  image?: string;
  reason?: string;
  commit?: string;
  started_at?: string;
  finished_at?: string;
}

export interface SelfUpdateStatus {
  node: string;
  /** The node's policy grants stacks.selfupdate. */
  allowed: boolean;
  /** …and it runs beside the hub, so it can update it. */
  available: boolean;
  reason?: string;
  /** The image the hub runs now. */
  running?: string;
  last: SelfUpdateResult | null;
}

const seg = (node: string, name: string) => `/api/stacks/${encodeURIComponent(node)}/${encodeURIComponent(name)}`;

export async function previewMove(node: string, name: string, fromPath: string, signal?: AbortSignal): Promise<MovePreview> {
  const p = await api<MovePreview>(`${seg(node, name)}/move/preview`, { method: 'POST', body: { from_path: fromPath }, ...(signal ? { signal } : {}) });
  return { ok: !!p?.ok, rewrites: p?.rewrites ?? [], plan: p?.plan ?? null, path: p?.path ?? '', refusal: p?.refusal ?? null };
}

export async function selfUpdateStatus(node: string): Promise<SelfUpdateStatus> {
  const s = await api<SelfUpdateStatus>(`/api/nodes/${encodeURIComponent(node)}/self-update`);
  return { ...s, node, allowed: !!s?.allowed, available: !!s?.available, last: s?.last ?? null };
}

export const SELF_TARGET = (node: string) => `node:${node}`;
export const HUB_IMAGE = 'ghcr.io/ban-red/chadash';
export const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

/** A tag, or the hub's image with one; anything else is a sentence saying why not. */
export function tagProblem(input: string): string {
  const v = input.trim();
  if (!v) return 'Give the tag to update to, such as 0.3.0.';
  const tag = v.startsWith(`${HUB_IMAGE}:`) ? v.slice(HUB_IMAGE.length + 1) : v;
  if (v.includes('@')) return 'Give a tag, not a digest: the node pins the digest the tag points at.';
  if (tag.includes('/') || tag.includes(':')) return `Only ${HUB_IMAGE} can be updated here. Give one of its tags.`;
  if (!TAG_RE.test(tag)) return 'That isn’t an image tag.';
  return '';
}

/** "ghcr.io/ban-red/chadash:0.3.0@sha256:abcd…" → "0.3.0 · sha256:abcd1234". */
export function shortImage(ref: string | undefined): string {
  if (!ref) return 'unknown';
  const [name = '', digest] = ref.split('@');
  const tag = name.startsWith(`${HUB_IMAGE}:`) ? name.slice(HUB_IMAGE.length + 1) : name === HUB_IMAGE ? '' : name;
  const d = digest ? digest.replace(/^(sha256:[0-9a-f]{8})[0-9a-f]*$/, '$1') : '';
  return [tag, d].filter(Boolean).join(' · ') || ref;
}

export const OUTCOME_WORDS: Record<SelfUpdateOutcome, { words: string; glyph: GlyphKind }> = {
  deployed: { words: 'Updated and healthy', glyph: 'ok' },
  unchanged: { words: 'Already on that version', glyph: 'ok' },
  blocked: { words: 'Nothing changed', glyph: 'attn' },
  rolled_back: { words: 'Rolled back on its own', glyph: 'attn' },
  stuck: { words: 'Stuck: the rollback failed too', glyph: 'down' },
  running: { words: 'Updating now', glyph: 'prog' },
};


// ── the stacks Cha Dash is reached through ──

/**
 * Why stopping a stack would cut this page off from Cha Dash, as a sentence,
 * or '' when the Home Graph shows no such link. It reads hubPlace's chain
 * (what the hub runs on) and the router, what the hub depends on (a socket
 * proxy), and the proxy whose route goes to the hub (Traefik, Caddy, NPM).
 * A stack matches by name (or compose project) on the node's engine; an
 * engine that names no node matches any. Once such a stack stops, its Undo
 * can't reach the hub, so a one-click Stop asks first.
 */
export function hubPathWords(g: GraphDoc | undefined, node: { node: string; name?: string }, stack: string): string {
  const hub = hubOf(g);
  if (!g || !hub) return '';
  const onNode = (s: Resource) => {
    const names = outgoing(g, s.id, 'runs_on')
      .map((e) => attr<string>(e, 'node'))
      .filter((x): x is string => !!x);
    return !names.length || names.includes(node.node) || (!!node.name && names.includes(node.name));
  };
  const isIt = (s: Resource) => s.kind === 'stack' && (s.name === stack || attr(s, 'project') === stack) && onNode(s);
  const inIt = (r: Resource) => isIt(r) || outgoing(g, r.id, 'part_of').some(isIt);
  // "traefik" when the container is the stack's namesake, else "proxy in traefik".
  const of = (r: Resource) => (label(r) === stack ? stack : `${label(r)} in ${stack}`);
  const place = hubPlace(g);

  for (const r of place.chain) if (inIt(r)) return `Cha Dash runs on ${of(r)}.`;
  if (place.router && inIt(place.router)) return `Your network runs through ${of(place.router)}.`;
  for (const r of [hub, ...place.chain]) {
    for (const d of outgoing(g, r.id, 'depends_on')) {
      const c = [d, ...outgoing(g, d.id, 'runs_on')].find(inIt);
      if (c) return `Cha Dash depends on ${of(c)}.`;
    }
  }
  const front = new Set([hub.id, ...place.chain.map((r) => r.id)]);
  for (const route of Object.values(g.resources)) {
    if (route.kind !== 'route' || !outgoing(g, route.id, 'routes_to').some((t) => front.has(t.id))) continue;
    for (const up of [...outgoing(g, route.id, 'part_of'), ...outgoing(g, route.id, 'runs_on')]) {
      const c = [up, ...outgoing(g, up.id, 'runs_on')].find(inIt);
      if (c) return `This page reaches Cha Dash through ${of(c)}: its route ${label(route)} goes to the hub.`;
    }
  }
  return '';
}

// ── a tab left on the old version ──

// lib/stale.ts: main.ts arms it for every tab; SelfUpdate arms it too, harmlessly.
export { page, reloadOnStaleChunks } from '../lib/stale';
