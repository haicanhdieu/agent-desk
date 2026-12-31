import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { raceConnect, type RaceOptions } from '../../src/net/race-connect';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

/** Sockets that stay unconnected until a case says otherwise, with the address and time of each. */
function harness(o: Partial<RaceOptions> = {}) {
  const attempts: { address: string; at: number; socket: Socket }[] = [];
  const from = Date.now();
  const result = raceConnect({
    addresses: async () => ['a', 'b'],
    open: (address) => {
      const socket = new Socket();
      attempts.push({ address, at: Date.now() - from, socket });
      return socket;
    },
    ready: 'connect',
    timeoutMs: 10_000,
    ...o,
  });
  const settled = result.then(
    (socket) => ({ socket, error: undefined }),
    (error: Error) => ({ socket: undefined, error: error.message }),
  );
  const socket = (i: number) => attempts[i]?.socket ?? new Socket();
  return { attempts, settled, socket };
}

const starts = (h: ReturnType<typeof harness>) => h.attempts.map((a) => [a.at, a.address]);
const after = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe('raceConnect', () => {
  it('starts at 0, 1 and 3 s, at most three, on the next address each time', async () => {
    const h = harness();
    await after(9_999);
    expect(starts(h)).toEqual([
      [0, 'a'],
      [1_000, 'b'],
      [3_000, 'a'],
    ]);
    await after(1);
    expect((await h.settled).error).toBe('connect timeout');
    expect(h.attempts.map((a) => a.socket.destroyed)).toEqual([true, true, true]);
  });

  it('gives the first socket that is ready and closes the others', async () => {
    const h = harness();
    await after(3_000);
    h.socket(1).emit('connect');
    expect((await h.settled).socket).toBe(h.socket(1));
    expect(h.attempts.map((a) => a.socket.destroyed)).toEqual([true, false, true]);
    await after(10_000);
    expect(h.socket(1).destroyed).toBe(false);
  });

  it('starts the next attempt at once when one fails, and gives the last error when all have', async () => {
    const h = harness();
    await after(100);
    h.socket(0).emit('error', new Error('refused 1'));
    expect(starts(h)).toEqual([
      [0, 'a'],
      [100, 'b'],
    ]);
    h.socket(1).emit('error', new Error('refused 2'));
    h.socket(2).emit('error', new Error('refused 3'));
    expect((await h.settled).error).toBe('refused 3');
    expect(h.attempts).toHaveLength(3);
  });

  it('starts no further attempt once it may not, and keeps the ones under way', async () => {
    let may = true;
    const h = harness({ mayStartAnother: () => may });
    await after(1_000);
    may = false;
    await after(5_000);
    expect(starts(h)).toEqual([
      [0, 'a'],
      [1_000, 'b'],
    ]);
    h.socket(0).emit('connect');
    expect((await h.settled).socket).toBe(h.socket(0));
  });

  it('gives the error at once when the only attempt fails and no other may start', async () => {
    const h = harness({ mayStartAnother: () => false });
    await after(100);
    h.socket(0).emit('error', new Error('refused 1'));
    expect((await h.settled).error).toBe('refused 1');
    expect(h.attempts).toHaveLength(1);
  });

  it('keeps waiting for an earlier attempt when the last one fails', async () => {
    const h = harness();
    await after(3_000);
    h.socket(2).emit('close');
    h.socket(0).emit('connect');
    expect((await h.settled).socket).toBe(h.socket(0));
  });

  it('starts nothing more once the client leaves', async () => {
    const leave = new AbortController();
    const h = harness({ leave: leave.signal });
    await after(500);
    leave.abort();
    expect((await h.settled).error).toBe('the client left');
    await after(10_000);
    expect(h.attempts).toHaveLength(1);
    expect(h.socket(0).destroyed).toBe(true);
  });

  it('starts nothing for a client that has already left', async () => {
    const addresses = vi.fn(async () => ['a']);
    const h = harness({ leave: AbortSignal.abort(), addresses });
    expect((await h.settled).error).toBe('the client left');
    expect(addresses).not.toHaveBeenCalled();
  });

  it.each([
    ['a refused address', async () => Promise.reject(new Error('refused address')), 'refused address'],
    ['no address', async () => [], 'no address'],
  ])('fails at once on %s, with no attempt', async (_name, addresses, message) => {
    const h = harness({ addresses });
    expect((await h.settled).error).toBe(message);
    expect(h.attempts).toHaveLength(0);
  });

  it('counts the lookup in the limit, and times the attempts from the first', async () => {
    const h = harness({
      addresses: () => new Promise((done) => setTimeout(() => done(['a']), 8_000)),
    });
    await after(10_000);
    expect((await h.settled).error).toBe('connect timeout');
    expect(starts(h)).toEqual([
      [8_000, 'a'],
      [9_000, 'a'],
    ]);
  });

  it('fails with the error of an attempt that cannot be opened', async () => {
    const h = harness({
      open: () => {
        throw new Error('bad port');
      },
    });
    expect((await h.settled).error).toBe('bad port');
  });

  it('says once that the wait is long, at 500 ms, and not for a quick one', async () => {
    const slow = vi.fn();
    const h = harness({ onSlow: slow });
    await after(499);
    expect(slow).not.toHaveBeenCalled();
    await after(2_000);
    expect(slow).toHaveBeenCalledTimes(1);
    const quick = vi.fn();
    const g = harness({ onSlow: quick });
    await after(0);
    g.socket(0).emit('connect');
    await after(1_000);
    expect(quick).not.toHaveBeenCalled();
    h.socket(0).emit('connect');
  });
});
