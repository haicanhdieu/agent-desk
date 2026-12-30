import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { planPlugins } from '../select-plugins.mjs';

const REPO = '/repo';
const doc = (path: string, plugins: unknown) => ({ type: 'document', path, info: { plugins } });
const plan = (plugins: unknown, exists: (path: string) => boolean = () => false) =>
  planPlugins([doc('/repo/opencode.json', plugins)], REPO, exists);

describe('opencode planPlugins', () => {
  it('installs the packages of every project layer once, and nothing of the global or system layers', () => {
    const result = planPlugins(
      [
        doc('/home/x/.config/opencode/opencode.json', ['global-only']),
        doc('/repo/opencode.json', ['a', { package: 'b@2', options: {} }]),
        { type: 'directory', path: '/repo/.opencode' },
        doc('/repo/.opencode/opencode.jsonc', ['a', '@s/c']),
        doc('/repository/opencode.json', ['sibling']),
        doc('/etc/opencode/opencode.json', ['system']),
      ],
      REPO,
      () => false,
    );
    expect(result).toEqual({
      install: [
        { spec: 'a', id: 'a' },
        { spec: 'b@2', id: 'b@2' },
        { spec: '@s/c', id: '@s/c' },
      ],
      failed: [],
    });
  });

  it('names a package by its spec without any source address', () => {
    const ids = plan([
      '@s/n@^1',
      'x@https://u:tok@host.example/x.tgz',
      'git+https://u:tok@host.example/org/tool.git#v1',
      'git@host.example:org/scp.git',
      'github:org/short',
      'org/bare',
      'https://u:tok@host.example',
    ]).install.map((p) => p.id);
    expect(ids).toEqual(['@s/n@?1', 'x', 'git-tool', 'git-scp', 'git-short', 'git-bare', 'invalid-id']);
  });

  it('shows no part of an scp address written without the git user', () => {
    const ids = plan([
      'tok@host.example:org/repo',
      'tok@host.example/org/repo',
      'tok@myhost:repo',
      'alias@npm:@scope/real@1',
    ]).install.map((p) => p.id);
    expect(ids).toEqual(['invalid-id', 'invalid-id-2', 'invalid-id-3', 'alias']);
  });

  it('gives every selected plugin its own id, so one result cannot hide another', () => {
    const { install, failed } = plan([
      'git+https://u:tok@host.example/team-a/plugin.git',
      'git+https://u:tok@host.example/team-b/plugin.git',
      'github:team-c/plugin',
      'org/plugin-2',
      'https://host.example',
      7,
    ]);
    expect(install.map((p) => p.id)).toEqual([
      'git-plugin',
      'git-plugin-2',
      'git-plugin-3',
      'git-plugin-2-2',
      'invalid-id-2',
    ]);
    expect(failed).toEqual(['invalid-id']);
  });

  it('keeps a repeated id inside the length the log parser accepts', () => {
    const long = 'n'.repeat(140);
    const ids = plan([`org-a/${long}`, `org-b/${long}`]).install.map((p) => p.id);
    expect(ids).toEqual([`git-${long}`.slice(0, 129), `${`git-${long}`.slice(0, 127)}-2`]);
  });

  it('refuses options, control characters and values that are not text, and skips disable entries', () => {
    expect(plan(['-opencode.x', '--global', 'a\nagentdesk: plugin installed b', 7, { options: {} }, ''])).toEqual({
      install: [],
      failed: ['invalid-id', 'invalid-id-2', 'invalid-id-3', 'invalid-id-4'],
    });
  });

  it('refuses a git remote helper spec, which can run a command', () => {
    const specs = ['ext::sh -c id', 'git+ext::sh -c id', 'x@git+ext::sh -c id', 'git+https://[::1]/a/tool.git'];
    expect(plan(specs)).toEqual({
      install: [{ spec: 'git+https://[::1]/a/tool.git', id: 'git-tool' }],
      failed: ['invalid-id', 'invalid-id-2', 'invalid-id-3'],
    });
  });

  it('installs nothing for a local plugin file and names one that is missing by its file name', () => {
    const seen: string[] = [];
    const result = planPlugins(
      [doc('/repo/.opencode/opencode.json', ['./here.js', '../missing', 'file:///repo/abs.js'])],
      REPO,
      (path) => {
        seen.push(path);
        return path === '/repo/.opencode/here.js' || path === '/repo/abs.js';
      },
    );
    expect(seen.slice(0, 3)).toEqual(['/repo/.opencode/here.js', '/repo/missing', '/repo/abs.js']);
    expect(result).toEqual({ install: [], failed: ['missing'] });
  });

  it('reports a config file the CLI did not load', () => {
    const result = planPlugins([doc('/repo/opencode.json', ['a'])], REPO, (path) => path === '/repo/opencode.jsonc');
    expect(result.failed).toEqual(['invalid-config']);
  });

  it('plans nothing when the layers are not a list', () => {
    expect(planPlugins(null, REPO, () => false)).toEqual({ install: [], failed: [] });
  });
});

// The API's JSONC preview reads the same cases, so the panel and the pod cannot disagree.
const selection = JSON.parse(readFileSync(new URL('./fixtures/plugin-selection.json', import.meta.url), 'utf8')) as {
  name: string;
  layers: { path: string; plugins?: unknown[] }[];
  install: string[];
}[];

describe('opencode planPlugins on the fixtures shared with the preview', () => {
  it.each(selection)('plans $name', (c) => {
    const layers = c.layers.map((layer) => doc(`${REPO}/${layer.path}`, layer.plugins));
    expect(planPlugins(layers, REPO, () => false).install.map((p) => p.id)).toEqual(c.install);
  });
});
