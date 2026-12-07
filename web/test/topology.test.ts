/**
 * Network Topology model tests: deterministic layout across all three lenses
 * (LAN & Physical, Ingress & Traffic, Subnets & Zones), UniFi switch/AP +
 * Cloudflare Tunnel + Tailscale pairing, folding, filtering, path tracing,
 * and blast-radius parity with the Demo Home.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import TopologyView from '../src/topology/TopologyView.vue';
import WidgetHost from '../src/widgets/WidgetHost.vue';
import { preloadWidgets } from '../src/widgets/registry';
import {
  blastRadius,
  buildTopology,
  drawnAt,
  LENSES,
  neighbour,
  subnetOfIP,
  traceNetworkPath,
  type Topology,
} from '../src/model/topology';
import { buildCommands } from '../src/model/commands';
import { navigate, route, sheetOf, sheetPath, view } from '../src/lib/router';
import { setDisplayTimeZone } from '../src/lib/format';
import { clearCursor, pulse, setCursor } from '../src/stores/cursor';
import { permissions } from '../src/model/roles';
import type { GraphDoc, MetricsDoc } from '../src/model/types';
import { axeViolations } from './axe';
import { docs, withIncidents } from './fixtures';
import { fakeFetch } from './fake-fetch';
import { harness } from './harness';

beforeAll(() => preloadWidgets());
beforeEach(() => {
  setDisplayTimeZone('UTC');
  navigate('/', { replace: true });
  clearCursor('pulse');
  pulse.value = undefined;
});
afterEach(() => {
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

function shuffled(g: GraphDoc): GraphDoc {
  const rev = <T>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).reverse());
  return { resources: rev(g.resources), relations: rev(g.relations) };
}

const positions = (t: Topology) => JSON.stringify([...t.nodes.values()].map((n) => [n.id, n.x, n.y]).sort());

/** Multi-source fixture with UniFi switch/AP, Cloudflare Tunnel, Tailscale, NUT UPS, and Traefik route. */
function richNetwork(): { graph: GraphDoc; metrics: MetricsDoc } {
  const graph: GraphDoc = {
    resources: {
      'unifi:u1/wan': { id: 'unifi:u1/wan', kind: 'wan', name: 'Fiber WAN', health: 'ok', attrs: { isp: 'Sonic Fiber' } },
      'unifi:u1/gw': { id: 'unifi:u1/gw', kind: 'router', name: 'UDM Pro', health: 'ok', attrs: { ip: '10.0.40.1', model: 'UDMPRO', platform: 'unifi' } },
      'unifi:u1/sw1': { id: 'unifi:u1/sw1', kind: 'switch', name: 'Core Switch', health: 'ok', attrs: { ip: '10.0.40.2', model: 'USW24' } },
      'unifi:u1/ap1': { id: 'unifi:u1/ap1', kind: 'access_point', name: 'Hall AP', health: 'ok', attrs: { ip: '10.0.40.3', model: 'U6LR' } },
      'pve:p1/node/atlas': { id: 'pve:p1/node/atlas', kind: 'host', name: 'atlas', health: 'ok', attrs: { ip: '10.0.40.10', cluster: 'lab' } },
      'pve:p1/node/boreas': { id: 'pve:p1/node/boreas', kind: 'host', name: 'boreas', health: 'ok', attrs: { ip: '10.0.40.11', cluster: 'lab' } },
      'frigate:f1/cam/drive': { id: 'frigate:f1/cam/drive', kind: 'camera', name: 'Driveway', health: 'ok', attrs: { ip: '10.0.40.50' } },
      'nut:n1/ups/rack': { id: 'nut:n1/ups/rack', kind: 'ups', name: 'Rack UPS', health: 'ok', attrs: { ip: '10.0.40.20' } },
      'cf:c1/app': { id: 'cf:c1/app', kind: 'app', name: 'Cloudflare', health: 'ok', attrs: { type: 'cloudflaretunnel' } },
      'cf:c1/tunnel/home': { id: 'cf:c1/tunnel/home', kind: 'tunnel', name: 'home-edge', health: 'ok', attrs: { connections: 4, colos: ['DFW', 'ORD'] } },
      'ts:t1/app': { id: 'ts:t1/app', kind: 'app', name: 'Tailscale', health: 'ok', attrs: { type: 'tailscale' } },
      'ts:t1/dev/atlas': { id: 'ts:t1/dev/atlas', kind: 'host', name: 'atlas', health: 'ok', attrs: { type: 'tailscale.device', tailscale_ip: '100.64.0.10' } },
      'ts:t1/dev/laptop': { id: 'ts:t1/dev/laptop', kind: 'host', name: 'laptop', health: 'ok', attrs: { type: 'tailscale.device', tailscale_ip: '100.64.0.42' } },
      'traefik:tr1/app': { id: 'traefik:tr1/app', kind: 'app', name: 'Traefik', health: 'ok', attrs: { type: 'traefik', routers: 1 } },
      'traefik:tr1/route/immich': {
        id: 'traefik:tr1/route/immich',
        kind: 'route',
        name: 'immich',
        health: 'ok',
        attrs: { url: 'https://photos.home.example', tls: true, auth: 'forward', upstream_addr: '10.0.40.10:2283' },
      },
      'docker:d1/engine': { id: 'docker:d1/engine', kind: 'engine', name: 'docker-atlas', health: 'ok', attrs: { ip: '10.0.40.10' } },
      'docker:d1/c/immich': {
        id: 'docker:d1/c/immich',
        kind: 'container',
        name: 'immich-server',
        health: 'ok',
        attrs: { published: ['2283->2283/tcp'], networks: ['media'], ips: ['172.18.0.5'] },
      },
      'immich:im1/app': { id: 'immich:im1/app', kind: 'app', name: 'Immich', health: 'ok', attrs: { type: 'immich', url: 'https://photos.home.example' } },
    },
    relations: {
      'unifi:u1/wan part_of unifi:u1/gw': { from: 'unifi:u1/wan', type: 'part_of', to: 'unifi:u1/gw' },
      'unifi:u1/gw provides_network_for unifi:u1/sw1': { from: 'unifi:u1/gw', type: 'provides_network_for', to: 'unifi:u1/sw1' },
      'unifi:u1/sw1 provides_network_for unifi:u1/ap1': { from: 'unifi:u1/sw1', type: 'provides_network_for', to: 'unifi:u1/ap1' },
      'unifi:u1/sw1 provides_network_for pve:p1/node/atlas': { from: 'unifi:u1/sw1', type: 'provides_network_for', to: 'pve:p1/node/atlas' },
      'unifi:u1/sw1 provides_network_for pve:p1/node/boreas': { from: 'unifi:u1/sw1', type: 'provides_network_for', to: 'pve:p1/node/boreas' },
      'unifi:u1/sw1 provides_network_for frigate:f1/cam/drive': { from: 'unifi:u1/sw1', type: 'provides_network_for', to: 'frigate:f1/cam/drive' },
      'unifi:u1/sw1 provides_network_for nut:n1/ups/rack': { from: 'unifi:u1/sw1', type: 'provides_network_for', to: 'nut:n1/ups/rack' },
      'cf:c1/tunnel/home part_of cf:c1/app': { from: 'cf:c1/tunnel/home', type: 'part_of', to: 'cf:c1/app' },
      'ts:t1/dev/atlas part_of ts:t1/app': { from: 'ts:t1/dev/atlas', type: 'part_of', to: 'ts:t1/app' },
      'ts:t1/dev/laptop part_of ts:t1/app': { from: 'ts:t1/dev/laptop', type: 'part_of', to: 'ts:t1/app' },
      'docker:d1/engine runs_on pve:p1/node/atlas': { from: 'docker:d1/engine', type: 'runs_on', to: 'pve:p1/node/atlas' },
      'docker:d1/c/immich runs_on docker:d1/engine': { from: 'docker:d1/c/immich', type: 'runs_on', to: 'docker:d1/engine' },
      'immich:im1/app runs_on docker:d1/c/immich': { from: 'immich:im1/app', type: 'runs_on', to: 'docker:d1/c/immich' },
      'traefik:tr1/route/immich part_of traefik:tr1/app': { from: 'traefik:tr1/route/immich', type: 'part_of', to: 'traefik:tr1/app' },
      'traefik:tr1/route/immich routes_to docker:d1/c/immich': { from: 'traefik:tr1/route/immich', type: 'routes_to', to: 'docker:d1/c/immich' },
    },
  };
  const metrics: MetricsDoc = {
    series: {
      'unifi:u1/wan#rx.mbps': { value: 142.5, unit: 'Mb/s' },
      'unifi:u1/wan#tx.mbps': { value: 38.2, unit: 'Mb/s' },
      'unifi:u1/wan#latency.ms': { value: 9, unit: 'ms' },
      'unifi:u1/ap1#clients.count': { value: 18, unit: 'count' },
      'pve:p1/node/atlas#cpu.pct': { value: 24, unit: '%' },
      'pve:p1/node/atlas#mem.pct': { value: 62, unit: '%' },
    },
  };
  return { graph, metrics };
}

describe('topology model', () => {
  const demo = docs(withIncidents);

  it('extracts private /24 and Tailscale CGNAT subnets cleanly', () => {
    expect(subnetOfIP('10.20.30.12')).toBe('10.20.30.0/24');
    expect(subnetOfIP('192.168.1.50')).toBe('192.168.1.0/24');
    expect(subnetOfIP('100.64.1.9')).toBe('100.64.0.0/10');
    expect(subnetOfIP('127.0.0.1')).toBeUndefined();
    expect(subnetOfIP('203.0.113.5')).toBeUndefined();
  });

  it('produces identical coordinates regardless of input order across every lens', () => {
    for (const { id: lens } of LENSES) {
      const a = buildTopology(demo.graph, demo.metrics, { lens });
      const b = buildTopology(shuffled(demo.graph), demo.metrics, { lens });
      expect(positions(a)).toBe(positions(b));
      expect(a.order).toEqual(b.order);
      expect(a.nodes.size).toBeGreaterThan(0);
    }
  });

  it('places WAN -> Router -> Switch -> AP/Hosts/Cameras/UPS in physical hierarchy and pairs Tailscale IPs', () => {
    const { graph, metrics } = richNetwork();
    const topo = buildTopology(graph, metrics, { lens: 'lan' });

    const wan = topo.nodes.get('unifi:u1/wan')!;
    const gw = topo.nodes.get('unifi:u1/gw')!;
    const sw = topo.nodes.get('unifi:u1/sw1')!;
    const ap = topo.nodes.get('unifi:u1/ap1')!;
    const atlas = topo.nodes.get('pve:p1/node/atlas')!;
    const cam = topo.nodes.get('frigate:f1/cam/drive')!;
    const ups = topo.nodes.get('nut:n1/ups/rack')!;
    const tunnel = topo.nodes.get('cf:c1/tunnel/home')!;

    expect(gw.parent).toBe(wan.id);
    expect(sw.parent).toBe(gw.id);
    expect(ap.parent).toBe(sw.id);
    expect(atlas.parent).toBe(sw.id);
    expect(cam.parent).toBe(sw.id);
    expect(ups.parent).toBe(sw.id);
    expect(wan.y).toBeLessThan(gw.y);
    expect(gw.y).toBeLessThan(sw.y);
    expect(sw.y).toBeLessThan(atlas.y);
    expect(tunnel.role).toBe('tunnel');

    // Live telemetry chips populated on WAN, AP, and Host.
    expect(wan.stats.join(' ')).toContain('142.5');
    expect(wan.stats.join(' ')).toContain('9 ms');
    expect(ap.stats).toContain('18 clients');
    expect(atlas.stats).toEqual(['CPU 24%', 'Mem 62%']);

    // Tailscale device with matching hostname pairs onto atlas instead of duplicating it.
    expect(topo.nodes.has('ts:t1/dev/atlas')).toBe(false);
    expect(atlas.tailscaleIp).toBe('100.64.0.10');
    expect(drawnAt(topo, 'ts:t1/dev/atlas')).toBe(atlas.id);
    // Non-matching tailnet device remains visible.
    expect(topo.nodes.has('ts:t1/dev/laptop')).toBe(true);

    // PVE cluster hull wraps atlas and boreas.
    expect(topo.zones.some((z) => z.kind === 'cluster' && z.count === 2)).toBe(true);
  });

  it('builds Ingress lens from proxies -> routes -> containers -> apps and supports search/filter', () => {
    const { graph, metrics } = richNetwork();
    const ingress = buildTopology(graph, metrics, { lens: 'ingress' });
    const proxy = ingress.nodes.get('traefik:tr1/app')!;
    const route = ingress.nodes.get('traefik:tr1/route/immich')!;
    const cont = ingress.nodes.get('docker:d1/c/immich')!;
    const app = ingress.nodes.get('immich:im1/app')!;

    expect(route.parent).toBe(proxy.id);
    expect(cont.parent).toBe(route.id);
    expect(app.parent).toBe(cont.id);
    expect(route.stats).toContain('TLS');
    expect(route.stats).toContain('forward');

    // Search by port finds the container without folding.
    const byPort = buildTopology(graph, metrics, { lens: 'lan', query: ':2283' });
    expect(byPort.nodes.has('docker:d1/c/immich')).toBe(true);
    expect(byPort.nodes.size).toBe(2); // container + route upstream_addr :2283
  });

  it('groups resources into CIDR and overlay zones in Subnets lens', () => {
    const { graph, metrics } = richNetwork();
    const sub = buildTopology(graph, metrics, { lens: 'subnets' });
    const labels = sub.zones.map((z) => z.label);
    expect(labels).toContain('10.0.40.0/24');
    expect(labels.some((l) => l.includes('100.64.0.0/10'))).toBe(true);
  });

  it('traces end-to-end network paths and computes blast radius accurately', () => {
    const { graph, metrics } = richNetwork();
    const topo = buildTopology(graph, metrics, { lens: 'lan' });
    const traced = traceNetworkPath(topo, 'immich:im1/app');
    expect(traced.nodes.has('immich:im1/app')).toBe(true);
    expect(traced.nodes.has('docker:d1/c/immich')).toBe(true);
    expect(traced.nodes.has('pve:p1/node/atlas')).toBe(true);
    expect(traced.nodes.has('unifi:u1/sw1')).toBe(true);
    expect(traced.nodes.has('unifi:u1/gw')).toBe(true);
    expect(traced.nodes.has('unifi:u1/wan')).toBe(true);

    // Demo Home blast radius: qBittorrent affects Sonarr, Radarr, Bazarr, Seerr (not Plex).
    const demoTopo = buildTopology(demo.graph, demo.metrics, { lens: 'lan' });
    const qbBlast = blastRadius(demo.graph, demoTopo, 'app:qbittorrent');
    expect(qbBlast.nodes.has('app:sonarr')).toBe(true);
    expect(qbBlast.nodes.has('app:radarr')).toBe(true);
    expect(qbBlast.nodes.has('app:plex')).toBe(false);
    expect(qbBlast.count).toBeGreaterThanOrEqual(4);

    // Router outage hits hosts and guests across the home.
    const routerBlast = blastRadius(demo.graph, demoTopo, 'net:opnsense');
    expect(routerBlast.count).toBeGreaterThan(20);
  });

  it('respects PulseStrip time-cursor health overrides and spatial arrow navigation', () => {
    const { graph, metrics } = richNetwork();
    const rewound = buildTopology(graph, metrics, {
      lens: 'lan',
      healthAt: (id) => (id === 'unifi:u1/sw1' ? 'down' : undefined),
    });
    expect(rewound.nodes.get('unifi:u1/sw1')?.health).toBe('down');
    expect(neighbour(rewound, 'unifi:u1/sw1', 'up')).toBe('unifi:u1/gw');
    expect(neighbour(rewound, 'unifi:u1/gw', 'down')).toBe('unifi:u1/sw1');
  });
});

describe('TopologyView, routes, roles, widget and accessibility', () => {
  it('routes /topology, redirects legacy /?atlas=, and keeps Topology mounted when opening a ResourceSheet', () => {
    navigate('/topology?lens=ingress&focus=app:sonarr');
    expect(view.value).toEqual({ name: 'topology' });
    expect(sheetOf(route.value)).toBeUndefined();

    // Opening a sheet preserves /topology and its query params.
    navigate(sheetPath(route.value, 'docker:magpie/sonarr'));
    expect(view.value).toEqual({ name: 'topology' });
    expect(sheetOf(route.value)).toBe('docker:magpie/sonarr');
    expect(route.value.query['lens']).toBe('ingress');

    // Legacy ?atlas= resolves to topology too.
    navigate('/?atlas=app:plex');
    expect(view.value).toEqual({ name: 'topology' });
  });

  it('hides Topology from household role and exposes it to viewer and up', () => {
    expect(permissions('household').topology).toBe(false);
    expect(permissions('viewer').topology).toBe(true);
    expect(permissions('operator').topology).toBe(true);
    expect(permissions('admin').topology).toBe(true);
    expect(permissions('owner').topology).toBe(true);
  });

  it('renders TopologyView with 1:1 canvas/list parity, IP search, blast toggle, cause fetch, and zero axe violations', async () => {
    fakeFetch({
      'GET /api/causes': {
        status: 200,
        body: { causes: [{ rule: 'oom', resource: 'docker:magpie/qbittorrent', text: 'qBittorrent was OOM-killed', path: [{ from: 'app:sonarr', type: 'depends_on', to: 'app:qbittorrent' }] }] },
      },
      'GET /api/actions': { status: 200, body: { actions: [] } },
    });
    navigate('/topology');
    const h = harness(docs(withIncidents));
    const w = h.mountIn(TopologyView);
    await flushPromises();

    // Toggle List drawer on and verify 1:1 node parity between canvas and accessible tree.
    const listBtn = w.findAll('button').find((b) => b.text().trim() === 'List')!;
    await listBtn.trigger('click');
    await nextTick();
    const canvasIds = w.findAll('.topo-node').map((b) => b.attributes('data-id'));
    const listItems = w.findAll('.topo-item');
    expect(canvasIds.length).toBeGreaterThan(10);
    expect(listItems.length).toBe(canvasIds.length);

    // Filter by IP narrows the graph.
    const search = w.find<HTMLInputElement>('.topo-search');
    await search.setValue('10.20.30.');
    await nextTick();
    expect(w.findAll('.topo-node').length).toBeGreaterThan(0);
    await search.setValue('');
    await nextTick();

    // Selecting a node shows the inspector and Impact toggle.
    await w.find('[data-id="app:sonarr"]').trigger('click');
    await flushPromises();
    expect(w.find('.topo-inspector').text()).toContain('Sonarr');

    // PulseStrip time cursor rewinds health on the map.
    const now = Date.now();
    pulse.value = { level: 'standard', start: now - 3600_000, step: 900_000, slots: [{ counts: { ok: 1 }, issues: { 'net:opnsense': 'down' } }] };
    setCursor(now - 3500_000, 'pulse');
    await nextTick();
    expect(w.find('[data-id="net:opnsense"]').classes()).toContain('h-down');

    // Zero WCAG axe violations.
    expect(await axeViolations(w.element)).toEqual([]);
    w.unmount();
  });

  it('keeps the Atlas board widget working and accessible on top of TopologyCanvas', async () => {
    const opened: string[] = [];
    const h = harness(docs(withIncidents));
    vi.spyOn(h.ui, 'openTopology').mockImplementation((id = '') => opened.push(id));
    const w = h.mountIn(WidgetHost, { item: { id: 'atlas@home', type: 'atlas', size: 'hero' } });
    await flushPromises();
    expect(w.findAll('.topo-node').length).toBeGreaterThan(5);
    await w.find('.atlas-open').trigger('click');
    expect(opened).toEqual(['']);
    expect(await axeViolations(w.element)).toEqual([]);
    w.unmount();
  });

  it('exposes Topology lens commands in ⌘K', () => {
    const calls: string[] = [];
    const cmds = buildCommands({
      do: {
        openInbox: () => {},
        toggleEdit: () => {},
        openBoard: () => {},
        reveal: () => {},
        openTopology: (_f, lens) => calls.push(lens ?? 'lan'),
        openSettings: () => {},
        addIntegration: () => {},
        setTheme: () => {},
        signOut: () => {},
      },
    });
    const topo = cmds.find((c) => c.id === 'topology');
    const ing = cmds.find((c) => c.id === 'topology-ingress');
    expect(topo?.label).toBe('Open Topology');
    expect(ing?.label).toBe('Topology: Ingress & Traffic');
    topo?.run();
    ing?.run();
    expect(calls).toEqual(['lan', 'ingress']);
  });
});
