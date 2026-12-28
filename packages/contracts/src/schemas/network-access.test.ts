/// <reference types="node" />
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import * as contracts from '../index';
import {
  BlockedSite,
  BlockedSitePage,
  blockedSiteProfiles,
  decodePath,
  NetworkProfile,
  PACKAGE_MANAGER_GROUPS,
  PACKAGE_MANAGER_SITES,
  parseNetworkRule,
  PutRunnerNetworkAccessRequest,
  RunnerNetworkAccess,
} from './network-access';

// Hash of the 204 sites of issue #697, "Default allowed domains", joined with "\n" (taken from the issue text).
const SNAPSHOT_SHA256 = 'abe294f33dff3b30b3459787024ea0790c1ac8af6ec3f12b9cae3684ac377877';

const put = (allowedRules: string[]) =>
  PutRunnerNetworkAccessRequest.safeParse({ level: 'limited', allowedRules, allowPackageManagers: true });
const issue = (rules: string[]) => put(rules).error?.issues.map((i) => ({ path: i.path, message: i.message }));

describe('network access rules', () => {
  it.each([
    ['*', 'Name a site, or choose Full.'],
    ['api.*.example.com', 'Use * only as the first part of a domain or as a whole part of a path.'],
    ['api-*.example.com', 'Use * only as the first part of a domain or as a whole part of a path.'],
    ['example.com/my-*', 'Use * only as the first part of a domain or as a whole part of a path.'],
    ['https://example.com', 'Leave out https://.'],
    ['example.com:8443', 'Leave out the port.'],
    ['10.0.0.1', 'Use a domain name, not an IP address.'],
    ['[::1]', 'Use a domain name, not an IP address.'],
    ['example.com/a?x=1', 'Leave out everything from ? or #.'],
    ['example.com/a#top', 'Leave out everything from ? or #.'],
    ...[
      'localhost',
      '*.com',
      'example.123',
      '0x08.0x08.0x08.0x08',
      '8.8.8.0x8',
      'example.0x',
      'bücher.example',
      'example.com/a/../b',
      'example.com//a',
      'example.com/%zz',
      'example.com/ü',
      'a b.example.com',
      '-a.example.com',
      'example.com/$(id)\u0007',
      `${'a'.repeat(64)}.example.com`,
    ].map((r) => [r, 'Use a domain, with an optional path.']),
  ])('names line 3: %s', (line, ending) => {
    expect(issue(['example.com', '', line])).toEqual([
      { path: ['allowedRules', 2], message: `Line 3: "${line}" is not a valid rule. ${ending}` },
    ]);
  });

  it('keeps each rule once and drops blank lines, first place wins, host in lower case', () => {
    expect(
      put(['EXAMPLE.com', '', 'example.com', 'docs.example.com', '   ', 'example.com/Docs', 'example.com/docs']).data
        ?.allowedRules,
    ).toEqual(['example.com', 'docs.example.com', 'example.com/Docs', 'example.com/docs']);
  });

  it('trims carriage returns, tabs and spaces of a pasted list', () => {
    expect(put(['example.com\r', '\tdocs.example.com ', '\r']).data?.allowedRules).toEqual([
      'example.com',
      'docs.example.com',
    ]);
  });

  it('accepts 500 rules and refuses 501', () => {
    const n = (c: number) => Array.from({ length: c }, (_, i) => `s${i + 1}.example.com`);
    expect(put(n(500)).success).toBe(true);
    expect(issue(n(501))).toEqual([{ path: ['allowedRules'], message: 'Use 500 rules or fewer.' }]);
    expect(put([...n(500), 's1.example.com', '']).success).toBe(true); // counted after duplicates and blanks
  });

  it('accepts 1,000 characters and refuses 1,001', () => {
    const line = (n: number) => `example.com/${'a'.repeat(n - 12)}`;
    expect(put([line(1000)]).success).toBe(true);
    expect(issue(['example.com', 'docs.example.com', line(1001)])).toEqual([
      { path: ['allowedRules', 2], message: 'Line 3 is longer than 1,000 characters.' },
    ]);
  });

  it('reports the first bad line only', () => {
    expect(issue(['*', 'localhost'])).toEqual([
      { path: ['allowedRules', 0], message: 'Line 1: "*" is not a valid rule. Name a site, or choose Full.' },
    ]);
  });

  it('checks rules at every level', () => {
    expect(
      PutRunnerNetworkAccessRequest.safeParse({ level: 'none', allowedRules: ['*'], allowPackageManagers: true })
        .success,
    ).toBe(false);
  });

  it.each([
    'example.com',
    '*.example.com',
    'xn--bcher-kva.example',
    'example.com/status',
    'example.com/my-team/*',
    'api.example.com/repos/*/issues',
    '*.example.com/docs/*',
  ])('accepts %s unchanged', (r) => {
    expect(put([r]).data?.allowedRules).toEqual([r]);
  });

  it('reads a rule into its host, wildcard and path parts', () => {
    expect(parseNetworkRule('*.Example.com')).toEqual({
      ok: true,
      text: '*.example.com',
      rule: { host: 'example.com', subdomains: true, path: null },
    });
    expect(parseNetworkRule('example.com/repos/*/Issues/')).toMatchObject({
      rule: {
        host: 'example.com',
        subdomains: false,
        path: { parts: [['repos'], ['*'], ['Issues']], below: false, trailingSlash: true },
      },
    });
    expect(parseNetworkRule('example.com/dev%2Fdemo/*')).toMatchObject({
      rule: { path: { parts: [['dev', 'demo']], below: true, trailingSlash: false } },
    });
  });

  it.each(['example.com/%2A', 'example.com/a%2F*', 'example.com/**'])('does not take %s as a wildcard', (line) => {
    expect(parseNetworkRule(line).ok).toBe(false);
  });

  it('does not fold a non-ASCII look-alike into a host', () => {
    expect(parseNetworkRule('\u212Aelvin.example.com')).toEqual({ ok: false, problem: 'other' });
  });
});

describe('decodePath', () => {
  it.each([
    '/a/../b',
    '/%2e%2e/b',
    '/%252e%252e/b',
    '/..%2fb',
    '/..%5cb',
    '/..;/b',
    '//b',
    '/a%00',
    '/%zz',
    '/a\\b',
    '/a%2F%2Fb',
    'a',
  ])('refuses a path that can be read two ways: %s', (p) => {
    expect(decodePath(p)).toBeNull();
  });

  it('keeps an encoded slash inside its part', () => {
    expect(decodePath('/scm/dev%2Fdemo/info')).toEqual({
      parts: [['scm'], ['dev', 'demo'], ['info']],
      trailingSlash: false,
    });
    expect(decodePath('/')).toEqual({ parts: [], trailingSlash: false });
    expect(decodePath('/status/')).toEqual({ parts: [['status']], trailingSlash: true });
  });
});

describe('package manager list', () => {
  it('has the package list of issue #697 and every entry is a rule', () => {
    expect([PACKAGE_MANAGER_GROUPS.length, PACKAGE_MANAGER_SITES.length]).toEqual([17, 204]);
    expect(PACKAGE_MANAGER_GROUPS[0]?.name).toBe('Anthropic');
    expect(PACKAGE_MANAGER_SITES.at(-1)).toBe('*.modelcontextprotocol.io');
    expect(PACKAGE_MANAGER_SITES).toContain('*.amazonaws.com');
    expect(new Set(PACKAGE_MANAGER_SITES).size).toBe(PACKAGE_MANAGER_SITES.length);
    for (const s of PACKAGE_MANAGER_SITES) expect(parseNetworkRule(s)).toMatchObject({ ok: true, text: s });
    expect(createHash('sha256').update(PACKAGE_MANAGER_SITES.join('\n')).digest('hex')).toBe(SNAPSHOT_SHA256);
  });
});

describe('network access types', () => {
  it('stores a level, rules and the checkbox, and nothing else', () => {
    const value = { level: 'full', allowedRules: [], allowPackageManagers: false };
    expect(RunnerNetworkAccess.safeParse(value).success).toBe(true);
    expect(RunnerNetworkAccess.safeParse({ ...value, level: 'open' }).success).toBe(false);
    expect(PutRunnerNetworkAccessRequest.safeParse({ ...value, extra: 1 }).success).toBe(false);
  });

  it('pages blocked sites by host and kind', () => {
    const item = { host: 'example.com', kind: 'path', profiles: [] };
    expect(BlockedSitePage.safeParse({ items: [item], page: 1, pageSize: 20, total: 1 }).success).toBe(true);
    expect(BlockedSite.safeParse({ ...item, host: 'a'.repeat(254) }).success).toBe(false);
    expect(BlockedSite.safeParse({ ...item, kind: 'other' }).success).toBe(false);
  });

  it('is exported from the package', () => {
    expect(contracts.parseNetworkRule).toBe(parseNetworkRule);
    expect(contracts.PACKAGE_MANAGER_SITES).toBe(PACKAGE_MANAGER_SITES);
    expect(contracts.NETWORK_RULES_MAX).toBe(500);
    expect(contracts.NETWORK_RULE_MAX_CHARS).toBe(1000);
  });
});

describe('network profiles', () => {
  it('every profile is a valid container name', () => {
    expect(NetworkProfile.options.length).toBeGreaterThan(0);
    for (const profile of NetworkProfile.options) {
      expect(profile).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
      expect(profile.length).toBeLessThanOrEqual(32);
      expect(`gateway-shared-${profile}`.length).toBeLessThanOrEqual(63);
    }
  });

  it('BlockedSite.profiles takes its names from NetworkProfile', () => {
    const site = (profile: string) => ({ host: 'example.com', kind: 'site', profiles: [{ profile, kind: 'path' }] });
    for (const profile of NetworkProfile.options) expect(BlockedSite.safeParse(site(profile)).success).toBe(true);
    expect(BlockedSite.safeParse(site('post-run')).success).toBe(false);
  });

  it('blockedSiteProfiles skips what it does not know', () => {
    expect(blockedSiteProfiles({ agent: 'path', 'post-run': 'site', setup: 'site' })).toEqual([
      { profile: 'setup', kind: 'site' },
      { profile: 'agent', kind: 'path' },
    ]);
    for (const stored of [{}, null, [], { setup: 'x' }]) expect(blockedSiteProfiles(stored)).toEqual([]);
  });
});
