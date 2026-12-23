import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, type Db } from '@agentdesk/db';
import { startPg, type TestPg } from '@agentdesk/db/testing';
import { withAdvisoryLock } from '../src/advisory-lock';

let pgServer: TestPg;
let db: Db;

beforeAll(async () => {
  pgServer = await startPg();
  db = createDb(pgServer.appUrl);
});
afterAll(async () => {
  await db.close();
  await pgServer.stop();
});

const tick = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('withAdvisoryLock', () => {
  it('lets one holder at a time in under one key, and not under another', async () => {
    const events: string[] = [];
    const hold = (key: string, name: string) =>
      withAdvisoryLock(db, key, async () => {
        events.push(`${name} in`);
        await tick(250);
        events.push(`${name} out`);
      });
    await Promise.all([hold('k1', 'a'), hold('k1', 'b')]);
    // Either may win the lock; what matters is that one leaves before the other enters.
    expect(events[0]?.slice(0, 1)).toBe(events[1]?.slice(0, 1));
    expect(events[2]?.slice(0, 1)).toBe(events[3]?.slice(0, 1));
    expect(events[1]).toMatch(/ out$/);
    events.length = 0;
    await Promise.all([hold('k2', 'a'), hold('k3', 'b')]);
    expect(events.slice(0, 2).sort()).toEqual(['a in', 'b in']);
  });

  it('frees the lock when the holder throws, and passes the error on', async () => {
    await expect(withAdvisoryLock(db, 'k4', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(withAdvisoryLock(db, 'k4', () => Promise.resolve('next'))).resolves.toBe('next');
  });
});
