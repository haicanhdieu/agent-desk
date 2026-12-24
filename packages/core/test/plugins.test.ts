import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { selectPlugins } from '../src/plugins/select-plugins';

interface Case {
  name: string;
  settings: string | null;
  install: string[];
}

// The same file the runner's test reads, so the panel (this twin) and the pod cannot disagree.
const fixturePath = fileURLToPath(
  new URL('../../../plugins/claude-agent/runner/test/fixtures/plugin-selection.json', import.meta.url),
);
const cases = JSON.parse(readFileSync(fixturePath, 'utf8')) as Case[];

const toIds = (r: ReturnType<typeof selectPlugins>) => ({
  install: r.install.map((i) => `${i.plugin}@${i.store}`),
});

describe('selectPlugins (twin of the runner)', () => {
  it('has the shared fixture', () => {
    expect(cases.length).toBeGreaterThanOrEqual(11);
  });

  it.each(cases)('$name', (c) => {
    expect(toIds(selectPlugins(c.settings))).toEqual({ install: c.install });
  });
});
