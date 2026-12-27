import { posix } from 'node:path';
import { parseNetworkRule, type NetworkRule } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { matchesPath, patternOfTemplate } from '../../src/gateway/path-match';

function patternOf(rulePath: string): NonNullable<NetworkRule['path']> {
  const parsed = parseNetworkRule(`example.com${rulePath}`);
  if (!parsed.ok || !parsed.rule.path) throw new Error(`no path in ${rulePath}`);
  return parsed.rule.path;
}

/** mulberry32: a small seeded generator, so a failing run can be repeated. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** What a server that decodes the path once more would read. */
function decodeAgain(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

describe('matchesPath', () => {
  it.each([
    ['/my-team/*', '/my-team/app.git/info/refs?service=x', true],
    ['/my-team/*', '/my-team', false],
    ['/my-team/*', '/my-team/', false],
    ['/my-team/*', '/my-teamx/y', false],
    ['/status', '/status?x=1', true],
    ['/status', '/status/', false],
    ['/status', '/status/x', false],
    ['/status', '/Status', false],
    ['/repos/*/issues', '/repos/one/issues', true],
    ['/repos/*/issues', '/repos/a/b/issues', false],
    ['/repos/*/issues', '/repos/a%2Fb/issues', false],
    ['/my-team/*', '/my-team/%2e%2e/x', false],
    ['/my-team/*', '//my-team/x', false],
  ])('rule path %s, request %s: %s', (rule, target, ok) => {
    expect(matchesPath(patternOf(rule), target)).toBe(ok);
  });

  it.each([
    '/safe/../x',
    '/safe/%2e%2e/x',
    '/safe/%252e%252e/x',
    '/safe/..%2fx',
    '/safe/..%5cx',
    '/safe/..\\x',
    '/safe/..;/x',
    '/safe//x',
    '/safe/%00',
    '/safe/%',
    '/safe/%zz',
    'safe/x',
    '*',
  ])('refuses a path that can be read two ways: %s', (target) => {
    expect(matchesPath(patternOf('/*'), '/safe/x')).toBe(true);
    expect(matchesPath(patternOf('/*'), target)).toBe(false);
  });

  it('never lets a hostile path under an allowed prefix reach its parent', () => {
    const pattern = patternOf('/safe/*');
    const tokens = ['..', '.', '%2e', '%252e', '%2f', '%5c', ';', '//', 'a', '%00', '%'];
    const random = seeded(697);
    const pick = () => tokens[Math.floor(random() * tokens.length)] ?? '';
    let allowed = 0;
    for (let i = 0; i < 20_000; i += 1) {
      let path = '/safe';
      const length = 1 + Math.floor(random() * 6);
      for (let n = 0; n < length; n += 1) path += `${random() < 0.6 ? '/' : ''}${pick()}`;
      if (!matchesPath(pattern, path)) continue;
      allowed += 1;
      for (const read of [path, decodeAgain(path), decodeAgain(decodeAgain(path))]) {
        expect(posix.normalize(read).startsWith('/safe/'), `${path} read as ${read}`).toBe(true);
      }
    }
    expect(allowed).toBeGreaterThan(100);
  });
});

describe('patternOfTemplate', () => {
  const matches = (template: string, target: string) => {
    const pattern = patternOfTemplate(template);
    return pattern === null || matchesPath(pattern, target);
  };

  it('reads a bare /** as every path', () => {
    expect(patternOfTemplate('/**')).toBeNull();
  });

  it('reads a trailing /** as everything below, not the path itself', () => {
    expect(matches('/repos/a/b/**', '/repos/a/b/pulls/1')).toBe(true);
    expect(matches('/repos/a/b/**', '/repos/a/b')).toBe(false);
  });

  it('reads an encoded slash of a filled template as the same one part', () => {
    expect(matches('/projects/a%2Fb/**', '/projects/a%2Fb/issues')).toBe(true);
    expect(matches('/projects/a%2Fb/**', '/projects/a/b/issues')).toBe(false);
  });

  it('never widens a template that it cannot read or that holds a star', () => {
    expect(patternOfTemplate('/a/../**')).not.toBeNull();
    expect(matches('/a/../**', '/a/x')).toBe(false);
    expect(matches('/tickets/*', '/tickets/12')).toBe(false);
  });
});
