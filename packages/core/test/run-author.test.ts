import { describe, expect, it } from 'vitest';
import { resolveRunAuthor } from '../src/run-author';
import type { CommitIdentityResolver } from '../src/run-author';

const bot = { name: 'agentdesk[bot]', email: 'bot@users.noreply.github.com' };
const botAuthor = { ...bot, authorizedBy: bot.name };

type Host = CommitIdentityResolver;
// Stands in for an adapter that forgets to validate: the core guard must still hold.
const trustingHost: Host = {
  commitIdentity: (u) => ({ name: u.login, email: `${u.externalId}+${u.login}@users.noreply.example.com` }),
};
const refusingHost: Host = { commitIdentity: () => null };

const alice = { login: 'alice', externalId: '42' };
const codeRun = { triggeredBy: 'alice', triggeredByExternalId: '42', ticketSide: 'code' as const, ownerUserId: null };
const boardRun = { triggeredBy: 'ann', triggeredByExternalId: '7', ticketSide: 'board' as const, ownerUserId: 'u1' };
const authorOf = (
  run: Parameters<typeof resolveRunAuthor>[0],
  accounts: { login: string; externalId: string }[],
  host = trustingHost,
) => resolveRunAuthor(run, 'fake', accounts, bot, host);

describe('resolveRunAuthor', () => {
  it('credits the commenter when the trigger is on the code host', () => {
    expect(authorOf(codeRun, [])).toEqual({
      name: 'alice',
      email: '42+alice@users.noreply.example.com',
      authorizedBy: 'alice',
    });
  });

  it('passes the login and external id to the adapter', () => {
    let seen: unknown;
    authorOf(codeRun, [], { commitIdentity: (u) => ((seen = u), null) });
    expect(seen).toEqual(alice);
  });

  it('credits the only linked account of the owner at the code provider when the trigger is on the board', () => {
    expect(authorOf(boardRun, [{ login: 'ann-gh', externalId: '99' }])).toEqual({
      name: 'ann-gh',
      email: '99+ann-gh@users.noreply.example.com',
      authorizedBy: 'ann-gh',
    });
  });

  it('falls back to the bot when the owner has no account at the code provider', () => {
    expect(authorOf(boardRun, [])).toEqual(botAuthor);
  });

  it('falls back to the bot when the owner has several accounts at the code provider', () => {
    const two = [
      { login: 'ann-a', externalId: '1' },
      { login: 'ann-b', externalId: '2' },
    ];
    expect(authorOf(boardRun, two)).toEqual(botAuthor);
  });

  it('falls back to the bot on a board trigger with no owner', () => {
    expect(authorOf({ ...boardRun, ownerUserId: null }, [{ login: 'ann-gh', externalId: '99' }])).toEqual(botAuthor);
  });

  it.each([
    ['no trigger person (older run)', { ...codeRun, triggeredBy: null }],
    ['the bot itself', { ...codeRun, triggeredBy: 'agentdesk[bot]' }],
    ['no external id', { ...codeRun, triggeredByExternalId: null }],
  ])('falls back to the bot for %s', (_label, run) => {
    expect(authorOf(run, [])).toEqual(botAuthor);
  });

  it('falls back to the bot when the adapter refuses the identity', () => {
    expect(authorOf(codeRun, [], refusingHost)).toEqual(botAuthor);
  });

  it.each([
    ['whitespace in the name', { name: 'a b', email: 'a@x.y' }],
    ['a newline in the email', { name: 'alice', email: 'a@x.y\nz' }],
    ['a control character', { name: 'al\u0007ice', email: 'a@x.y' }],
    ['a leading dash', { name: '-alice', email: 'a@x.y' }],
    ['an empty name', { name: '', email: 'a@x.y' }],
    ['an empty email', { name: 'alice', email: '' }],
  ])('an unsafe login falls back to the bot when an adapter returns an identity with %s', (_label, identity) => {
    const host: Host = { commitIdentity: () => identity };
    expect(authorOf(codeRun, [], host)).toEqual(botAuthor);
  });
});
