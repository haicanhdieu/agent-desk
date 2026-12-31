import { NetworkProfile, PACKAGE_MANAGER_SITES, type RunnerNetworkAccess } from '@agentdesk/contracts';
import type { PodAccess, PodAccessRun } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { compilePolicy } from '../../src/gateway/policy';
import {
  NO_NETWORK,
  alwaysReachable,
  lockedContainers,
  networkPolicyOf,
  networkProfilesOfRunner,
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

const LIMITED: RunnerNetworkAccess = { level: 'limited', allowedRules: ['example.com'], allowPackageManagers: true };
const NONE: RunnerNetworkAccess = { level: 'none', allowedRules: ['example.com'], allowPackageManagers: true };
const FULL: RunnerNetworkAccess = { level: 'full', allowedRules: ['example.com'], allowPackageManagers: true };

describe('networkPolicyOf', () => {
  it('puts rules in force only at Limited', () => {
    expect(networkPolicyOf({ agent: FULL }, always)).toBeNull();
    expect(networkPolicyOf({ agent: NONE }, always)).toEqual({
      version: 2,
      profiles: { agent: { rules: [], always } },
    });
    expect(networkPolicyOf({ agent: LIMITED }, always)?.profiles.agent?.rules).toEqual([
      'example.com',
      ...PACKAGE_MANAGER_SITES,
    ]);
    expect(
      networkPolicyOf({ agent: { ...LIMITED, allowPackageManagers: false } }, always)?.profiles.agent?.rules,
    ).toEqual(['example.com']);
  });

  it('holds exactly the locked profiles it is given', () => {
    for (const profile of NetworkProfile.options) {
      expect(Object.keys(networkPolicyOf({ [profile]: LIMITED }, always)?.profiles ?? {})).toEqual([profile]);
    }
    expect(Object.keys(networkPolicyOf({ setup: NONE, agent: FULL }, always)?.profiles ?? {})).toEqual(['setup']);
    expect(networkPolicyOf({ setup: FULL, agent: FULL }, always)).toBeNull();
    expect(networkPolicyOf({}, always)).toBeNull();
  });

  it('gives both profiles the same always-reachable list at different levels', () => {
    const policy = networkPolicyOf({ setup: LIMITED, agent: NONE }, always);
    expect(policy?.profiles.setup?.always).toEqual(policy?.profiles.agent?.always);
    expect(policy?.profiles.setup?.rules).not.toEqual(policy?.profiles.agent?.rules);
  });

  it("a setup test's own list stays its own", () => {
    const policy = networkPolicyOf({ setup: LIMITED }, alwaysReachable([code, board], setupRun));
    expect(policy?.profiles.setup?.always.map((e) => e.host)).toEqual(['code.test']);
    expect(JSON.stringify(policy)).not.toContain('/issues/');
  });
});

describe('lockedContainers', () => {
  const profiles = { setup: LIMITED, agent: FULL };

  it('keeps only the containers whose profile is not Full', () => {
    expect(lockedContainers({ setup: 'setup', agent: 'agent' }, profiles)).toStrictEqual({ setup: 'setup' });
    expect(lockedContainers({ agent: 'agent' }, profiles)).toBeNull();
    expect(lockedContainers({ setup: 'setup', agent: 'setup' }, profiles)).toStrictEqual({
      setup: 'setup',
      agent: 'setup',
    });
    expect(lockedContainers({ agent: 'agent' }, { setup: FULL, agent: NONE })).toStrictEqual({ agent: 'agent' });
  });
});

describe('alwaysReachable', () => {
  // The gateway reads no `*` in a template, so a `/*` route handed to it as written would block the call it is for.
  it('lets the gateway pass the paths of a /* route, as everything below its prefix', () => {
    const tasks: ReachPart = { partKey: 'agent', access: access('model.test', ['/agents/tasks/*']), via: 'broker' };
    const [entry] = alwaysReachable([tasks], run);
    expect(entry?.paths).toEqual(['/agents/tasks/**']);
    const gateway = compilePolicy({ rules: [], always: entry === undefined ? [] : [entry] });
    expect(gateway.decide({ host: 'model.test', port: 443, target: '/agents/tasks/a1' })).toEqual({
      allowed: true,
      via: 'broker',
    });
    expect(gateway.decide({ host: 'model.test', port: 443, target: '/agents/other' }).allowed).toBe(false);
  });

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

describe('networkProfilesOfRunner', () => {
  it('gives a deleted runner None', () => {
    const profiles = networkProfilesOfRunner(null);
    for (const profile of NetworkProfile.options) expect(profiles[profile]).toEqual(NO_NETWORK);
    expect(NO_NETWORK).toEqual({ level: 'none', allowedRules: [], allowPackageManagers: false });
  });

  it('gives a runner its own profiles', () => {
    const networkProfiles = { setup: LIMITED, agent: NONE };
    expect(networkProfilesOfRunner({ id: 'r', name: 'Default', size: null, networkProfiles })).toEqual(networkProfiles);
  });
});
