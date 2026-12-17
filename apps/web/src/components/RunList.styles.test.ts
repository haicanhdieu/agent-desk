import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, 'RunList.module.css'), 'utf8');

const ruleOf = (selector: string): string => {
  const m = new RegExp(`${selector.replace('.', '\\.')}\\s*\\{([^}]*)\\}`).exec(css);
  if (!m?.[1]) throw new Error(`no rule for ${selector}`);
  return m[1];
};

describe('run list status text', () => {
  it('draws the running task description in the muted gray, not the white text colour', () => {
    expect(ruleOf('.taskNote')).toMatch(/color:\s*var\(--muted\)/);
  });
});
