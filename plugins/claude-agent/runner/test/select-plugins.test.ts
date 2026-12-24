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

describe('select-plugins CLI', () => {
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

  it.each([
    ['missing file', null],
    ['invalid json', 'nope'],
  ])('prints nothing for %s', async (_n, settings) => {
    const { stdout } = await runCli(settings);
    expect(stdout).toBe('');
  });
});
