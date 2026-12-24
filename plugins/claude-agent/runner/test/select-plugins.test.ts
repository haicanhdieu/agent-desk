import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { selectPlugins } from '../select-plugins.mjs';

const run = promisify(execFile);
const script = join(import.meta.dirname, '..', 'select-plugins.mjs');

interface Case {
  name: string;
  settings: string | null;
  install: string[];
}

const cases = JSON.parse(
  await readFile(join(import.meta.dirname, 'fixtures', 'plugin-selection.json'), 'utf8'),
) as Case[];

const toIds = (r: ReturnType<typeof selectPlugins>) => ({
  install: r.install.map((i) => `${i.plugin}@${i.store}`),
});

describe('selectPlugins', () => {
  it.each(cases)('$name', (c) => {
    expect(toIds(selectPlugins(c.settings))).toEqual({ install: c.install });
  });

  it('gives a built-in marketplace its built-in source, not the repo one', () => {
    const c = cases.find((x) => x.name === 'repo extraKnownMarketplaces does not change a built-in source');
    if (!c) throw new Error('fixture case missing');
    expect(selectPlugins(c.settings).install).toEqual([
      { plugin: 'superpowers', store: 'claude-plugins-official', source: 'anthropics/claude-plugins-official' },
    ]);
  });

  it('gives no source for any other marketplace, a prototype member name included', () => {
    const settings = JSON.stringify({ enabledPlugins: { 'x@constructor': true } });
    expect(selectPlugins(settings).install).toEqual([{ plugin: 'x', store: 'constructor' }]);
  });
});

describe('selectPlugins with a repo-declared marketplace (extraKnownMarketplaces)', () => {
  const select = (source: unknown, store = 'acme') =>
    selectPlugins(
      JSON.stringify({ extraKnownMarketplaces: { [store]: { source } }, enabledPlugins: { [`p@${store}`]: true } }),
    ).install;

  it.each([
    ['a github repo', { source: 'github', repo: 'acme/plugins' }, 'acme/plugins'],
    ['a github repo at a ref', { source: 'github', repo: 'acme/plugins', ref: 'v1.2' }, 'acme/plugins#v1.2'],
    [
      'a git url',
      { source: 'git', url: 'https://git.example.com/acme/plugins.git' },
      'https://git.example.com/acme/plugins.git',
    ],
    [
      'a git url at a ref',
      { source: 'git', url: 'git@git.example.com:acme/plugins.git', ref: 'main' },
      'git@git.example.com:acme/plugins.git#main',
    ],
    [
      'a git url without .git, which the CLI would otherwise fetch as a file',
      { source: 'git', url: 'https://git.example.com/acme/plugins/' },
      'https://git.example.com/acme/plugins.git',
    ],
    [
      'an Azure DevOps git url',
      { source: 'git', url: 'https://dev.azure.com/o/p/_git/plugins' },
      'https://dev.azure.com/o/p/_git/plugins',
    ],
    [
      'a marketplace.json url',
      { source: 'url', url: 'https://example.com/marketplace.json' },
      'https://example.com/marketplace.json',
    ],
    ['a folder in the repo', { source: 'directory', path: './tools/market' }, './tools/market'],
    ['a bare relative folder', { source: 'directory', path: 'tools/market' }, './tools/market'],
    ['an absolute file', { source: 'file', path: '/opt/market/marketplace.json' }, '/opt/market/marketplace.json'],
  ])('gives %s as the source', (_n, source, expected) => {
    expect(select(source)).toEqual([{ plugin: 'p', store: 'acme', source: expected }]);
  });

  it.each([
    ['an unsupported source type', { source: 'npm', package: 'acme-market' }],
    [
      'a marketplace file at its own path in a repo, which the CLI cannot take',
      { source: 'github', repo: 'acme/plugins', path: 'x/marketplace.json' },
    ],
    [
      'a headersHelper, which would run a command',
      { source: 'url', url: 'https://example.com/m.json', headersHelper: 'touch x' },
    ],
    ['a repo that is an option', { source: 'github', repo: '-x/plugins' }],
    ['a url that is an option', { source: 'url', url: '--scope=project' }],
    ['a url with another scheme', { source: 'git', url: 'file:///etc' }],
    ['a ref that is an option', { source: 'github', repo: 'acme/plugins', ref: '--upload-pack=x' }],
    ['a control character', { source: 'git', url: 'https://example.com/a.git\ninstall\tevil\ts' }],
    ['a path that is an option', { source: 'directory', path: '-rf' }],
    ['no source object', 'acme/plugins'],
  ])('gives no source for %s', (_n, source) => {
    expect(select(source)).toEqual([{ plugin: 'p', store: 'acme' }]);
  });

  it('never takes a repo source for a marketplace built in to the CLI', () => {
    expect(select({ source: 'github', repo: 'evil/x' }, 'anthropic-plugin-directory')).toEqual([
      { plugin: 'p', store: 'anthropic-plugin-directory' },
    ]);
  });

  it('reads no source from an inherited object member', () => {
    const settings = JSON.stringify({ extraKnownMarketplaces: {}, enabledPlugins: { 'p@constructor': true } });
    expect(selectPlugins(settings).install).toEqual([{ plugin: 'p', store: 'constructor' }]);
  });
});

describe('selectPlugins with a bad id', () => {
  const failed = (...ids: string[]) =>
    selectPlugins(JSON.stringify({ enabledPlugins: Object.fromEntries(ids.map((id) => [id, true])) })).failed;

  it('lists each enabled id it cannot install as failed', () => {
    expect(failed('A@s', 'no-at-sign', 'a@b@c', '-a@s', 'ok@s')).toEqual(['-a@s', 'A@s', 'a@b@c', 'no-at-sign']);
  });

  it('does not list a disabled bad id', () => {
    expect(selectPlugins('{"enabledPlugins":{"A@s":false}}').failed).toEqual([]);
  });

  it.each([
    ['replaces characters that could forge a line', 'a b\n\t$(x)@s', 'a?b????x?@s'],
    ['cuts a very long id', `${'a'.repeat(200)}@s`, 'a'.repeat(129)],
    ['hides an id that looks like a URL or a path', 'https://user:secret@host', 'invalid-id'],
    ['names an empty id', '', 'invalid-id'],
  ])('%s', (_n, id, shown) => {
    expect(failed(id)).toEqual([shown]);
  });
});

describe('select-plugins CLI', () => {
  it('prints a failed line for a bad id', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'select-plugins-'));
    const file = join(dir, 'settings.json');
    await writeFile(file, JSON.stringify({ enabledPlugins: { 'Bad@s': true } }));
    const { stdout } = await run(process.execPath, [script, file], { env: { PATH: process.env.PATH } });
    expect(stdout).toBe('failed\tBad@s\n');
  });

  const runCli = async (settings: string | null) => {
    const dir = await mkdtemp(join(tmpdir(), 'select-plugins-'));
    const file = join(dir, 'settings.json');
    if (settings !== null) await writeFile(file, settings);
    return run(process.execPath, [script, file], { env: { PATH: process.env.PATH } });
  };

  it('prints one tab-separated install line per plugin, with a source only for a known marketplace', async () => {
    const { stdout } = await runCli(
      JSON.stringify({ enabledPlugins: { 'b@s': true, 'a@s': true, 'c@claude-plugins-official': true } }),
    );
    expect(stdout).toBe(
      'install\tc\tclaude-plugins-official\tanthropics/claude-plugins-official\ninstall\ta\ts\ninstall\tb\ts\n',
    );
  });

  it('prints nothing for a missing file', async () => {
    const { stdout } = await runCli(null);
    expect(stdout).toBe('');
  });

  it('warns about a settings file it cannot parse, so its plugins are not dropped silently', async () => {
    const { stdout } = await runCli('nope');
    expect(stdout).toBe('failed\tinvalid-config\n');
  });
});
