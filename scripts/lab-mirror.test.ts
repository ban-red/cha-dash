import { describe, expect, it } from 'bun:test';
import { cookieHeader, describePlan, exportScript, newPassphrase, nodeNames, parseArgs, pickName, policyYaml } from './lab-mirror';

describe('lab:mirror', () => {
  it('pulls and runs the node by default, one mode at a time', () => {
    expect(parseArgs([])).toEqual({ mode: 'both', yes: false, writable: false });
    expect(parseArgs(['pull', '--yes'])).toEqual({ mode: 'pull', yes: true, writable: false });
    expect(parseArgs(['node', '--writable', '--name', 'lab-1'])).toEqual({ mode: 'node', yes: false, writable: true, name: 'lab-1' });
    expect(parseArgs(['--name=local']).name).toBe('local');
    expect(() => parseArgs(['push'])).toThrow('pull, node or both');
    expect(() => parseArgs(['pull', 'node'])).toThrow('one mode only');
    expect(() => parseArgs(['--force'])).toThrow('unknown flag');
    expect(() => parseArgs(['--name'])).toThrow('needs a node name');
    expect(() => parseArgs(['--name', 'no spaces!'])).toThrow('letters, digits');
  });

  it('makes a fresh passphrase that the export accepts and sh needs no quoting for', () => {
    const a = newPassphrase();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newPassphrase()).not.toBe(a);
  });

  it('exports with the binary the container runs, the passphrase on stdin only', () => {
    const s = exportScript('/opt/chadash', 'p'.repeat(43));
    expect(s.startsWith("cd '/opt/chadash'\n")).toBe(true);
    expect(s).toContain("b=/chadash\nif grep -q '^COMPOSE_FILE=.*compose\\.dev\\.yaml' .env 2>/dev/null; then b=/dev-bin/chadash; fi");
    expect(s).toContain(`CHADASH_EXPORT_PASSPHRASE='${'p'.repeat(43)}'\nexport CHADASH_EXPORT_PASSPHRASE`);
    // -e NAME takes the value from the environment, so it's in no argv.
    expect(s).toContain('exec docker exec -e CHADASH_EXPORT_PASSPHRASE "$c" "$b" export --with-secrets');
    expect(() => exportScript('/opt/chadash', "x'; rm -rf /; '")).toThrow('base64url');
    expect(() => exportScript("/opt/it's", 'p'.repeat(43))).toThrow('quote');
  });

  it('finds the node names Docker instances read through', () => {
    const instances = [
      { integration: 'docker', config: { endpoint: 'node://local' } },
      { integration: 'docker', config: { endpoint: 'node://local' } },
      { integration: 'docker', config: { endpoint: 'tcp://10.88.0.5:2375' } },
      { integration: 'docker', config: { endpoint: 'node://nas-1' } },
      { integration: 'sonarr', config: { endpoint: 'node://nope' } },
      { integration: 'docker' },
    ];
    expect(nodeNames(instances)).toEqual(['local', 'nas-1']);
    expect(nodeNames([])).toEqual([]);
  });

  it('takes --name, else the one name the instances use, else local', () => {
    expect(pickName('x', ['local', 'nas-1'])).toBe('x');
    expect(pickName(undefined, ['local'])).toBe('local');
    expect(pickName(undefined, [])).toBe('local');
    expect(() => pickName(undefined, ['local', 'nas-1'])).toThrow('node://local, node://nas-1: pick one with --name');
  });

  it('writes a policy that only reads, unless writable, and never deploys', () => {
    const ro = policyYaml('/tmp/m/stacks', false);
    expect(ro).toContain('docker:\n  allow: [read, logs]\n');
    expect(ro).toContain('stacks:\n  root: "/tmp/m/stacks"\n  allow: [read]\n');
    expect(ro).toContain('images:\n  allow: []\n');
    const rw = policyYaml('/tmp/m/stacks', true);
    expect(rw).toContain('docker:\n  allow: [read, logs, lifecycle, update]\n');
    expect(rw).toContain('  allow: [read]\n');
    expect(rw).not.toMatch(/exec|remove|deploy, /);
  });

  it('describes the dry run: counts, changes, skips and warnings', () => {
    const lines = describePlan({
      summary: { create: 2, update: 1, unchanged: 5, stale: 0, secrets_restored: 3, secrets_needed: 0 },
      changes: [
        { kind: 'board', action: 'create', name: 'Home' },
        { kind: 'instance', action: 'unchanged', name: 'Sonarr' },
        { kind: 'instance', action: 'update', id: 'i_px' },
        { kind: 'security', action: 'unchanged', skipped: 'needs a step-up' },
      ],
      warnings: [{ message: 'The step-up rule needs a step-up.' }],
    });
    expect(lines).toEqual([
      '2 to create, 1 to update, 5 unchanged, 0 stale; 3 secrets restored, 0 still needed',
      '  create board Home',
      '  update instance i_px',
      '  unchanged security (skipped: needs a step-up)',
      '  warning: The step-up rule needs a step-up.',
    ]);
  });

  it('sends back the cookies, without their attributes', () => {
    expect(cookieHeader(['cd_session=abc; Path=/; HttpOnly; SameSite=Lax', 'cd_csrf=x'])).toBe('cd_session=abc; cd_csrf=x');
    expect(cookieHeader([])).toBe('');
  });
});
