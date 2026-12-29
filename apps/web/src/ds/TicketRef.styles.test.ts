import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, 'Chips.module.css'), 'utf8');

describe('TicketRef alignment', () => {
  it('takes its baseline from the ref text, not the icon, so it sits on the line beside plain text (#748)', () => {
    expect(css).toMatch(/\.kind > \.tref\s*\{[^}]*align-self:\s*baseline/);
  });
});
