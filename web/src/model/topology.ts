/**
 * Network Topology: a deterministic, pure model of the home network across
 * three lenses (LAN & Physical, Ingress & Traffic, Subnets & Zones), plus
 * end-to-end path tracing, cause highlighting, and blast-radius simulation.
 *
 * Pure over the live Home Graph and Metrics documents: the same inputs always
 * produce identical coordinates regardless of key order, so snapshot tests pin
 * every lens. Zero external graph libraries.
 */
import { attr, label, value, worstHealth } from './graph';
import type { CauseStep, GraphDoc, HealthStatus, MetricsDoc, Resource } from './types';

export type TopologyLens = 'lan' | 'ingress' | 'subnets';
export type TopologyFilter = 'all' | 'issues' | 'exposed';
export type NodeRole =
  | 'wan'
  | 'tunnel'
  | 'router'
  | 'dns'
  | 'switch'
  | 'ap'
  | 'proxy'
  | 'host'
  | 'guest'
  | 'engine'
  | 'container'
  | 'app'
  | 'route'
  | 'camera'
  | 'ups'
  | 'storage'
  | 'backup'
  | 'group';

export type EdgeStyle = 'uplink' | 'compute' | 'route' | 'tunnel' | 'dependency' | 'storage';

export const LENSES: readonly { id: TopologyLens; name: string; key: string; about: string }[] = [
  { id: 'lan', name: 'LAN & Physical', key: '1', about: 'WAN, router, switches, APs, hosts, guests and workloads' },
  { id: 'ingress', name: 'Ingress & Traffic', key: '2', about: 'Tunnels, reverse proxies, routes, published ports and dependencies' },
  { id: 'subnets', name: 'Subnets & Zones', key: '3', about: 'Grouped by IPv4 /24 LAN, Tailscale overlay and Docker networks' },
];

export const KIND_WORDS: Record<string, string> = {
  wan: 'WAN',
  tunnel: 'tunnel',
  router: 'router',
  network: 'network',
  switch: 'switch',
  access_point: 'access point',
  network_device: 'network device',
  cluster: 'cluster',
  host: 'host',
  vm: 'VM',
  lxc: 'LXC',
  engine: 'Docker engine',
  stack: 'stack',
  container: 'container',
  app: 'service',
  route: 'route',
  camera: 'camera',
  ups: 'UPS',
  array: 'array',
  pool: 'pool',
  storage: 'storage',
  share: 'share',
  disk: 'disk',
  backup_job: 'backup job',
  backup_target: 'backups',
  group: 'group',
};

const PLURALS: Record<string, string> = {
  container: 'containers',
  route: 'routes',
  app: 'services',
  vm: 'VMs',
  lxc: 'LXCs',
  host: 'hosts',
  camera: 'cameras',
  disk: 'disks',
  share: 'shares',
  backup_job: 'backup jobs',
};

export const FOLD = 8;
export const NODE_W = 208;
export const NODE_H = 68;
export const SLOT_W = 236;
export const ROW_H = 118;
export const PAD = 44;
export const BAND_GAP = 64;
const ASPECT = 1.75;

const DNS_TYPES = new Set(['adguard', 'pihole', 'technitium']);
const PROXY_TYPES = new Set(['traefik', 'caddy', 'npm']);
const STORAGE_KINDS = new Set(['array', 'pool', 'storage', 'share', 'disk', 'backup_job', 'backup_target']);

export interface TopologyNode {
  id: string;
  kind: string;
  role: NodeRole;
  label: string;
  x: number;
  y: number;
  row: number;
  health: HealthStatus;
  reason?: string;
  state?: string;
  parent?: string;
  children: string[];
  folded?: string[];
  ip?: string;
  ips: string[];
  tailscaleIp?: string;
  mac?: string;
  subnet?: string;
  ports: string[];
  url?: string;
  tls?: boolean;
  auth?: string;
  model?: string;
  platform?: string;
  runsOnHost?: string;
  subtitle?: string;
  stats: string[];
  metricKeys: string[];
  searchText: string;
  /** True when the node has an incoming route or published host port. */
  exposed: boolean;
}

export interface TopologyEdge {
  key: string;
  from: string;
  to: string;
  type: string;
  style: EdgeStyle;
  label?: string;
  active?: boolean;
}

export interface TopologyZone {
  id: string;
  label: string;
  kind: 'cluster' | 'subnet' | 'overlay' | 'docker';
  x: number;
  y: number;
  w: number;
  h: number;
  count: number;
}

export interface Topology {
  lens: TopologyLens;
  nodes: Map<string, TopologyNode>;
  order: string[];
  roots: string[];
  edges: TopologyEdge[];
  zones: TopologyZone[];
  subnets: string[];
  width: number;
  height: number;
  foldedInto: Map<string, string>;
  primaryOf: Map<string, string>;
  issueCount: number;
  exposedCount: number;
}

export interface TopologyOptions {
  lens?: TopologyLens;
  includeStorage?: boolean;
  filter?: TopologyFilter;
  subnet?: string;
  query?: string;
  expanded?: ReadonlySet<string>;
  fold?: number;
  /** Optional historical health override from PulseStrip time scrubbing. */
  healthAt?: (id: string) => HealthStatus | undefined;
}

interface CleanRel {
  from: string;
  to: string;
  type: string;
}

const OK = (h: HealthStatus) => h === 'ok' || h === 'unknown';
const byLabel = (a: { label: string; id: string }, b: { label: string; id: string }) =>
  a.label.localeCompare(b.label) || a.id.localeCompare(b.id);

/** Returns an IPv4 /24 prefix ("10.20.30.0/24") for private/CGNAT addresses. */
export function subnetOfIP(ip: string | undefined): string | undefined {
  if (!ip) return undefined;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.trim());
  if (!m) return undefined;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return undefined;
  if (a === 127 || a === 0 || (a === 169 && b === 254)) return undefined;
  if (a === 100 && b >= 64 && b <= 127) return '100.64.0.0/10';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return `${a}.${b}.${c}.0/24`;
  }
  return undefined;
}

function normName(s: string): string {
  return s.toLowerCase().replace(/\..*$/, '').replace(/[^a-z0-9]+/g, '');
}

function shortPort(binding: string): string {
  const left = binding.split('->')[0] ?? binding;
  const colon = left.lastIndexOf(':');
  const p = colon >= 0 ? left.slice(colon + 1) : left;
  return p ? `:${p.replace(/\/.*$/, '')}` : '';
}

function hostFromUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const u = new URL(raw);
    return u.hostname + (u.pathname && u.pathname !== '/' ? u.pathname : '');
  } catch {
    return undefined;
  }
}

function fmtNum(v: number, dec = 0): string {
  return dec ? v.toFixed(dec) : String(Math.round(v));
}

function roleOf(r: Resource): NodeRole {
  const typ = attr<string>(r, 'type') ?? '';
  switch (r.kind) {
    case 'wan':
      return 'wan';
    case 'tunnel':
      return 'tunnel';
    case 'router':
    case 'network':
      return 'router';
    case 'switch':
    case 'network_device':
      return 'switch';
    case 'access_point':
      return 'ap';
    case 'host':
      return typ === 'tailscale.device' ? 'tunnel' : 'host';
    case 'vm':
    case 'lxc':
      return 'guest';
    case 'engine':
      return 'engine';
    case 'container':
      return 'container';
    case 'route':
      return 'route';
    case 'camera':
      return 'camera';
    case 'ups':
      return 'ups';
    case 'array':
    case 'pool':
    case 'storage':
    case 'share':
    case 'disk':
      return 'storage';
    case 'backup_job':
    case 'backup_target':
      return 'backup';
    case 'app':
      if (DNS_TYPES.has(typ)) return 'dns';
      if (PROXY_TYPES.has(typ)) return 'proxy';
      if (typ === 'tailscale' || typ === 'cloudflaretunnel') return 'tunnel';
      return 'app';
    default:
      return 'app';
  }
}

function lanRowOf(role: NodeRole, kind: string): number {
  switch (role) {
    case 'wan':
    case 'tunnel':
      return 0;
    case 'router':
    case 'dns':
      return 1;
    case 'switch':
      return 2;
    case 'ap':
    case 'host':
    case 'camera':
    case 'ups':
      return 3;
    case 'guest':
      return 4;
    case 'storage':
      return kind === 'share' || kind === 'disk' ? 5 : 4;
    case 'engine':
      return 5;
    case 'backup':
      return kind === 'backup_target' ? 6 : 5;
    case 'container':
      return 6;
    case 'proxy':
    case 'app':
      return 7;
    case 'route':
      return 8;
    default:
      return 7;
  }
}

function edgeStyleOf(type: string, fromRole: NodeRole, toRole: NodeRole): EdgeStyle {
  if (type === 'depends_on') return 'dependency';
  if (type === 'routes_to') return 'route';
  if (type === 'provides_network_for') return 'uplink';
  if (type === 'stores_on' || type === 'backed_up_by') return 'storage';
  if (fromRole === 'tunnel' || toRole === 'tunnel' || fromRole === 'wan' || toRole === 'wan') return 'tunnel';
  if (fromRole === 'storage' || toRole === 'storage' || fromRole === 'backup' || toRole === 'backup') return 'storage';
  if (fromRole === 'route' || toRole === 'route') return 'route';
  return 'compute';
}

function resolvePrimaries(g: GraphDoc): {
  primary: (id: string) => string;
  alias: Set<string>;
  primaryOf: Map<string, string>;
  members: Map<string, Resource[]>;
  rels: CleanRel[];
} {
  const sameAs = new Map<string, string>();
  for (const r of Object.values(g.relations)) {
    if (r.type === 'same_as' && !(sameAs.get(r.from)! <= r.to)) sameAs.set(r.from, r.to);
  }
  const primary = (id: string): string => {
    const seen = new Set<string>();
    while (sameAs.has(id) && !seen.has(id)) {
      seen.add(id);
      id = sameAs.get(id)!;
    }
    return id;
  };
  const alias = new Set(sameAs.keys());
  const primaryOf = new Map<string, string>();
  for (const a of alias) primaryOf.set(a, primary(a));
  const members = new Map<string, Resource[]>();
  for (const a of [...alias].sort()) {
    const p = primary(a);
    if (g.resources[a] && p !== a) members.set(p, [...(members.get(p) ?? []), g.resources[a]]);
  }
  const rels: CleanRel[] = [];
  const seen = new Set<string>();
  for (const r of Object.values(g.relations)) {
    if (r.type === 'same_as') continue;
    const from = primary(r.from);
    const to = primary(r.to);
    const key = `${from} ${r.type} ${to}`;
    if (from === to || seen.has(key) || !g.resources[from] || !g.resources[to]) continue;
    seen.add(key);
    rels.push({ from, to, type: r.type });
  }
  rels.sort((a, b) => a.from.localeCompare(b.from) || a.type.localeCompare(b.type) || a.to.localeCompare(b.to));
  return { primary, alias, primaryOf, members, rels };
}

/** Build a rich node from a primary resource, its same_as members, and live metrics. */
function makeNode(
  g: GraphDoc,
  m: MetricsDoc | undefined,
  id: string,
  allMembers: Resource[],
  rels: CleanRel[],
  tailscalePair: Map<string, Resource>,
  healthAt?: (id: string) => HealthStatus | undefined,
): TopologyNode {
  const r = g.resources[id]!;
  const pairedTs = tailscalePair.get(id);
  const group = pairedTs ? [...allMembers, pairedTs] : allMembers;
  const h = worstHealth(group);
  const health = healthAt?.(id) ?? h.status;
  const role = roleOf(r);

  const ipSet = new Set<string>();
  let primaryIp: string | undefined;
  let tailscaleIp: string | undefined;
  let mac: string | undefined;
  let model: string | undefined;
  let platform: string | undefined;
  let url: string | undefined;
  let tls: boolean | undefined;
  let auth: string | undefined;
  const portSet = new Set<string>();
  let dockerNet: string | undefined;
  let declaredLan: string | undefined;

  for (const item of group) {
    const ip = attr<string>(item, 'ip');
    if (ip) {
      ipSet.add(ip);
      if (!primaryIp) primaryIp = ip;
    }
    const tsIp = attr<string>(item, 'tailscale_ip');
    if (tsIp) {
      ipSet.add(tsIp);
      if (!tailscaleIp) tailscaleIp = tsIp;
      if (!primaryIp) primaryIp = tsIp;
    }
    const ips = attr<string[]>(item, 'ips');
    if (Array.isArray(ips)) {
      for (const x of ips) {
        if (typeof x === 'string' && x) {
          ipSet.add(x);
          if (!primaryIp) primaryIp = x;
        }
      }
    }
    if (!mac) mac = attr<string>(item, 'mac');
    if (!model) model = attr<string>(item, 'model');
    if (!platform) platform = attr<string>(item, 'platform') ?? attr<string>(item, 'type');
    if (!url) url = attr<string>(item, 'url');
    if (tls === undefined && typeof item.attrs?.['tls'] === 'boolean') tls = item.attrs['tls'] as boolean;
    if (!auth) auth = attr<string>(item, 'auth');
    if (!declaredLan) declaredLan = attr<string>(item, 'lan');

    const pub = attr<string[]>(item, 'published');
    if (Array.isArray(pub)) {
      for (const b of pub) {
        const sp = shortPort(String(b));
        if (sp) portSet.add(sp);
      }
    }
    const nets = attr<string[]>(item, 'networks');
    if (!dockerNet && Array.isArray(nets) && nets.length) {
      dockerNet = nets.find((n) => n !== 'bridge' && n !== 'host') ?? nets[0];
    }
  }

  const ips = [...ipSet];
  const ports = [...portSet].sort();
  const subnet = declaredLan || subnetOfIP(primaryIp) || (tailscaleIp ? '100.64.0.0/10' : undefined) || (dockerNet ? `docker:${dockerNet}` : undefined);

  // Detect if a router is virtualized on a host (e.g. OPNsense VM on wren).
  let runsOnHost: string | undefined;
  if (r.kind === 'router') {
    const guest = rels.find((rel) => rel.from === id && rel.type === 'runs_on')?.to;
    const host = guest ? rels.find((rel) => rel.from === guest && rel.type === 'runs_on')?.to ?? guest : undefined;
    if (host && g.resources[host]) runsOnHost = label(g.resources[host]);
  }

  // Live telemetry chips and sparkline keys.
  const stats: string[] = [];
  const metricKeys: string[] = [];
  const readM = (key: string) => value(m, id, key);

  if (r.kind === 'wan') {
    const rx = readM('rx.mbps');
    const tx = readM('tx.mbps');
    const lat = readM('latency.ms');
    if (rx !== null || tx !== null) {
      stats.push(`↓${rx !== null ? fmtNum(rx, 1) : '—'} ↑${tx !== null ? fmtNum(tx, 1) : '—'} Mb/s`);
      metricKeys.push('rx.mbps', 'tx.mbps');
    }
    if (lat !== null) stats.push(`${fmtNum(lat)} ms`);
  } else if (r.kind === 'tunnel') {
    const conns = attr<number>(r, 'connections');
    const colos = attr<string[]>(r, 'colos');
    if (typeof conns === 'number') stats.push(`${conns} conn`);
    if (Array.isArray(colos) && colos.length) stats.push(colos.slice(0, 2).join(', '));
  } else if (r.kind === 'router' || r.kind === 'host' || r.kind === 'vm' || r.kind === 'lxc') {
    const cpu = readM('cpu.pct');
    const mem = readM('mem.pct');
    if (cpu !== null) {
      stats.push(`CPU ${fmtNum(cpu)}%`);
      metricKeys.push('cpu.pct');
    }
    if (mem !== null) stats.push(`Mem ${fmtNum(mem)}%`);
    if (runsOnHost && stats.length < 2) stats.push(`on ${runsOnHost}`);
  } else if (r.kind === 'switch' || r.kind === 'access_point') {
    const clients = readM('clients.count');
    if (clients !== null) stats.push(`${fmtNum(clients)} clients`);
    if (attr<boolean>(r, 'upgradable')) stats.push('update');
  } else if (role === 'dns') {
    const q = readM('queries.24h');
    const blk = readM('blocked.pct');
    if (q !== null) stats.push(`${q >= 1000 ? `${(q / 1000).toFixed(1)}k` : fmtNum(q)} q/24h`);
    if (blk !== null) stats.push(`${fmtNum(blk)}% blk`);
  } else if (role === 'proxy') {
    const routers = attr<number>(r, 'routers');
    if (typeof routers === 'number') stats.push(`${routers} routes`);
  } else if (r.kind === 'route') {
    if (tls) stats.push('TLS');
    if (auth) stats.push(auth);
    const up = attr<string>(r, 'upstream_addr');
    if (up && stats.length < 2) stats.push(up);
  } else if (r.kind === 'app') {
    const ms = readM('http.ms');
    if (ms !== null) stats.push(`${fmtNum(ms)} ms`);
  } else if (r.kind === 'container') {
    if (ports.length) stats.push(ports.slice(0, 2).join(' '));
    else if (dockerNet) stats.push(dockerNet);
  } else if (r.kind === 'network') {
    const total = readM('clients.count');
    if (total !== null) stats.push(`${fmtNum(total)} clients`);
  } else if (r.kind === 'ups') {
    const load = readM('load.pct');
    const batt = readM('battery.pct');
    if (batt !== null) stats.push(`Batt ${fmtNum(batt)}%`);
    if (load !== null) stats.push(`Load ${fmtNum(load)}%`);
  }

  const isp = attr<string>(r, 'isp');
  const iface = attr<string>(r, 'interface');
  const stoppedNote = r.state === 'stopped' || r.state === 'exited' || r.state === 'offline' ? r.state : undefined;
  const subtitle =
    r.kind === 'route'
      ? hostFromUrl(url) ?? attr<string>(r, 'upstream_addr')
      : r.kind === 'wan'
        ? isp || iface || platform
        : primaryIp || (r.kind === 'app' ? hostFromUrl(url) : undefined) || model || stoppedNote || (runsOnHost ? `on ${runsOnHost}` : undefined);

  const hasIncomingRoute = rels.some((rel) => rel.to === id && rel.type === 'routes_to');
  const exposed = r.kind === 'route' || r.kind === 'tunnel' || hasIncomingRoute || ports.length > 0;

  const lbl = label(r);
  const searchParts = [
    lbl,
    r.id,
    r.kind,
    KIND_WORDS[r.kind] ?? '',
    ...ips,
    mac ?? '',
    ...ports,
    url ?? '',
    attr<string>(r, 'upstream_addr') ?? '',
    subnet ?? '',
    model ?? '',
    platform ?? '',
    isp ?? '',
  ];

  const node: TopologyNode = {
    id,
    kind: r.kind,
    role,
    label: lbl,
    x: 0,
    y: 0,
    row: lanRowOf(role, r.kind),
    health,
    children: [],
    ips,
    ports,
    stats,
    metricKeys,
    searchText: searchParts.join(' ').toLowerCase(),
    exposed,
  };
  if (h.reason) node.reason = h.reason;
  if (r.state) node.state = r.state;
  if (primaryIp) node.ip = primaryIp;
  if (tailscaleIp) node.tailscaleIp = tailscaleIp;
  if (mac) node.mac = mac;
  if (subnet) node.subnet = subnet;
  if (url) node.url = url;
  if (tls !== undefined) node.tls = tls;
  if (auth) node.auth = auth;
  if (model) node.model = model;
  if (platform) node.platform = platform;
  if (runsOnHost) node.runsOnHost = runsOnHost;
  if (subtitle) node.subtitle = subtitle;
  return node;
}

/** Build the Topology for g with the chosen lens, filters and folds. */
export function buildTopology(g: GraphDoc | undefined, m?: MetricsDoc | undefined, opts: TopologyOptions = {}): Topology {
  const lens: TopologyLens = opts.lens ?? 'lan';
  const fold = opts.fold ?? FOLD;
  const includeStorage = opts.includeStorage === true;
  const filter: TopologyFilter = opts.filter ?? 'all';
  const query = (opts.query ?? '').trim().toLowerCase();
  const subnetFilter = (opts.subnet ?? '').trim();

  const nodes = new Map<string, TopologyNode>();
  const foldedInto = new Map<string, string>();
  const empty: Topology = {
    lens,
    nodes,
    order: [],
    roots: [],
    edges: [],
    zones: [],
    subnets: [],
    width: PAD * 2,
    height: PAD * 2,
    foldedInto,
    primaryOf: new Map(),
    issueCount: 0,
    exposedCount: 0,
  };
  if (!g) return empty;

  const { alias, primaryOf, members, rels } = resolvePrimaries(g);

  // Pair tailscale.device resources to a unique LAN host/vm/lxc with the same normalized hostname.
  const lanByName = new Map<string, string[]>();
  for (const r of Object.values(g.resources)) {
    if (alias.has(r.id)) continue;
    if ((r.kind === 'host' || r.kind === 'vm' || r.kind === 'lxc') && attr<string>(r, 'type') !== 'tailscale.device') {
      const k = normName(label(r));
      if (k) lanByName.set(k, [...(lanByName.get(k) ?? []), r.id]);
    }
  }
  const tailscalePair = new Map<string, Resource>();
  const absorbedTailscale = new Set<string>();
  for (const r of Object.values(g.resources)) {
    if (alias.has(r.id) || attr<string>(r, 'type') !== 'tailscale.device') continue;
    const k = normName(label(r));
    const hits = k ? lanByName.get(k) : undefined;
    if (hits && hits.length === 1) {
      const targetId = hits[0]!;
      tailscalePair.set(targetId, r);
      absorbedTailscale.add(r.id);
      primaryOf.set(r.id, targetId);
    }
  }

  // Decide which primaries are eligible for this lens.
  const hasGateway = Object.values(g.resources).some((r) => !alias.has(r.id) && r.kind === 'router');
  const includedKind = (r: Resource): boolean => {
    if (alias.has(r.id) || absorbedTailscale.has(r.id)) return false;
    if (r.kind === 'integration' || r.kind === 'check' || r.kind === 'calendar' || r.kind === 'weather' || r.kind === 'media_request' || r.kind === 'service' || r.kind === 'cluster' || r.kind === 'node' || r.kind === 'stack' || r.kind === 'snapshot_task') {
      return false;
    }
    if (r.kind === 'network' && hasGateway) return false;
    if (STORAGE_KINDS.has(r.kind)) return includeStorage && lens === 'lan';
    return true;
  };

  const allNodes = new Map<string, TopologyNode>();
  for (const r of Object.values(g.resources)) {
    if (!includedKind(r)) continue;
    const n = makeNode(g, m, r.id, [r, ...(members.get(r.id) ?? [])], rels, tailscalePair, opts.healthAt);
    allNodes.set(r.id, n);
  }

  // Inherit host/parent LAN subnet for workloads without their own IP (containers, apps, routes).
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const rel of rels) {
      if (rel.type === 'runs_on' || rel.type === 'part_of' || rel.type === 'routes_to') {
        const child = allNodes.get(rel.from);
        const parent = allNodes.get(rel.to);
        if (child && parent?.subnet && !child.subnet) {
          child.subnet = parent.subnet;
          changed = true;
        }
      } else if (rel.type === 'provides_network_for') {
        const parent = allNodes.get(rel.from);
        const child = allNodes.get(rel.to);
        if (child && parent?.subnet && !child.subnet) {
          child.subnet = parent.subnet;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  // Collect global counts & available subnets before filtering.
  const subnetSet = new Set<string>();
  let issueCount = 0;
  let exposedCount = 0;
  for (const n of allNodes.values()) {
    if (!OK(n.health)) issueCount++;
    if (n.exposed) exposedCount++;
    if (n.subnet) subnetSet.add(n.subnet);
  }
  const subnets = [...subnetSet].sort();

  // Select nodes belonging to the active lens.
  const keep = new Set<string>();
  if (lens === 'ingress') {
    for (const n of allNodes.values()) {
      if (n.role === 'wan' || n.role === 'tunnel' || n.role === 'router' || n.role === 'dns' || n.role === 'proxy' || n.role === 'route') {
        keep.add(n.id);
      }
    }
    // Pull in targets of routes_to and their apps + 1-hop depends_on.
    for (const rel of rels) {
      if (rel.type === 'routes_to' && allNodes.has(rel.from) && allNodes.has(rel.to)) {
        keep.add(rel.from);
        keep.add(rel.to);
      }
    }
    for (const rel of rels) {
      if (rel.type === 'runs_on' && keep.has(rel.to) && allNodes.get(rel.from)?.kind === 'app') {
        keep.add(rel.from);
      }
      if (rel.type === 'runs_on' && keep.has(rel.from) && allNodes.has(rel.to)) {
        const toKind = allNodes.get(rel.to)!.kind;
        if (toKind === 'container' || toKind === 'vm' || toKind === 'lxc') keep.add(rel.to);
      }
    }
    for (const rel of rels) {
      if (rel.type === 'depends_on' && keep.has(rel.from) && allNodes.has(rel.to)) {
        keep.add(rel.to);
      }
    }
  } else {
    for (const id of allNodes.keys()) keep.add(id);
  }

  // Apply filter chips / subnet / search query, preserving ancestors so matched nodes stay contextual.
  const matchesFilter = (n: TopologyNode): boolean => {
    if (filter === 'issues' && OK(n.health)) return false;
    if (filter === 'exposed' && !n.exposed) return false;
    if (subnetFilter && n.subnet !== subnetFilter) return false;
    if (query && !n.searchText.includes(query)) return false;
    return true;
  };
  const filtering = filter !== 'all' || subnetFilter !== '' || query !== '';
  const matched = new Set<string>();
  for (const id of keep) {
    const n = allNodes.get(id)!;
    if (!filtering || matchesFilter(n)) matched.add(id);
  }
  for (const id of matched) nodes.set(id, allNodes.get(id)!);

  if (lens === 'subnets') {
    return layoutSubnets(nodes, rels, subnets, foldedInto, primaryOf, issueCount, exposedCount);
  }

  // Assign rows per lens.
  if (lens === 'ingress') {
    for (const n of nodes.values()) {
      switch (n.role) {
        case 'wan':
        case 'tunnel':
          n.row = 0;
          break;
        case 'router':
        case 'dns':
        case 'proxy':
          n.row = 1;
          break;
        case 'route':
          n.row = 2;
          break;
        case 'container':
        case 'guest':
        case 'host':
          n.row = 3;
          break;
        case 'app':
          n.row = rels.some((rel) => rel.type === 'depends_on' && rel.to === n.id && !rels.some((r2) => r2.type === 'routes_to' && r2.to === n.id)) ? 5 : 4;
          break;
        default:
          n.row = 4;
      }
    }
  } else {
    // LAN lens: bump downstream switches below upstream switches when chained.
    for (let pass = 0; pass < 3; pass++) {
      for (const rel of rels) {
        if (rel.type !== 'provides_network_for') continue;
        const p = nodes.get(rel.from);
        const c = nodes.get(rel.to);
        if (p && c && p.role === 'switch' && c.role === 'switch' && c.row <= p.row) {
          c.row = p.row + 1;
        }
      }
    }
  }

  // Build parent pointers (always from a strictly smaller row to avoid cycles).
  const parentOf = new Map<string, string>();
  const setParent = (child: string, parent: string) => {
    const c = nodes.get(child);
    const p = nodes.get(parent);
    if (!c || !p || parentOf.has(child) || p.row >= c.row) return;
    parentOf.set(child, parent);
  };

  if (lens === 'lan') {
    // 1. WAN above router: router hangs under its WAN if one is part_of it.
    for (const rel of rels) {
      if (rel.type === 'part_of' && nodes.get(rel.from)?.kind === 'wan' && nodes.get(rel.to)?.kind === 'router') {
        setParent(rel.to, rel.from);
      }
    }
    // 2. Physical network uplinks: upstream provides_network_for downstream.
    for (const rel of rels) {
      if (rel.type === 'provides_network_for') setParent(rel.to, rel.from);
    }
    // 3. Router depends_on DNS: place core DNS beside/under router.
    for (const rel of rels) {
      if (rel.type === 'depends_on' && nodes.get(rel.from)?.role === 'router' && nodes.get(rel.to)?.role === 'dns') {
        const dns = nodes.get(rel.to)!;
        if (dns.row <= nodes.get(rel.from)!.row) dns.row = nodes.get(rel.from)!.row + 1;
        setParent(rel.to, rel.from);
      }
    }
    // 4. Compute & storage containment: runs_on, part_of, stores_on.
    for (const relType of ['runs_on', 'part_of', 'stores_on'] as const) {
      for (const rel of rels) {
        if (rel.type === relType && nodes.get(rel.from)?.kind !== 'route') setParent(rel.from, rel.to);
      }
    }
    // 5. Routes hang under what they route to, else their proxy.
    for (const relType of ['routes_to', 'part_of'] as const) {
      for (const rel of rels) {
        if (rel.type === relType && nodes.get(rel.from)?.kind === 'route') setParent(rel.from, rel.to);
      }
    }
    // 6. Backup jobs under what they back up.
    for (const rel of rels) {
      if (rel.type === 'backed_up_by') setParent(rel.to, rel.from);
    }
  } else {
    // Ingress lens hierarchy: WAN -> router -> proxy -> route -> container/app -> depends_on.
    for (const rel of rels) {
      if (rel.type === 'part_of' && nodes.get(rel.from)?.kind === 'wan' && nodes.get(rel.to)?.kind === 'router') {
        setParent(rel.to, rel.from);
      }
      if (rel.type === 'part_of' && nodes.get(rel.from)?.kind === 'route' && nodes.get(rel.to)?.role === 'proxy') {
        setParent(rel.from, rel.to);
      }
      if (rel.type === 'part_of' && nodes.get(rel.from)?.kind === 'tunnel' && nodes.get(rel.to)?.role === 'tunnel') {
        setParent(rel.to, rel.from);
      }
    }
    for (const rel of rels) {
      if (rel.type === 'routes_to') setParent(rel.to, rel.from);
    }
    for (const rel of rels) {
      if (rel.type === 'runs_on') setParent(rel.from, rel.to);
    }
    for (const rel of rels) {
      if (rel.type === 'depends_on') setParent(rel.to, rel.from);
    }
  }

  // Fold healthy leaf subtrees above FOLD per parent (never fold when actively searching).
  if (!query) {
    const childrenOf = new Map<string, string[]>();
    for (const [child, parent] of parentOf) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), child]);
    const subtree = (id: string): string[] => [id, ...(childrenOf.get(id) ?? []).flatMap(subtree)];
    const parents = [...childrenOf.keys()].sort((a, b) => nodes.get(a)!.row - nodes.get(b)!.row || a.localeCompare(b));

    const foldableKind = (kind: string) => kind === 'container' || kind === 'route' || kind === 'camera' || kind === 'disk' || kind === 'share';
    for (const parent of parents) {
      const kids = (childrenOf.get(parent) ?? []).filter((c) => nodes.has(c)).sort();
      if (!nodes.has(parent) || opts.expanded?.has(parent) || kids.length <= fold) continue;
      const quiet = kids.filter((c) => foldableKind(nodes.get(c)!.kind) && subtree(c).every((id) => OK(nodes.get(id)!.health)));
      if (quiet.length < 2) continue;
      const gid = `group:${parent}`;
      const foldedMembers = quiet.flatMap(subtree).sort();
      const kinds = new Set(quiet.map((c) => nodes.get(c)!.kind));
      const kind = kinds.size === 1 ? [...kinds][0]! : '';
      const row = Math.min(...quiet.map((c) => nodes.get(c)!.row));
      let portCount = 0;
      for (const id of foldedMembers) {
        portCount += nodes.get(id)?.ports.length ?? 0;
        nodes.delete(id);
        parentOf.delete(id);
        foldedInto.set(id, gid);
      }
      const what = PLURALS[kind];
      const lbl = what ? `${quiet.length} more ${what}` : `${quiet.length} more`;
      nodes.set(gid, {
        id: gid,
        kind: 'group',
        role: 'group',
        label: lbl,
        x: 0,
        y: 0,
        row,
        health: 'ok',
        children: [],
        folded: foldedMembers,
        ips: [],
        ports: [],
        subtitle: portCount ? `${portCount} published ports` : 'click to expand',
        stats: ['folded'],
        metricKeys: [],
        searchText: lbl.toLowerCase(),
        exposed: portCount > 0,
      });
      parentOf.set(gid, parent);
    }
  }

  // Assemble forest & deterministic tidy tree layout in screen-proportioned bands.
  for (const [c, p] of parentOf) {
    if (nodes.has(c) && nodes.has(p)) nodes.get(c)!.parent = p;
  }
  for (const n of nodes.values()) {
    if (n.parent) nodes.get(n.parent)!.children.push(n.id);
  }
  const sortIds = (ids: string[]) => ids.sort((a, b) => nodes.get(a)!.row - nodes.get(b)!.row || byLabel(nodes.get(a)!, nodes.get(b)!));
  for (const n of nodes.values()) sortIds(n.children);
  const roots = sortIds([...nodes.values()].filter((n) => !n.parent).map((n) => n.id));
  roots.sort((a, b) => Number(nodes.get(b)!.children.length > 0) - Number(nodes.get(a)!.children.length > 0));

  const widthMap = new Map<string, number>();
  const measure = (id: string): number => {
    const kids = nodes.get(id)!.children;
    const w = kids.length ? kids.reduce((s, k) => s + measure(k), 0) : 1;
    widthMap.set(id, w);
    return w;
  };
  const rowsUnder = (id: string): number[] => [nodes.get(id)!.row, ...nodes.get(id)!.children.flatMap(rowsUnder)];
  for (const r of roots) measure(r);

  const total = roots.reduce((s, r) => s + widthMap.get(r)!, 0);
  const allRows = Math.max(1, new Set([...nodes.values()].map((n) => n.row)).size);
  const target = Math.max(1, ...roots.map((r) => widthMap.get(r)!), Math.ceil(Math.sqrt((ASPECT * total * allRows * ROW_H) / SLOT_W)));
  const bands: string[][] = [];
  let used = Infinity;
  for (const r of roots) {
    const w = widthMap.get(r)!;
    if (used + w > target) {
      bands.push([]);
      used = 0;
    }
    bands.at(-1)!.push(r);
    used += w;
  }

  const order: string[] = [];
  let top = 0;
  let widest = 1;
  for (const band of bands) {
    const rows = [...new Set(band.flatMap(rowsUnder))].sort((a, b) => a - b);
    const rowIndex = new Map(rows.map((r, i) => [r, i]));
    const place = (id: string, left: number) => {
      const n = nodes.get(id)!;
      order.push(id);
      n.x = PAD + (left + widthMap.get(id)! / 2) * SLOT_W;
      n.y = PAD + top + (rowIndex.get(n.row)! + 0.5) * ROW_H;
      let at = left;
      for (const k of n.children) {
        place(k, at);
        at += widthMap.get(k)!;
      }
    };
    let left = 0;
    for (const r of band) {
      place(r, left);
      left += widthMap.get(r)!;
    }
    widest = Math.max(widest, left);
    top += rows.length * ROW_H + BAND_GAP;
  }
  const height = Math.max(ROW_H, top - (bands.length ? BAND_GAP : 0));

  // Cluster hulls around PVE cluster member hosts in LAN lens.
  const zones: TopologyZone[] = [];
  if (lens === 'lan') {
    const byCluster = new Map<string, TopologyNode[]>();
    for (const n of nodes.values()) {
      const cl = attr<string>(g.resources[n.id], 'cluster');
      if (cl && n.kind === 'host') byCluster.set(cl, [...(byCluster.get(cl) ?? []), n]);
    }
    for (const [cl, list] of [...byCluster.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (list.length < 2) continue;
      const minX = Math.min(...list.map((n) => n.x)) - NODE_W / 2 - 14;
      const maxX = Math.max(...list.map((n) => n.x)) + NODE_W / 2 + 14;
      const minY = Math.min(...list.map((n) => n.y)) - NODE_H / 2 - 24;
      const maxY = Math.max(...list.map((n) => n.y)) + NODE_H / 2 + 14;
      zones.push({ id: `cluster:${cl}`, label: `${cl} cluster`, kind: 'cluster', x: minX, y: minY, w: maxX - minX, h: maxY - minY, count: list.length });
    }
  }

  const edges = buildEdges(nodes, foldedInto, rels, g);
  return {
    lens,
    nodes,
    order,
    roots,
    edges,
    zones,
    subnets,
    width: PAD * 2 + widest * SLOT_W,
    height: PAD * 2 + height,
    foldedInto,
    primaryOf,
    issueCount,
    exposedCount,
  };
}

/** Subnets & Zones lens: spatial zone cards grouping resources by CIDR/overlay/Docker network. */
function layoutSubnets(
  nodes: Map<string, TopologyNode>,
  rels: CleanRel[],
  subnets: string[],
  foldedInto: Map<string, string>,
  primaryOf: Map<string, string>,
  issueCount: number,
  exposedCount: number,
): Topology {
  const groups = new Map<string, TopologyNode[]>();
  for (const n of nodes.values()) {
    const key = n.subnet || 'Unassigned / Other';
    groups.set(key, [...(groups.get(key) ?? []), n]);
  }
  const zoneKeys = [...groups.keys()].sort((a, b) => {
    const rank = (k: string) => (k.endsWith('/24') ? 0 : k === '100.64.0.0/10' ? 1 : k.startsWith('docker:') ? 2 : 3);
    return rank(a) - rank(b) || a.localeCompare(b);
  });

  const zones: TopologyZone[] = [];
  const order: string[] = [];
  const roots: string[] = [];
  const ZONE_PAD_X = 24;
  const ZONE_PAD_TOP = 40;
  const ZONE_PAD_BOT = 20;
  const ZONE_GAP = 32;
  const MAX_ROW_W = 8 * SLOT_W + ZONE_PAD_X * 2;
  let xCursor = PAD;
  let yCursor = PAD;
  let rowHeight = 0;
  let maxRight = PAD * 2;

  for (const key of zoneKeys) {
    const list = groups.get(key)!.sort((a, b) => a.row - b.row || byLabel(a, b));
    const cols = Math.min(8, Math.max(2, Math.ceil(Math.sqrt(list.length * 2.0))));
    const rows = Math.ceil(list.length / cols);
    const zw = cols * SLOT_W + ZONE_PAD_X * 2 - (SLOT_W - NODE_W);
    const zh = rows * ROW_H + ZONE_PAD_TOP + ZONE_PAD_BOT - (ROW_H - NODE_H);
    const kind: TopologyZone['kind'] = key === '100.64.0.0/10' ? 'overlay' : key.startsWith('docker:') ? 'docker' : 'subnet';
    const zLabel = key === '100.64.0.0/10' ? 'Tailscale · 100.64.0.0/10' : key.startsWith('docker:') ? `Docker · ${key.slice(7)}` : key;

    if (xCursor > PAD && xCursor + zw > MAX_ROW_W) {
      xCursor = PAD;
      yCursor += rowHeight + ZONE_GAP;
      rowHeight = 0;
    }

    zones.push({ id: `zone:${key}`, label: zLabel, kind, x: xCursor, y: yCursor, w: zw, h: zh, count: list.length });
    list.forEach((n, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      n.x = xCursor + ZONE_PAD_X + col * SLOT_W + NODE_W / 2;
      n.y = yCursor + ZONE_PAD_TOP + row * ROW_H + NODE_H / 2;
      n.row = row;
      order.push(n.id);
      roots.push(n.id);
    });
    maxRight = Math.max(maxRight, xCursor + zw + PAD);
    rowHeight = Math.max(rowHeight, zh);
    xCursor += zw + ZONE_GAP;
  }
  const totalHeight = yCursor + rowHeight + PAD;

  const edges = buildEdges(nodes, foldedInto, rels);
  return {
    lens: 'subnets',
    nodes,
    order,
    roots,
    edges,
    zones,
    subnets,
    width: Math.max(PAD * 2 + SLOT_W, maxRight),
    height: Math.max(PAD * 2 + ROW_H, totalHeight),
    foldedInto,
    primaryOf,
    issueCount,
    exposedCount,
  };
}

function buildEdges(
  nodes: Map<string, TopologyNode>,
  foldedInto: Map<string, string>,
  rels: CleanRel[],
  g?: GraphDoc,
): TopologyEdge[] {
  const at = (id: string) => (nodes.has(id) ? id : foldedInto.get(id));
  const edges: TopologyEdge[] = [];
  const seen = new Set<string>();
  for (const rel of rels) {
    const from = at(rel.from);
    const to = at(rel.to);
    if (!from || !to || from === to) continue;
    const key = `${from} ${rel.type} ${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const fn = nodes.get(from)!;
    const tn = nodes.get(to)!;
    const style = edgeStyleOf(rel.type, fn.role, tn.role);
    let edgeLabel: string | undefined;
    if (rel.type === 'routes_to') {
      edgeLabel = attr<string>(g?.resources[rel.from], 'upstream_addr') ?? tn.ports[0];
    } else if (rel.type === 'provides_network_for') {
      edgeLabel = 'uplink';
    } else if (rel.type === 'depends_on') {
      edgeLabel = 'needs';
    }
    const active = style === 'uplink' || style === 'tunnel' || style === 'route';
    const e: TopologyEdge = { key, from, to, type: rel.type, style, active };
    if (edgeLabel) e.label = edgeLabel;
    edges.push(e);
  }
  return edges;
}

/** Where a resource is drawn in topo: itself, its primary, or its fold group. */
export function drawnAt(topo: Topology, id: string): string | undefined {
  const p = topo.primaryOf.get(id) ?? id;
  return topo.nodes.has(p) ? p : topo.foldedInto.get(p);
}

/**
 * Trace the end-to-end network path through `id`: upstream to WAN/router/proxy
 * and downstream to workloads/dependencies.
 */
export function traceNetworkPath(topo: Topology, id: string): { nodes: Set<string>; edges: Set<string> } {
  const start = drawnAt(topo, id);
  const litNodes = new Set<string>();
  const litEdges = new Set<string>();
  if (!start || !topo.nodes.has(start)) return { nodes: litNodes, edges: litEdges };
  litNodes.add(start);

  // Walk upstream via parent chain + incoming provides_network_for / routes_to.
  const upQueue = [start];
  const seenUp = new Set<string>([start]);
  while (upQueue.length) {
    const cur = upQueue.shift()!;
    const p = topo.nodes.get(cur)?.parent;
    if (p && !seenUp.has(p)) {
      seenUp.add(p);
      litNodes.add(p);
      upQueue.push(p);
    }
    for (const e of topo.edges) {
      if ((e.to === cur && (e.type === 'provides_network_for' || e.type === 'routes_to')) || (e.from === cur && (e.type === 'runs_on' || e.type === 'part_of'))) {
        const next = e.from === cur ? e.to : e.from;
        litEdges.add(e.key);
        if (!seenUp.has(next)) {
          seenUp.add(next);
          litNodes.add(next);
          upQueue.push(next);
        }
      }
    }
  }

  // Walk downstream 2 hops along depends_on / routes_to / runs_on / provides_network_for.
  const downQueue: { id: string; depth: number }[] = [{ id: start, depth: 0 }];
  const seenDown = new Set<string>([start]);
  while (downQueue.length) {
    const { id: cur, depth } = downQueue.shift()!;
    if (depth >= 2) continue;
    for (const e of topo.edges) {
      let next: string | undefined;
      if (e.from === cur && (e.type === 'depends_on' || e.type === 'routes_to' || e.type === 'provides_network_for')) {
        next = e.to;
      } else if (e.to === cur && (e.type === 'runs_on' || e.type === 'part_of')) {
        next = e.from;
      }
      if (!next) continue;
      litEdges.add(e.key);
      litNodes.add(next);
      if (!seenDown.has(next)) {
        seenDown.add(next);
        downQueue.push({ id: next, depth: depth + 1 });
      }
    }
  }
  return { nodes: litNodes, edges: litEdges };
}

/**
 * Blast radius of `id` failing, mirroring sim/graph.go's BlastRadius rules:
 * - transitive dependents over runs_on, part_of, depends_on, stores_on
 * - 1-step dependents over backed_up_by, routes_to
 * - transitive forwards over provides_network_for, exposes
 */
export function blastRadius(g: GraphDoc | undefined, topo: Topology, id: string): { nodes: Set<string>; edges: Set<string>; count: number } {
  const litNodes = new Set<string>();
  const litEdges = new Set<string>();
  if (!g) return { nodes: litNodes, edges: litEdges, count: 0 };

  const root = topo.primaryOf.get(id) ?? id;
  const start = drawnAt(topo, root);
  if (start) litNodes.add(start);

  const rels = Object.values(g.relations);
  const visited = new Set<string>([root]);
  const affected = new Set<string>();
  const queue: string[] = [root];

  const markEdge = (from: string, type: string, to: string) => {
    const a = drawnAt(topo, from);
    const b = drawnAt(topo, to);
    if (a) litNodes.add(a);
    if (b) litNodes.add(b);
    if (a && b && a !== b) {
      for (const e of topo.edges) {
        if ((e.from === a && e.to === b && e.type === type) || (e.from === b && e.to === a && e.type === type)) {
          litEdges.add(e.key);
        }
      }
    }
  };

  while (queue.length) {
    const cur = queue.shift()!;
    for (const r of rels) {
      const from = topo.primaryOf.get(r.from) ?? r.from;
      const to = topo.primaryOf.get(r.to) ?? r.to;
      if (from === to) continue;

      // Dependents (incoming): X runs_on/part_of/depends_on/stores_on cur -> X fails.
      if (to === cur && (r.type === 'runs_on' || r.type === 'part_of' || r.type === 'depends_on' || r.type === 'stores_on')) {
        markEdge(from, r.type, to);
        affected.add(from);
        if (!visited.has(from)) {
          visited.add(from);
          queue.push(from);
        }
      }
      // 1-step dependents: routes_to / backed_up_by break, nothing further cascades.
      if (to === cur && (r.type === 'routes_to' || r.type === 'backed_up_by')) {
        markEdge(from, r.type, to);
        affected.add(from);
      }
      // Forward propagation: cur provides_network_for/exposes X -> X loses network/camera.
      if (from === cur && (r.type === 'provides_network_for' || r.type === 'exposes')) {
        markEdge(from, r.type, to);
        affected.add(to);
        if (!visited.has(to)) {
          visited.add(to);
          queue.push(to);
        }
      }
    }
  }
  affected.delete(root);
  return { nodes: litNodes, edges: litEdges, count: affected.size };
}

/** Nodes and edges lit by a hub cause path. */
export function litCause(topo: Topology, symptom: string, path: readonly CauseStep[] | undefined): { nodes: Set<string>; edges: Set<string> } {
  const nodes = new Set<string>();
  const edges = new Set<string>();
  const s = drawnAt(topo, symptom);
  if (s) nodes.add(s);
  for (const st of path ?? []) {
    const from = drawnAt(topo, st.from);
    const to = drawnAt(topo, st.to);
    if (from) nodes.add(from);
    if (to) nodes.add(to);
    if (from && to) edges.add(`${from} ${st.type} ${to}`);
  }
  return { nodes, edges };
}

export type Direction = 'up' | 'down' | 'left' | 'right';

export function neighbour(topo: Topology, id: string, dir: Direction): string | undefined {
  const n = topo.nodes.get(id);
  if (!n) return topo.order[0];
  const all = [...topo.nodes.values()];
  const nearest = (cands: TopologyNode[]) =>
    cands.sort((a, b) => Math.abs(a.x - n.x) - Math.abs(b.x - n.x) || a.x - b.x)[0]?.id;
  switch (dir) {
    case 'up':
      if (n.parent) return n.parent;
      return nearest(all.filter((m) => m.y < n.y && m.y === Math.max(...all.filter((o) => o.y < n.y).map((o) => o.y))));
    case 'down':
      if (n.children.length) return n.children[Math.floor((n.children.length - 1) / 2)];
      return nearest(all.filter((m) => m.y > n.y && m.y === Math.min(...all.filter((o) => o.y > n.y).map((o) => o.y))));
    case 'left':
    case 'right': {
      const row = all.filter((m) => Math.abs(m.y - n.y) < 4).sort((a, b) => a.x - b.x);
      const i = row.findIndex((m) => m.id === id);
      return row[i + (dir === 'left' ? -1 : 1)]?.id;
    }
  }
}
