import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildMatrix } from './ci-matrix';

describe('buildMatrix', () => {
  it('expands shard counts into one entry per shard', () => {
    expect(buildMatrix({ db: 2, api: 1 })).toEqual({
      include: [
        { pkg: 'db', shard: 1, total: 2 },
        { pkg: 'db', shard: 2, total: 2 },
        { pkg: 'api', shard: 1, total: 1 },
      ],
    });
  });

  it('rejects a zero shard count', () => {
    expect(() => buildMatrix({ db: 0 })).toThrow();
  });

  it('rejects a fractional shard count', () => {
    expect(() => buildMatrix({ db: 1.5 })).toThrow();
  });

  it('rejects an unknown package name', () => {
    expect(() => buildMatrix({ web: 1 })).toThrow();
  });

  it('rejects non-object input', () => {
    expect(() => buildMatrix([1, 2])).toThrow();
    expect(() => buildMatrix(null)).toThrow();
  });
});

describe('.github/ci-shards.json', () => {
  const shards: unknown = JSON.parse(readFileSync(new URL('../.github/ci-shards.json', import.meta.url), 'utf8'));
  const matrix = buildMatrix(shards).include;

  it('splits the api integration suite (16 minutes in 3 shards on PR 509) into at least 8 shards', () => {
    const api = matrix.filter((entry) => entry.pkg === 'api');
    expect(api.length).toBeGreaterThanOrEqual(8);
  });

  it('splits the web unit suite (11 minutes in one job on PR 509) into at least 3 shards', () => {
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const web = ci.split('\n').filter((line) => line.includes('pkg: web,') && line.includes('shard:'));
    expect(web.length).toBeGreaterThanOrEqual(3);
  });

  it('runs every shard of every package exactly once', () => {
    for (const { pkg, total } of matrix) {
      const numbers = matrix.filter((entry) => entry.pkg === pkg).map((entry) => entry.shard);
      expect(numbers).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    }
  });
});

describe('plugin packages in CI', () => {
  const read = (path: string): string => readFileSync(new URL(path, import.meta.url), 'utf8');
  const ci = read('../.github/workflows/ci.yml');
  const thresholds = read('../coverage-thresholds.json');

  it.each([
    'plugin-google-login',
    'plugin-keycloak-login',
    'plugin-oidc-login',
    'plugin-github-login',
    'plugin-gitlab-login',
  ])('plugin: %s is in ci.yml and coverage-thresholds.json', (pkg) => {
    expect(ci).toContain(pkg);
    expect(thresholds).toContain(`"${pkg}"`);
  });
});

describe('ci.yml runs', () => {
  it('gives every push its own group, so a later merge never cancels the waiting run of a main commit', () => {
    const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    expect(ci).toContain("  group: ci-${{ github.event_name == 'pull_request' && github.ref || github.sha }}\n");
    expect(ci).toContain("  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n");
  });
});
