import { describe, expect, it } from 'vitest';
import { clearLinkNonceCookie, linkNonceCookie } from './link-state';

// Characterization tests: they pin the cookie attributes that make the link flow work in a browser.
describe('link nonce cookie', () => {
  it('is HttpOnly, Lax, scoped to the linked-accounts path and lives 10 minutes', () => {
    const c = linkNonceCookie('abc', false);
    expect(c).toBe('ad_link_nonce=abc; Max-Age=600; Path=/api/me/linked-accounts; HttpOnly; SameSite=Lax');
  });

  it('adds Secure only when asked', () => {
    expect(linkNonceCookie('abc', true)).toMatch(/; Secure$/);
    expect(clearLinkNonceCookie(true)).toMatch(/; Secure$/);
    expect(linkNonceCookie('abc', false)).not.toContain('Secure');
  });

  it('is cleared with the same Path so the browser drops it', () => {
    expect(clearLinkNonceCookie(false)).toBe(
      'ad_link_nonce=; Max-Age=0; Path=/api/me/linked-accounts; HttpOnly; SameSite=Lax',
    );
  });
});
