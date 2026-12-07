/**
 * The default board, built from what the Home Graph contains. The hub stores
 * `layout: null` for a new board; the SPA builds this with @chadash/layout
 * and PUTs it back (see stores/board.ts).
 *
 * Bento: the sections pack together, a later one filling a gap beside an
 * earlier one. Desktop, 12 columns, in order:
 *
 *   Intro (4)           the Demo Home only: the family's calendar for the week
 *   Home (4)            │ Infrastructure (8)
 *   cameras    large    │ fleet large · OPNsense wide · backups · containers
 *   Home Asst. wide     │ host wide · Traefik · Uptime Kuma
 *   ────────────────────┼─────────────────────────────
 *   Media (8)                                │ Activity (4)
 *   Now playing wide · Sonarr · Radarr       │ weather · clock
 *   downloads wide · up next wide            │ incidents wide
 *
 * The weather tile joins Activity when the graph has a weather source; the
 * clock beside it, so the band stays even. Otherwise incidents is large.
 *
 * Without a graph (realtime not up yet) it falls back to the singleton
 * widgets, so the first paint is never empty.
 *
 * `intro` (the Demo Home) leads with an Intro section: the calendars' events
 * for the week, so a visitor sees what the scripted day holds.
 */
import { createBoard, type Board, type ItemInput, type SectionInput, type SizeId } from '@chadash/layout';
import { DOWNLOAD_CLIENTS, WIDGETS, itemId } from './widgets';
import { appsOfType, byKind, calendar, resolve, resources } from './graph';
import type { GraphDoc } from './types';

function item(type: string, target?: string, size?: SizeId): ItemInput {
  const w = WIDGETS[type];
  if (!w) throw new Error(`unknown widget type ${type}`);
  return { id: itemId(type, target), type, size: size ?? w.size, supportedSizes: w.sizes };
}

export interface DefaultBoardOptions {
  /** Lead with an Intro section: the calendars' events (the Demo Home). */
  intro?: boolean;
}

export function defaultBoard(g: GraphDoc | undefined, nowMs = Date.now(), opts: DefaultBoardOptions = {}): Board {
  const has = (id: string) => Boolean(resolve(g, id));
  const kinds = new Set(resources(g).map((r) => r.kind));
  const any = !g; // no graph: show every singleton
  const sections: SectionInput[] = [];

  if (opts.intro && (any || kinds.has('calendar'))) {
    sections.push({ id: 'intro', title: 'Intro', span: 4, items: [item('agenda', undefined, 'panel')] });
  }

  const home: ItemInput[] = [];
  if (any || kinds.has('camera')) home.push(item('cameras'));
  if (any || has('app:homeassistant')) home.push(item('homeassistant'));
  if (home.length) sections.push({ id: 'home', title: 'Home', span: 4, items: home });

  const infra: ItemInput[] = [];
  if (any || kinds.has('host')) infra.push(item('fleet'));
  if (any || kinds.has('router')) infra.push(item('opnsense'));
  if (any || kinds.has('backup_target')) infra.push(item('backups'));
  if (any || kinds.has('engine')) infra.push(item('containers'));
  const hosts = byKind(g, 'host');
  const featured = hosts.find((h) => h.attrs?.['platform'] === 'unraid') ?? hosts[0];
  if (featured) infra.push(item('host', featured.id));
  if (any || has('app:traefik')) infra.push(item('traefik'));
  if (any || has('app:uptimekuma')) infra.push(item('uptimekuma'));
  if (opts.intro && (any || kinds.has('router'))) infra.push(item('atlas', undefined, 'hero'));
  if (infra.length) sections.push({ id: 'infra', title: 'Infrastructure', span: 8, items: infra });

  const media: ItemInput[] = [];
  if (any || has('app:plex')) media.push(item('plex'));
  for (const type of ['sonarr', 'radarr', 'lidarr']) for (const app of appsOfType(g, type)) media.push(item('arr', app.id));
  if (any || has('app:qbittorrent') || DOWNLOAD_CLIENTS.some((t) => appsOfType(g, t).length > 0)) media.push(item('downloads'));
  if (any || calendar(g, nowMs - 7 * 86_400_000).length > 0) media.push(item('calendar'));
  if (media.length) sections.push({ id: 'media', title: 'Media', span: 8, items: media });

  const activity = kinds.has('weather') ? [item('weather'), item('clock'), item('incidents', undefined, 'wide')] : [item('incidents')];
  sections.push({ id: 'activity', title: 'Activity', span: 4, items: activity });

  return createBoard({ sections, flow: 'bento' });
}
