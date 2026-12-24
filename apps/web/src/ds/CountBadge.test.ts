import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// jsdom does no layout, so the rule is read from the stylesheet; the e2e case measures it in a browser.
const css = readFileSync(resolve(process.cwd(), 'src/ds/Chips.module.css'), 'utf8');

describe('CountBadge styles', () => {
  it('the pill never wraps or shrinks in a crowded row', () => {
    const rule = /\.count-idle\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/white-space:\s*nowrap;/);
    expect(rule).toMatch(/flex:\s*none;/);
  });
});
