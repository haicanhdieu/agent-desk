import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { opencodeAgent } from '../src';

interface Case {
  name: string;
  files: Record<string, string>;
  install: string[];
}

// The same file the runner's test reads, so the panel and the pod cannot disagree.
const cases = JSON.parse(
  readFileSync(new URL('../runner/test/fixtures/plugin-selection.json', import.meta.url), 'utf8'),
) as Case[];

const preview = (files: Record<string, string>) => {
  if (!opencodeAgent.previewPlugins) throw new Error('opencode has no preview');
  return opencodeAgent.previewPlugins(Object.entries(files).map(([path, text]) => ({ path, text })));
};

describe('opencode previewPlugins (twin of the runner selector)', () => {
  it.each(cases)('previews $name', (c) => {
    const answer = preview(c.files);
    expect(answer.plugins.map((p) => p.id)).toEqual(c.install);
    expect(answer.unreadable).toBe(false);
  });

  it('previews a package by its id, with no marketplace', () => {
    expect(preview({ 'opencode.json': '{"plugins":["@s/a@1"]}' }).plugins).toEqual([
      { id: '@s/a@1', name: '@s/a@1', store: '' },
    ]);
  });

  it.each([
    ['text that is not JSONC', '{"plugins":["a"'],
    ['an unclosed comment', '{"plugins":["a"]} /* x'],
    ['an empty file', ''],
    ['a root that is not an object', '["a"]'],
    ['a list that is not one', '{"plugins":"a"}'],
  ])('says it cannot read %s, and guesses nothing', (_what, text) => {
    expect(preview({ 'opencode.json': text })).toEqual({ plugins: [], unreadable: true });
  });

  it.each([
    ['an entry of a form it does not know', '{"plugins":["a",7]}'],
    ['a spec the CLI fills from the environment', '{"plugins":["a","{env:PLUGIN}"]}'],
    ['a spec the CLI fills from a file', '{"plugins":["a","b@{file:./v}"]}'],
  ])('keeps what it could read next to %s', (_what, text) => {
    const answer = preview({ 'opencode.json': text });
    expect(answer.plugins.map((p) => p.id)).toEqual(['a']);
    expect(answer.unreadable).toBe(true);
  });

  it('keeps the plugins of the other files when one cannot be read', () => {
    const answer = preview({ 'opencode.json': '{', 'opencode.jsonc': '{"plugins":["a"]}' });
    expect(answer.plugins.map((p) => p.id)).toEqual(['a']);
    expect(answer.unreadable).toBe(true);
  });

  it('shows no part of an scp address written without the git user', () => {
    const specs = [
      'tok@host.example:org/repo',
      'tok@host.example/org/repo',
      'tok@myhost:repo',
      'alias@npm:@scope/real@1',
    ];
    const answer = preview({ 'opencode.json': JSON.stringify({ plugins: specs }) });
    expect(answer.plugins.map((p) => p.id)).toEqual(['invalid-id', 'invalid-id-2', 'invalid-id-3', 'alias']);
  });

  it('reads a list too long to pass as function arguments', () => {
    const specs = Array.from({ length: 200_000 }, (_, i) => `p${i}`);
    const answer = preview({ 'opencode.json': JSON.stringify({ plugins: specs }) });
    expect(answer.unreadable).toBe(false);
    expect(answer.plugins).toHaveLength(specs.length);
  });

  it('gives nothing for no file', () => {
    expect(opencodeAgent.previewPlugins?.([])).toEqual({ plugins: [], unreadable: false });
  });
});
