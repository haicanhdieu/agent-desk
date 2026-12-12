import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const conf = readFileSync(fileURLToPath(new URL('../nginx.conf', import.meta.url)), 'utf8');

// nginx drops server-level add_header lines in any location that sets its own, so check each location block.
function locations(): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = [];
  const re = /location\s+([^{]+?)\s*\{([^}]*)\}/g;
  for (const m of conf.matchAll(re)) out.push({ name: m[1] ?? '', body: m[2] ?? '' });
  return out;
}

function header(body: string, name: string): string | undefined {
  const m = new RegExp(`add_header\\s+${name}\\s+"([^"]*)"`, 'i').exec(body);
  return m?.[1];
}

describe('web nginx security headers', () => {
  it('serves a Content-Security-Policy that forbids framing and plugins in every location', () => {
    const locs = locations();
    expect(locs.length).toBeGreaterThan(0);
    for (const { name, body } of locs) {
      const csp = header(body, 'Content-Security-Policy');
      expect(csp, `CSP missing in location ${name}`).toBeDefined();
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
      expect(csp).toContain("base-uri 'self'");
      expect(csp).not.toMatch(/script-src[^;]*'unsafe-(inline|eval)'/);
    }
  });

  it('sends X-Frame-Options DENY in every location', () => {
    for (const { name, body } of locations()) {
      expect(header(body, 'X-Frame-Options'), `X-Frame-Options missing in location ${name}`).toBe('DENY');
    }
  });
});
