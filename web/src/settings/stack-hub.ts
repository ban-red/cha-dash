/**
 * Is Cha Dash itself in a stack's way? Read from the live Home Graph:
 *
 * - `runs`: the hub (or what it runs on, model/hub.ts hubPlace) is part of
 *   the stack's containers.
 * - `reached`: something that routes to the hub (a reverse proxy's route,
 *   `routes_to`) runs in the stack, so the browser reaches Cha Dash
 *   through it.
 *
 * Docker publishes a stack as a `stack` resource named after its compose
 * project, with `working_dir` when it knows it; a stack matches by name and,
 * when both sides know it, by folder. Stopping, restarting or taking down
 * such a stack takes this page away, so StackManage asks first.
 */
import { hubOf, hubPlace } from '../model/hub';
import type { GraphDoc, Resource } from '../model/types';

export type HubRole = 'runs' | 'reached';

const MAX_HOPS = 8;

/** The graph's stack resources for this stack: same project name, same folder when both are known. */
function stacksOf(g: GraphDoc, s: { name: string; path?: string }): Set<string> {
  const out = new Set<string>();
  for (const r of Object.values(g.resources)) {
    if (r.kind !== 'stack') continue;
    const project = (r.attrs?.['project'] as string | undefined) ?? r.name;
    if (project !== s.name) continue;
    const dir = r.attrs?.['working_dir'] as string | undefined;
    if (dir && s.path && dir.replace(/\/+$/, '') !== s.path.replace(/\/+$/, '')) continue;
    out.add(r.id);
  }
  return out;
}

/** id and every resource `same_as` joins to it. */
function sameAs(g: GraphDoc, ids: Iterable<string>): Set<string> {
  const out = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const rel of Object.values(g.relations)) {
      if (rel.type !== 'same_as') continue;
      for (const [a, b] of [
        [rel.from, rel.to],
        [rel.to, rel.from],
      ] as const) {
        if (out.has(a) && !out.has(b)) {
          out.add(b);
          grew = true;
        }
      }
    }
  }
  return out;
}

/** Does `from` (a route, an app) end up in one of `stacks`, walking runs_on, part_of and same_as? */
function landsIn(g: GraphDoc, from: string, stacks: Set<string>): boolean {
  let frontier = sameAs(g, [from]);
  const seen = new Set(frontier);
  for (let hop = 0; hop < MAX_HOPS && frontier.size; hop++) {
    const next = new Set<string>();
    for (const rel of Object.values(g.relations)) {
      if (!frontier.has(rel.from) || (rel.type !== 'runs_on' && rel.type !== 'part_of')) continue;
      if (stacks.has(rel.to)) return true;
      for (const id of sameAs(g, [rel.to])) {
        if (seen.has(id)) continue;
        seen.add(id);
        next.add(id);
      }
    }
    frontier = next;
  }
  return false;
}

/** Whether Cha Dash runs in this stack or is reached through it; undefined when the graph doesn't say. */
export function hubStackRole(g: GraphDoc | undefined, s: { name: string; path?: string }): HubRole | undefined {
  if (!g) return undefined;
  const hub = hubOf(g);
  if (!hub) return undefined;
  const stacks = stacksOf(g, s);
  if (!stacks.size) return undefined;
  // The hub, and the container or app it runs as (not the engine or host beneath).
  const own: Resource[] = [hub, ...hubPlace(g).chain.filter((r) => r.kind === 'container' || r.kind === 'app')];
  const mine = sameAs(g, own.map((r) => r.id));
  for (const rel of Object.values(g.relations)) {
    if (rel.type === 'part_of' && mine.has(rel.from) && stacks.has(rel.to)) return 'runs';
  }
  for (const rel of Object.values(g.relations)) {
    if (rel.type === 'routes_to' && mine.has(rel.to) && !mine.has(rel.from) && landsIn(g, rel.from, stacks)) return 'reached';
  }
  return undefined;
}

/** What a lifecycle action does to this page, when Cha Dash is in the stack's way. */
export function hubWarning(role: HubRole, action: HubAction, name: string): string {
  return warning(role === 'runs' ? `Cha Dash runs in ${name}` : `You reach Cha Dash through ${name}`, action, name);
}

/**
 * The same warning from fleet.ts hubPathWords' sentence ("Cha Dash depends
 * on sonarr in media."), for the links hubStackRole doesn't read: the router
 * and what the hub depends on. The list's one-click Stop asks on the same
 * rule, so both pages agree.
 */
export function hubPathWarning(sentence: string, action: HubAction, name: string): string {
  return warning(sentence.replace(/\.$/, ''), action, name);
}

type HubAction = 'stack.stop' | 'stack.restart' | 'stack.down' | 'stack.remove';

function warning(why: string, action: HubAction, name: string): string {
  if (action === 'stack.restart') return `${why}, so Cha Dash goes away for a moment while it restarts. This page reconnects when it’s back.`;
  const verb = action === 'stack.stop' ? 'Stopping it' : action === 'stack.down' ? 'Taking it down' : 'Removing it';
  const until = action === 'stack.remove' ? `${name} is set up again on the node` : `${name} is started again on the node`;
  return `${why}. ${verb} takes Cha Dash away: this page stays offline until ${until}.`;
}
