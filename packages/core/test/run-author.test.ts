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

const mapped = { login: 'ann-gh', externalId: '99' };
const ann = { name: 'Ann Lee', email: 'ann@example.test' };
const annAuthor = { ...ann, authorizedBy: bot.name };
type Owner = Parameters<typeof resolveRunAuthor>[0];
const authorOf = (owner: Owner, host: Host = trustingHost) => resolveRunAuthor(owner, bot, host);

describe('resolveRunAuthor', () => {
  it('credits the mapped provider identity of the owner', () => {
    expect(authorOf({ mapping: mapped, user: ann })).toEqual({
      name: 'ann-gh',
      email: '99+ann-gh@users.noreply.example.com',
      authorizedBy: 'ann-gh',
    });
  });

  it.each([
    ['a display name', 'Dana Lee'],
    ['an apostrophe name', "Zoë O'Brien"],
    ['a leading dash', '-dana'],
    ['an empty login', ''],
  ])('never takes authorizedBy from the display name: %s as the mapped login gives the bot name', (_l, login) => {
    const user = { name: 'Dana Lee', email: 'dana@example.test' };
    const author = authorOf({ mapping: { login, externalId: '7' }, user });
    expect(author.authorizedBy).toBe(bot.name);
  });

  it('keeps a login with a [bot] suffix as authorizedBy', () => {
    expect(authorOf({ mapping: { login: 'ci-helper[bot]', externalId: '7' }, user: ann }).authorizedBy).toBe(
      'ci-helper[bot]',
    );
  });

  it('keeps the mapped login as authorizedBy when the adapter refuses the identity', () => {
    expect(authorOf({ mapping: mapped, user: ann }, refusingHost)).toEqual({ ...ann, authorizedBy: 'ann-gh' });
  });

  it('gives the same author on every call for the same owner (follow-up runs agree)', () => {
    const owner = { mapping: mapped, user: ann };
    expect(authorOf(owner)).toEqual(authorOf(owner));
  });

  it('passes the mapping login and external id to the adapter', () => {
    let seen: unknown;
    authorOf({ mapping: mapped, user: ann }, { commitIdentity: (u) => ((seen = u), null) });
    expect(seen).toEqual(mapped);
  });

  it('falls to the owner name and email when the owner has no mapping', () => {
    expect(authorOf({ mapping: null, user: ann })).toEqual(annAuthor);
  });

  it.each([
    ['whitespace in the name', { name: 'a b', email: 'a@x.y' }],
    ['a newline in the email', { name: 'alice', email: 'a@x.y\nz' }],
    ['a control character', { name: 'al\u0007ice', email: 'a@x.y' }],
    ['a leading dash', { name: '-alice', email: 'a@x.y' }],
    ['an empty name', { name: '', email: 'a@x.y' }],
    ['an empty email', { name: 'alice', email: '' }],
  ])('falls to the owner when the adapter returns an identity with %s', (_label, identity) => {
    const host: Host = { commitIdentity: () => identity };
    expect(authorOf({ mapping: mapped, user: ann }, host)).toEqual({ ...ann, authorizedBy: 'ann-gh' });
  });

  it("accepts a name with spaces and an apostrophe, like Zoë O'Brien", () => {
    const user = { name: "Zoë O'Brien", email: 'zoe@example.test' };
    expect(authorOf({ mapping: null, user })).toEqual({ ...user, authorizedBy: bot.name });
  });

  it.each([
    ['a leading dash in the name', { name: '-x', email: 'a@x.y' }],
    ['a control character in the name', { name: 'a\u0007b', email: 'a@x.y' }],
    ['a newline in the name', { name: 'a\nb', email: 'a@x.y' }],
    ['a 101-character name', { name: 'n'.repeat(101), email: 'a@x.y' }],
    ['an empty name', { name: '', email: 'a@x.y' }],
    ['a space in the email', { name: 'Ann', email: 'a b@x.y' }],
    ['two @ in the email', { name: 'Ann', email: 'a@b@x.y' }],
    ['no @ in the email', { name: 'Ann', email: 'ax.y' }],
    ['a leading dash in the email', { name: 'Ann', email: '-a@x.y' }],
    ['a 255-character email', { name: 'Ann', email: `${'a'.repeat(251)}@x.y` }],
  ])('falls to the bot when the owner has %s', (_label, unusable) => {
    expect(authorOf({ mapping: null, user: unusable })).toEqual(botAuthor);
  });

  it('falls to the bot when the owner is unusable and the mapping is refused', () => {
    expect(authorOf({ mapping: mapped, user: { name: '-x', email: 'a@x.y' } }, refusingHost)).toEqual(botAuthor);
  });

  it('gives the bot when there is no owner', () => {
    expect(authorOf({ mapping: null, user: null })).toEqual(botAuthor);
  });

  it('takes no trigger fields (BR-41)', () => {
    // @ts-expect-error a trigger field is not part of the input: the comment writer never authors
    authorOf({ mapping: null, user: ann, triggeredBy: 'mallory' });
    const keys: (keyof Owner)[] = ['mapping', 'user'];
    expect(keys).toHaveLength(2);
  });
});

describe('resolveRunAuthor authorizedBy', () => {
  const authorizedBy = (login: string) =>
    resolveRunAuthor({ mapping: { login, externalId: '1' }, user: ann }, bot, refusingHost).authorizedBy;

  it('a GitLab login with a dot or underscore is used', () => {
    for (const login of ['dana.b', 'dana_b', '_dana']) expect(authorizedBy(login), login).toBe(login);
  });

  it('a login with a backtick, space or newline gives the bot', () => {
    for (const login of ['da`na', 'da na', 'dana\nx', '-dana', '.dana', 'dana[x]'])
      expect(authorizedBy(login), login).toBe(bot.name);
  });
});
