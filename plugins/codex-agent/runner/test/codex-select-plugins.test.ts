import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planPlugins } from '../select-plugins.mjs';

describe('codex planPlugins', () => {
  it('turns declared git and local marketplaces into marketplace add arguments', () => {
    const plan = planPlugins({
      marketplaces: {
        acme: { source_type: 'git', source: 'https://git.example/acme.git', ref: 'v1', sparse_paths: ['a', 'b'] },
        hub: { source_type: 'git', source: 'acme/plugins' },
        here: { source_type: 'local', source: 'vendor/mkt' },
        abs: { source_type: 'local', source: '/srv/mkt' },
      },
    });
    expect(plan.marketplaces).toEqual([
      ['/srv/mkt'],
      ['https://git.example/acme.git', '--ref', 'v1', '--sparse', 'a', '--sparse', 'b'],
      ['./vendor/mkt'],
      ['acme/plugins'],
    ]);
  });

  it('installs the enabled plugins only, from any marketplace, ids with . and _ included', () => {
    const plan = planPlugins({
      plugins: {
        'b_2.x@Acme': { enabled: true },
        'a@openai-curated': {},
        'off@acme': { enabled: false },
      },
    });
    expect(plan.install).toEqual(['a@openai-curated', 'b_2.x@Acme']);
    expect(plan.failed).toEqual([]);
  });

  it('reports a bad plugin id in a printable form, without URL-like text', () => {
    const plan = planPlugins({
      plugins: {
        '-rf@acme': { enabled: true },
        'no-marketplace': { enabled: true },
        'x\nagentdesk: y@acme': { enabled: true },
        'https://u:tok@h/x@acme': { enabled: true },
      },
    });
    expect(plan.install).toEqual([]);
    expect(plan.failed).toEqual(['-rf@acme', 'invalid-id', 'invalid-id-2', 'no-marketplace']);
  });

  it('refuses a marketplace source, ref or sparse path that is an option or holds control characters', () => {
    const git = (extra: Record<string, unknown>) => ({ source_type: 'git', source: 'acme/plugins', ...extra });
    const plan = planPlugins({
      marketplaces: {
        a: { source_type: 'git', source: '--upload-pack=x' },
        b: { source_type: 'git', source: 'acme/x\ninstall\tevil@s' },
        c: git({ ref: '-x' }),
        d: git({ sparse_paths: ['ok', '-x'] }),
        e: git({ sparse_paths: 'a' }),
        f: { source_type: 'command', source: 'acme/plugins' },
        g: { source_type: 'local' },
      },
    });
    expect(plan.marketplaces).toEqual([]);
  });

  it('refuses a git remote helper source, which can run a command', () => {
    const plan = planPlugins({
      marketplaces: {
        a: { source_type: 'git', source: 'ext::sh -c id' },
        b: { source_type: 'git', source: 'fd::7' },
        c: { source_type: 'git', source: 'https://[::1]/acme.git' },
      },
    });
    expect(plan.marketplaces).toEqual([['https://[::1]/acme.git']]);
  });

  it('gives an empty plan for a config that declares nothing', () => {
    expect(planPlugins(undefined)).toEqual({ marketplaces: [], install: [], failed: [] });
  });
});

// The API's TOML preview reads the same cases, so the panel and the pod cannot disagree.
const selection = JSON.parse(readFileSync(new URL('./fixtures/plugin-selection.json', import.meta.url), 'utf8')) as {
  name: string;
  config: unknown;
  install: string[];
}[];

describe('codex planPlugins on the fixtures shared with the preview', () => {
  it.each(selection)('plans $name', (c) => {
    expect(planPlugins(c.config).install).toEqual(c.install);
  });
});
