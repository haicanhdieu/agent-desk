import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { codexAgent } from '../src';

interface Case {
  name: string;
  text: string;
  install: string[];
}

// The same file the runner's test reads, so the panel and the pod cannot disagree.
const cases = JSON.parse(
  readFileSync(new URL('../runner/test/fixtures/plugin-selection.json', import.meta.url), 'utf8'),
) as Case[];

const preview = (text: string) => {
  if (!codexAgent.previewPlugins) throw new Error('codex has no preview');
  return codexAgent.previewPlugins([{ path: '.codex/config.toml', text }]);
};

describe('codex previewPlugins (twin of the runner selector)', () => {
  it.each(cases)('previews $name', (c) => {
    const answer = preview(c.text);
    expect(answer.plugins.map((p) => p.id)).toEqual(c.install);
    expect(answer.unreadable).toBe(false);
  });

  it('previews the plugin name and its marketplace', () => {
    expect(preview('[plugins."a@store-a"]\nenabled = true\n').plugins).toEqual([
      { id: 'a@store-a', name: 'a', store: 'store-a' },
    ]);
  });

  it.each([
    ['an unclosed header', '[plugins."a@acme"'],
    ['a bare id in a header', '[plugins.a@acme]\n'],
    ['an unclosed string', '[plugins."a@acme"]\nenabled = true\nmodel = "x\n'],
    ['an unclosed multiline string', 'note = """\n[plugins."a@acme"]\n'],
    ['a value that is not TOML', '[plugins."a@acme"]\nenabled = yes\n'],
    ['a table defined twice', '[plugins."a@acme"]\n[plugins."a@acme"]\n'],
    ['a key set twice', 'x = 1\nx = 2\n'],
    ['a number reused as an array of tables', 'x = 1\n[[x]]\n'],
    ['arrays nested too deep', `x = ${'['.repeat(100_000)}`],
    ['plugins that are not a table', 'plugins = ["a@acme"]\n'],
  ])('says it cannot read %s, and guesses nothing', (_what, text) => {
    expect(preview(text)).toEqual({ plugins: [], unreadable: true });
  });

  it('keeps the plugins it could read next to an entry it could not', () => {
    const answer = preview('[plugins]\n"a@acme" = true\n"b@acme" = { enabled = "no" }\n"c@acme" = {}\n');
    expect(answer.plugins.map((p) => p.id)).toEqual(['c@acme']);
    expect(answer.unreadable).toBe(true);
  });

  it('skips a byte order mark', () => {
    expect(preview('\uFEFF[plugins."a@acme"]\n')).toEqual({
      plugins: [{ id: 'a@acme', name: 'a', store: 'acme' }],
      unreadable: false,
    });
  });

  it('gives nothing for no file', () => {
    expect(codexAgent.previewPlugins?.([])).toEqual({ plugins: [], unreadable: false });
  });
});
