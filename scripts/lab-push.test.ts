import { describe, expect, it } from 'bun:test';
import { devVersion, OVERRIDE_YAML, targets, withOverride } from './lab-push';

describe('lab:push', () => {
  const env = '# a comment\nCOMPOSE_FILE=compose.yaml:compose.override.yaml:compose.lab.yaml\n';

  it('adds the override last, once, and takes it out again', () => {
    const on = withOverride(env, true);
    expect(on).toBe('# a comment\nCOMPOSE_FILE=compose.yaml:compose.override.yaml:compose.lab.yaml:compose.dev.yaml\n');
    expect(withOverride(on, true)).toBe(on);
    expect(withOverride(on, false)).toBe(env);
    expect(() => withOverride('X=1\n', true)).toThrow('COMPOSE_FILE');
  });

  it('pushes the hub (with the SPA) and the node by default', () => {
    expect([...targets([])]).toEqual(['hub', 'node']);
    expect([...targets(['--off'])]).toEqual(['hub', 'node']);
    expect([...targets(['both'])]).toEqual(['hub', 'node']);
    expect([...targets(['hub'])]).toEqual(['hub']);
    expect([...targets(['node'])]).toEqual(['node']);
    expect(() => targets(['web'])).toThrow('hub, node or both');
  });

  it('stamps a dev version after the last tag', () => {
    expect(devVersion('v0.5.1-4-g1f09e61\n')).toBe('0.5.1-dev.4+1f09e61');
    expect(devVersion('v0.5.1-0-g1f09e61-dirty')).toBe('0.5.1-dev.0+1f09e61.dirty');
    expect(devVersion('1f09e61')).toBe('0.0.0-dev+1f09e61');
  });

  it('runs both binaries from ./bin and keeps the serve command', () => {
    for (const bin of ['chadash', 'chadash-node']) {
      expect(OVERRIDE_YAML).toContain(`entrypoint: ["/dev-bin/${bin}"]`);
      expect(OVERRIDE_YAML).toContain(`test: ["CMD", "/dev-bin/${bin}", "healthcheck"]`);
    }
    expect(OVERRIDE_YAML.match(/command: \["serve"\]/g)).toHaveLength(2);
  });
});
