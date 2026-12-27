import { PACKAGE_MANAGER_SITES } from '@agentdesk/contracts';
import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import {
  NO_NETWORK,
  alwaysReachable,
  networkAccessOfRunner,
  networkPolicyOf,
  type ReachPart,
} from '../../src/runners/network-policy';

const run: PodAccessRun = { repoPath: 'team/app', ticketRef: '7', boardPath: 'team/board' };
/** A setup test has a repository and no ticket. */
const setupRun: PodAccessRun = { repoPath: 'team/app', ticketRef: null, boardPath: null };

function access(host: string, paths: string[]): PodAccess {
  return {
    credentials: [{ id: 'token', value: 'secret-value' }],
    routes: [{ credentialId: 'token', hosts: [host], methods: [], paths, attach: { kind: 'header', name: 'x-key' } }],
    env: [{ name: 'GH_TOKEN', credentialId: 'token' }],
  };
}

const code: ReachPart = { partKey: 'code', access: access('code.test', ['/{repoPath}.git/**']), via: 'broker' };
const board: ReachPart = { partKey: 'board', access: access('board.test', ['/issues/{ticketRef}']), via: 'broker' };
const agent: ReachPart = { partKey: 'agent', access: access('model.test', ['/**']), via: 'broker' };
const gatewaySecret: ReachPart = { partKey: 'secret.gw', access: access('localhost:3444', ['/**']), via: 'broker' };
const parts = [code, board, agent, gatewaySecret];
const always = alwaysReachable(parts, run);

const hostsOf = (entries: ReturnType<typeof alwaysReachable>) => entries.map((e) => `${e.host}:${e.port}`);

describe('networkPolicyOf', () => {
  it('puts rules in force only at Limited', () => {
    const a = { allowedRules: ['example.com'], allowPackageManagers: true };
    expect(networkPolicyOf({ level: 'full', ...a }, always)).toBeNull();
    expect(networkPolicyOf({ level: 'none', ...a }, always)).toEqual({ version: 1, rules: [], always });
    expect(networkPolicyOf({ level: 'limited', ...a }, always)?.rules).toEqual([
      'example.com',
      ...PACKAGE_MANAGER_SITES,
    ]);
    expect(networkPolicyOf({ level: 'limited', ...a, allowPackageManagers: false }, always)?.rules).toEqual([
      'example.com',
    ]);
  });
});

describe('alwaysReachable', () => {
  it('gives a run and a setup test the same sites', () => {
    const setupTest = alwaysReachable(
      [code, { ...agent, via: 'direct' }, { ...gatewaySecret, via: 'direct' }],
      setupRun,
    );
    expect(hostsOf(setupTest)).toEqual(hostsOf(always).filter((h) => h !== 'board.test:443'));
    expect(setupTest.map((e) => e.via)).toEqual(['broker', 'direct', 'direct']);
  });

  it('keeps no value, placeholder or env name', () => {
    expect(always).toHaveLength(4);
    expect(JSON.stringify(always)).not.toMatch(/secret-value|GH_TOKEN|agentdesk-placeholder/);
  });

  it('keeps a declared port and defaults to 443', () => {
    expect(hostsOf(alwaysReachable([gatewaySecret, code], run))).toEqual(['localhost:3444', 'code.test:443']);
  });

  it('fills the paths of the run, keeping a trailing /** and a bare one', () => {
    expect(alwaysReachable([code, board, agent], run).map((e) => e.paths)).toEqual([
      ['/team/app.git/**'],
      ['/issues/7'],
      ['/**'],
    ]);
  });

  it('leaves out a route whose paths the run cannot fill', () => {
    expect(alwaysReachable([board], setupRun)).toEqual([]);
  });

  it('merges the paths of one host, port and way out, and keeps the ways apart', () => {
    const more: ReachPart = { partKey: 'board', access: access('code.test', ['/api', '/api']), via: 'broker' };
    const direct: ReachPart = { partKey: 'secret.x', access: access('code.test', ['/x']), via: 'direct' };
    expect(alwaysReachable([code, more, direct], run)).toEqual([
      { host: 'code.test', port: 443, paths: ['/team/app.git/**', '/api'], via: 'broker' },
      { host: 'code.test', port: 443, paths: ['/x'], via: 'direct' },
    ]);
  });
});

describe('networkAccessOfRunner', () => {
  it('gives a deleted runner None', () => {
    expect(networkAccessOfRunner(null)).toEqual(NO_NETWORK);
    expect(NO_NETWORK).toEqual({ level: 'none', allowedRules: [], allowPackageManagers: false });
  });

  it('gives a runner its own setting', () => {
    const networkAccess = { level: 'limited' as const, allowedRules: ['a.test'], allowPackageManagers: false };
    expect(networkAccessOfRunner({ id: 'r', name: 'Default', size: null, networkAccess })).toEqual(networkAccess);
  });
});
