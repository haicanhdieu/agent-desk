import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createCommentCollector,
  httpCollectRequest,
  lookupAddresses,
  type CollectRequest,
} from '../src/activities/comment-collector';

const run = { orgId: 'org-1', projectId: 'project-1', runId: 'run-1' };
const KEY = 'k'.repeat(43);
const reply = (ids: string[], over: Partial<typeof run> = {}): string => JSON.stringify({ ...run, ...over, ids });

/** One answer per replica address: a body, or an error, or `'slow'` (only the abort signal ends it). */
function replicas(answers: Record<string, string | Error>) {
  const warnings: { message: string; meta?: Record<string, unknown> }[] = [];
  const request = vi.fn<CollectRequest>(async ({ address, signal }) => {
    const answer = answers[address];
    if (answer === 'slow') {
      return new Promise<string>((_resolve, reject) =>
        signal.addEventListener('abort', () => reject(new Error('aborted'))),
      );
    }
    if (answer instanceof Error) throw answer;
    return answer ?? '';
  });
  const collector = createCommentCollector({
    url: 'http://collect.test:3129',
    lookup: async () => Object.keys(answers),
    request,
    log: { warn: (message, meta) => void warnings.push({ message, meta }) },
  });
  return { collector, request, warnings };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('comment collector', () => {
  it('joins the ids of two replicas', async () => {
    const r = replicas({ '10.0.0.1': reply(['1', '2']), '10.0.0.2': reply(['2', '3']) });
    expect(await r.collector.collect(run, KEY)).toEqual(['1', '2', '3']);
    expect(r.request).toHaveBeenCalledWith(
      expect.objectContaining({ address: '10.0.0.1', port: 3129, authorization: `Bearer ${KEY}` }),
    );
    expect(r.warnings).toEqual([]);
  });

  it('returns the ids of the healthy replica when the other fails or is slow', async () => {
    vi.useFakeTimers();
    const r = replicas({ '10.0.0.1': reply(['1']), '10.0.0.2': new Error('refused 10.0.0.2'), '10.0.0.3': 'slow' });
    let got: string[] | undefined;
    void r.collector.collect(run, KEY).then((ids) => (got = ids));
    await vi.advanceTimersByTimeAsync(2500);
    expect(got).toEqual(['1']);
    expect(r.warnings).toEqual([{ message: 'comment id collect failed', meta: { runId: 'run-1', failed: 2 } }]);
  });

  it('warns once for one collect key, however often a replica fails', async () => {
    const r = replicas({ '10.0.0.1': new Error('down') });
    await r.collector.collect(run, KEY);
    await r.collector.collect(run, KEY);
    expect(r.warnings).toHaveLength(1);
    await r.collector.collect(run, 'j'.repeat(43));
    expect(r.warnings).toHaveLength(2);
  });

  it.each(['orgId', 'projectId', 'runId'] as const)('drops a reply that names another %s', async (field) => {
    const r = replicas({ '10.0.0.1': reply(['1'], { [field]: 'other' }), '10.0.0.2': reply(['2']) });
    expect(await r.collector.collect(run, KEY)).toEqual(['2']);
  });

  it('takes the empty answer of a replica that does not know the key, without a warning', async () => {
    const r = replicas({ '10.0.0.1': JSON.stringify({ ids: [] }), '10.0.0.2': reply(['2']) });
    expect(await r.collector.collect(run, KEY)).toEqual(['2']);
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['not JSON', 'nope'],
    ['ids that name no run', JSON.stringify({ ids: ['1'] })],
    ['an id with other characters', reply(['a b'])],
  ])('takes nothing from %s', async (_name, body) => {
    const r = replicas({ '10.0.0.1': body });
    expect(await r.collector.collect(run, KEY)).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });

  it('follows an address change between two calls', async () => {
    let addresses = ['10.0.0.1'];
    const request = vi.fn<CollectRequest>(async ({ address }) => reply([address.slice(-1)]));
    const collector = createCommentCollector({
      url: 'http://collect.test:3129',
      lookup: async () => addresses,
      request,
      log: { warn: () => undefined },
    });
    expect(await collector.collect(run, KEY)).toEqual(['1']);
    addresses = ['10.0.0.2'];
    expect(await collector.collect(run, KEY)).toEqual(['2']);
  });

  it('never throws when the lookup fails or hangs, even with a logger that throws', async () => {
    vi.useFakeTimers();
    const throwing = {
      warn: () => {
        throw new Error('no logger');
      },
    };
    for (const lookup of [() => Promise.reject(new Error('ENOTFOUND')), () => new Promise<string[]>(() => {})]) {
      const collector = createCommentCollector({
        url: 'http://collect.test:3129',
        lookup,
        request: async () => '',
        log: throwing,
      });
      let got: string[] | undefined;
      void collector.collect(run, KEY).then((ids) => (got = ids));
      await vi.advanceTimersByTimeAsync(2500);
      expect(got).toEqual([]);
    }
  });

  it('asks a real replica over loopback and refuses a non-200 answer', async () => {
    const server = createServer((req, res) => {
      if (req.url !== '/comment-ids' || req.headers.authorization !== `Bearer ${KEY}`) {
        res.statusCode = 401;
        res.end();
        return;
      }
      res.end(reply(['7']));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const warn = vi.fn();
      const collector = createCommentCollector({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        lookup: lookupAddresses,
        request: httpCollectRequest,
        log: { warn },
      });
      expect(await collector.collect(run, KEY)).toEqual(['7']);
      expect(warn).not.toHaveBeenCalled();
      expect(await collector.collect(run, 'x'.repeat(43))).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('change request link collector', () => {
  const links = (list: string[], over: Partial<typeof run> = {}): string =>
    JSON.stringify({ ...run, ...over, links: list });

  it('joins the links of the replicas and asks the link endpoint', async () => {
    const r = replicas({ '10.0.0.1': links(['https://code.example/pull/1']), '10.0.0.2': '{"links":[]}' });
    expect(await r.collector.collectLinks(run, KEY)).toEqual(['https://code.example/pull/1']);
    expect(r.request).toHaveBeenCalledWith(expect.objectContaining({ path: '/change-request-links' }));
    expect(r.warnings).toEqual([]);
  });

  it.each([
    ['names another run', links(['https://code.example/pull/1'], { runId: 'other' })],
    ['holds a link that is not https', links(['http://code.example/pull/1'])],
  ])('drops a reply that %s', async (_name, body) => {
    const r = replicas({ '10.0.0.1': body });
    expect(await r.collector.collectLinks(run, KEY)).toEqual([]);
    expect(r.warnings).toHaveLength(1);
  });
});
