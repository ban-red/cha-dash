/**
 * Docker → Nodes → Found on this host: the pane asks the hub about this
 * host's Docker endpoints only, lists engines Cha Dash doesn't read yet
 * once each, and adds one in a click.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises } from '@vue/test-utils';
import { nextTick } from 'vue';
import LocalDocker from '../src/settings/LocalDocker.vue';
import { LOCAL_DOCKER } from '../src/settings/nodes';
import { navigate } from '../src/lib/router';
import { integrations } from '../src/stores/integrations';
import { axeViolations } from './axe';
import { fakeFetch } from './fake-fetch';
import { docs, withIncidents } from './fixtures';
import { harness } from './harness';

beforeEach(() => {
  navigate('/settings/nodes', { replace: true });
  integrations.instances = [];
  integrations.instancesStatus = 'idle' as typeof integrations.instancesStatus;
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

async function settle(): Promise<void> {
  await flushPromises();
  await nextTick();
  await flushPromises();
}

const cand = (endpoint: string, over: Record<string, unknown> = {}) => ({
  integration: 'docker',
  name: 'Docker on this host',
  config: { endpoint },
  source: 'docker',
  target: endpoint,
  ready: true,
  version: '27.3',
  grants: [],
  warnings: [],
  ...over,
});

describe('LocalDocker', () => {
  it('asks only about this host, lists new engines once, and adds one in a click', async () => {
    let instances: unknown[] = [{ id: 'i_d', integration: 'docker', name: 'Docker', config: { endpoint: 'node://local' } }];
    const f = fakeFetch({
      'GET /api/integrations/instances': () => ({ status: 200, body: { instances } }),
      'POST /api/discover': {
        status: 200,
        body: {
          found: [cand('node://local', { source: 'sidecar' }), cand('unix:///var/run/docker.sock'), cand('unix:///var/run/docker.sock', { source: 'docker' })],
          checked: [],
        },
      },
      'POST /api/integrations/instances': (body) => {
        instances = [...instances, { id: 'i_new', ...(body as object) }];
        return { status: 201, body: { id: 'i_new' } };
      },
    });
    const w = harness(docs(withIncidents)).mountIn(LocalDocker);
    await settle();
    expect(f.last('POST', '/api/discover')?.body).toEqual({ sidecar: true, docker: [...LOCAL_DOCKER] });
    for (const ep of LOCAL_DOCKER) expect(ep.startsWith('unix://') || /^tcp:\/\/(host\.docker\.internal|172\.17\.0\.1):2375$/.test(ep)).toBe(true);

    const rows = w.findAll('li.st-row');
    expect(rows).toHaveLength(1); // node://local is already read; the socket shows once
    expect(rows[0]!.text()).toContain('unix:///var/run/docker.sock');
    expect(await axeViolations()).toEqual([]);

    await rows[0]!.find('button').trigger('click');
    await settle();
    expect(f.last('POST', '/api/integrations/instances')?.body).toMatchObject({ integration: 'docker', config: { endpoint: 'unix:///var/run/docker.sock' } });
    expect(w.findAll('li.st-row')).toHaveLength(0);
    expect(w.text()).toContain('already added');
  });

  it('says so when nothing answers, and when the hub can’t look', async () => {
    fakeFetch({ 'GET /api/integrations/instances': { status: 200, body: { instances: [] } }, 'POST /api/discover': { status: 200, body: { found: [], checked: [] } } });
    const w = harness(docs(withIncidents)).mountIn(LocalDocker);
    await settle();
    expect(w.text()).toContain('No Docker engine answered on this host');
    w.unmount();

    fakeFetch({ 'GET /api/integrations/instances': { status: 200, body: { instances: [] } }, 'POST /api/discover': { status: 500, body: { error: { code: 'internal', message: 'boom' } } } });
    const w2 = harness(docs(withIncidents)).mountIn(LocalDocker);
    await settle();
    expect(w2.find('[role="alert"]').exists()).toBe(true);
  });
});
