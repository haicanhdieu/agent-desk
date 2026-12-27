import type { BoundCode } from '@agentdesk/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createReportedLinks, type ChangeRequestRow } from '../src/activities/run-change-requests';

type Origin = NonNullable<Awaited<ReturnType<NonNullable<BoundCode['changeRequestOrigin']>>>>;

const linkOf = (n: number) => `https://git.example/dev/demo/pull/${n}`;
const originOf = (ref: string): Origin => ({
  url: linkOf(Number(ref)),
  createdAt: new Date().toISOString(),
  author: 'desk-bot',
});

function reportedLinks(origin: (ref: string) => Promise<Origin>) {
  const stored: ChangeRequestRow[] = [];
  const asked: string[] = [];
  const warned = vi.fn();
  const reported = createReportedLinks({
    collected: async () => false,
    load: async () => ({
      repoPath: 'dev/demo',
      startedAt: new Date(Date.now() - 1000),
      code: {
        changeRequestRefOf: ({ text }) => text.slice(text.lastIndexOf('/') + 1),
        changeRequestOrigin: ({ ref }) => {
          asked.push(ref);
          return origin(ref);
        },
      },
    }),
    botLogin: 'desk-bot',
    store: async (found) => void stored.push(...found),
    warn: warned,
  });
  return { reported, asked, warned, refs: () => stored.map((s) => s.ref) };
}

const down = () => Promise.reject(new Error('down'));

describe('reported change request links (#714)', () => {
  afterEach(() => void vi.useRealTimers());

  it('a link whose check fails does not block the next one', async () => {
    const t = reportedLinks(async (ref) => (ref === '1' ? down() : originOf(ref)));
    await t.reported.report([linkOf(1), linkOf(2)]);
    expect(t.refs()).toEqual(['2']);
  });

  it('a check that failed is tried again', async () => {
    let up = false;
    const t = reportedLinks(async (ref) => (up ? originOf(ref) : down()));
    await t.reported.report([linkOf(1)]);
    up = true;
    await t.reported.retry();
    expect(t.refs()).toEqual(['1']);
  });

  it('a link the host never answered is not marked checked, and gets a last try after the lookups are used up', async () => {
    let up = false;
    const t = reportedLinks(async (ref) => (up ? originOf(ref) : down()));
    await t.reported.report([linkOf(1)]);
    for (let i = 0; i < 70; i++) await t.reported.retry();
    await t.reported.report([linkOf(2)]);
    expect(t.asked).toEqual(Array.from({ length: 60 }, () => '1'));
    up = true;
    await t.reported.retry({ last: true });
    expect(t.refs()).toEqual(['1', '2']);
  });

  it('takes at most 100 distinct links in one follow, and warns once', async () => {
    const t = reportedLinks(async (ref) => originOf(ref));
    // Not https: settled without asking the code host, so only the cap bounds them.
    const junk = Array.from({ length: 99 }, (_, i) => `http://git.example/dev/demo/pull/${i}`);
    // A line holds at most 5 links.
    for (let at = 0; at < junk.length; at += 5) await t.reported.report(junk.slice(at, at + 5));
    await t.reported.report([linkOf(1)]);
    await t.reported.report([linkOf(2), linkOf(3)]);
    await t.reported.report([linkOf(1)]);
    expect(t.asked).toEqual(['1']);
    expect(t.warned).toHaveBeenCalledTimes(1);
  });

  it('the last try stops in time with a slow host and leaves the unchecked links pending', async () => {
    vi.useFakeTimers();
    let up = false;
    const slow = () => new Promise<Origin>((_, reject) => setTimeout(() => reject(new Error('down')), 15_000));
    const t = reportedLinks(async (ref) => (up ? originOf(ref) : slow()));
    // A check is already under way when the follow ends.
    void t.reported.report(Array.from({ length: 8 }, (_, i) => linkOf(i + 1)));
    await vi.advanceTimersByTimeAsync(0);
    let ended = false;
    void t.reported.retry({ last: true }).then(() => (ended = true));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ended).toBe(true);
    expect(t.asked).toEqual(['1', '2']);

    up = true;
    await t.reported.retry({ last: true });
    expect(t.refs()).toEqual(['1', '2', '3', '4', '5', '6', '7', '8']);
  });
});
