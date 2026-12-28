import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { nextReadIn } from './waitingConnect';

const failed = (status: number) => new ApiError({ status, type: 'about:blank', title: 'error' });
const waiting = { status: 'waiting', approval: false } as const;

describe('nextReadIn: how long until a waiting request is read again', () => {
  it.each([
    ['a normal read', null, 1, 3000],
    ['a long wait', null, 201, 15_000],
    ['a provider that does not answer', failed(503), 1, 10_000],
    ['a network failure', failed(0), 1, 10_000],
    ['a rate limit', failed(429), 1, 60_000],
    ['a request that is gone', failed(404), 1, false],
  ] as const)('%s', (_name, error, dataUpdateCount, expected) => {
    expect(nextReadIn({ error, data: waiting, dataUpdateCount })).toBe(expected);
  });
});
