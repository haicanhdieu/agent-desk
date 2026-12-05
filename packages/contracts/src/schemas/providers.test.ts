import { describe, expect, it } from 'vitest';
import { ConnectionHealth, Provider, TicketSide } from '../enums';
import { ProviderDto } from './providers';

const base = {
  displayName: 'Provider',
  logo: null,
  changeRequestLabel: 'pull request',
  capabilities: { code: true, board: true, identity: true },
  connect: [],
  intake: ['webhook', 'polling'],
};

describe('ProviderDto', () => {
  it('parses the six spec providers', () => {
    const six = [
      {
        ...base,
        id: 'github',
        connect: [{ id: 'app', kind: 'redirect', label: 'GitHub App', description: 'd', actsAsPerson: true }],
      },
      { ...base, id: 'gitlab', changeRequestLabel: 'merge request' },
      { ...base, id: 'fake', logo: { viewBox: '0 0 24 24', paths: ['M0 0h24v24H0z'] } },
      {
        ...base,
        id: 'fake-board',
        capabilities: { code: false, board: true, identity: false },
        connect: [
          {
            id: 'token',
            kind: 'form',
            label: 'Token',
            description: 'd',
            actsAsPerson: false,
            fields: [
              { key: 'url', label: 'URL', type: 'url', example: 'https://x.test' },
              { key: 't', label: 'T', type: 'secret' },
            ],
          },
        ],
      },
      { ...base, id: 'fake-code', capabilities: { code: true, board: false, identity: false } },
      { ...base, id: 'fake-identity', capabilities: { code: false, board: false, identity: true } },
    ];
    for (const p of six) expect(ProviderDto.safeParse(p).success, p.id).toBe(true);
  });

  it('rejects an unknown field type, a missing capabilities block and a bad id', () => {
    const badField = {
      ...base,
      id: 'x1',
      connect: [
        {
          id: 'f',
          kind: 'form',
          label: 'F',
          description: 'd',
          actsAsPerson: false,
          fields: [{ key: 'k', label: 'K', type: 'number' }],
        },
      ],
    };
    expect(ProviderDto.safeParse(badField).success).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'x1', capabilities: undefined }).success).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'GitHub' }).success).toBe(false);
  });
});

describe('Provider', () => {
  it('accepts "fake-board" and rejects "GitHub"', () => {
    expect(Provider.safeParse('fake-board').success).toBe(true);
    expect(Provider.safeParse('GitHub').success).toBe(false);
    expect(Provider.safeParse('a').success).toBe(false);
  });
});

describe('ConnectionHealth and TicketSide', () => {
  it('carry the closed value sets', () => {
    expect(ConnectionHealth.options).toEqual(['working', 'needs_reconnect', 'unavailable']);
    expect(TicketSide.options).toEqual(['board', 'code']);
  });
});
