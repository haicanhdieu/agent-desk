import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// jsdom has no layout, so the phone rules are checked in the stylesheet; `e2e/mock/phone-terminal.spec.ts` checks the
// layout in a browser (issue #761).
const css = readFileSync(resolve(__dirname, 'Overlay.module.css'), 'utf8');
const phone = /@media \(max-width: 639px\) \{([\s\S]*?)\n\}/g;
const phoneCss = [...css.matchAll(phone)].map((m) => m[1]).join('\n');

describe('banner on a phone', () => {
  it('puts the actions on their own wrapping line, so they never squeeze the text into a narrow column', () => {
    expect(phoneCss).toMatch(/\.banner\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(phoneCss).toMatch(/\.banner \.b-body\s*\{[^}]*flex-basis:\s*0/);
    expect(phoneCss).toMatch(/\.banner > \.b-actions\s*\{[^}]*flex-basis:\s*100%[^}]*flex-wrap:\s*wrap/);
  });

  it('gives an actions wrapper with no buttons no line of its own, so it takes no height from the terminal', () => {
    expect(phoneCss).toMatch(/\.banner > \.b-actions:empty\s*\{[^}]*display:\s*none/);
  });
});
