import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { claudeAgent } from '../src';

interface Case {
  name: string;
  settings: string | null;
  install: string[];
}

// The same file the runner's test reads, so the panel and the pod cannot disagree.
const cases = JSON.parse(
  readFileSync(new URL('../runner/test/fixtures/plugin-selection.json', import.meta.url), 'utf8'),
) as Case[];

const preview = (text: string) => {
  if (!claudeAgent.previewPlugins) throw new Error('claude has no preview');
  return claudeAgent.previewPlugins([{ path: '.claude/settings.json', text }]);
};

describe('claude previewPlugins (twin of the runner selector)', () => {
  it('has the shared fixture', () => {
    expect(cases.length).toBeGreaterThanOrEqual(11);
  });

  it.each(cases.flatMap((c) => (c.settings === null ? [] : [{ ...c, settings: c.settings }])))('$name', (c) => {
    expect(preview(c.settings).plugins.map((p) => p.id)).toEqual(c.install);
  });

  it('splits an id into the plugin name and its store', () => {
    expect(preview('{"enabledPlugins":{"a@store-a":true}}')).toEqual({
      plugins: [{ id: 'a@store-a', name: 'a', store: 'store-a' }],
      unreadable: false,
    });
  });

  it('says it cannot read text that is not JSON', () => {
    expect(preview('{ not json')).toEqual({ plugins: [], unreadable: true });
  });

  it('gives nothing for no file', () => {
    expect(claudeAgent.previewPlugins?.([])).toEqual({ plugins: [], unreadable: false });
  });
});
