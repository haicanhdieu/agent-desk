import { describe, expect, it } from 'vitest';
import { isDeskAuthor } from './desk-author';
import { isAuthorizedAuthor } from './route-event';

const BOT = 'agentdesk[bot]';

describe('isDeskAuthor', () => {
  it('a provider answer of false is final even when the author text equals the bot login', () => {
    expect(isDeskAuthor({ author: BOT, authorIsDesk: false }, BOT)).toBe(false);
  });

  it('a provider answer of true is final whatever the author text says', () => {
    expect(isDeskAuthor({ author: 'Desk', authorIsDesk: true }, BOT)).toBe(true);
    expect(isDeskAuthor({ author: 'Desk', authorIsDesk: true }, '')).toBe(true);
  });

  it('without an answer the author text is compared with the bot login, and an empty login matches nothing', () => {
    expect(isDeskAuthor({ author: BOT }, BOT)).toBe(true);
    expect(isDeskAuthor({ author: 'someone' }, BOT)).toBe(false);
    expect(isDeskAuthor({ author: '' }, '')).toBe(false);
  });
});

describe('isAuthorizedAuthor with a provider that names the desk account', () => {
  it('does not accept an untrusted author named like the bot', () => {
    expect(isAuthorizedAuthor({ author: BOT, authorIsDesk: false, authorTrusted: false }, BOT)).toBe(false);
  });

  it('accepts the untrusted desk account', () => {
    expect(isAuthorizedAuthor({ author: 'Desk', authorIsDesk: true, authorTrusted: false }, BOT)).toBe(true);
  });
});
