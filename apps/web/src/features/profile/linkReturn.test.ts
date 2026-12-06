import { describe, expect, it } from 'vitest';
import { ownLoginOf, parseLinkReturn } from './linkReturn';

describe('parseLinkReturn', () => {
  it('reads a linked return with the account name', () => {
    expect(parseLinkReturn({ link: 'linked', login: 'kim-hale' })).toEqual({ result: 'linked', login: 'kim-hale' });
  });

  it('keeps the name of an account that was already linked to the person', () => {
    expect(parseLinkReturn({ link: 'already_yours', login: 'kim-hale' })).toEqual({
      result: 'already_yours',
      login: 'kim-hale',
    });
  });

  it('drops the name from a refusal, so another person is never named', () => {
    expect(parseLinkReturn({ link: 'linked_to_other', login: 'someone-else' })).toEqual({ result: 'linked_to_other' });
    expect(parseLinkReturn({ link: 'failed', login: 'someone-else' })).toEqual({ result: 'failed' });
  });

  it('reads a result that comes without a name', () => {
    expect(parseLinkReturn({ link: 'failed' })).toEqual({ result: 'failed' });
    expect(parseLinkReturn({ link: 'linked' })).toEqual({ result: 'linked' });
  });

  it('is null when there is no link result or it is not one of the four', () => {
    expect(parseLinkReturn({})).toBeNull();
    expect(parseLinkReturn({ link: 'bogus' })).toBeNull();
    expect(parseLinkReturn({ link: 42 })).toBeNull();
    expect(parseLinkReturn(undefined)).toBeNull();
  });

  it('ignores a login that is not a short plain string', () => {
    expect(parseLinkReturn({ link: 'linked', login: 'x'.repeat(300) })).toEqual({ result: 'linked' });
    expect(parseLinkReturn({ link: 'linked', login: 7 })).toEqual({ result: 'linked' });
  });
});

describe('ownLoginOf', () => {
  const groups = [{ accounts: [{ login: 'kim-hale' }] }, { accounts: [{ login: 'kim-lab' }] }];

  it("keeps a name that is one of the person's own linked accounts, at any provider", () => {
    expect(ownLoginOf('kim-hale', groups)).toBe('kim-hale');
    expect(ownLoginOf('kim-lab', groups)).toBe('kim-lab');
  });

  it('drops a name that matches no linked account, so a crafted address shows no chosen words', () => {
    expect(ownLoginOf('click here to win', groups)).toBeUndefined();
    expect(ownLoginOf('kim-hale', [])).toBeUndefined();
    expect(ownLoginOf('kim-hale', undefined)).toBeUndefined();
  });

  it('is undefined when there is no name', () => {
    expect(ownLoginOf(undefined, groups)).toBeUndefined();
  });
});
