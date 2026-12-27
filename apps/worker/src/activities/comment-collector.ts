import { lookup } from 'node:dns/promises';
import { request } from 'node:http';
import { z } from 'zod';

/** One replica's answer to `GET /comment-ids`: the response body; rejects on anything but a 200. */
export type CollectRequest = (o: {
  address: string;
  port: number;
  authorization: string;
  signal: AbortSignal;
  /** Default `/comment-ids`. */
  path?: '/comment-ids' | '/change-request-links';
}) => Promise<string>;

export interface CommentCollector {
  /** The comment ids every broker replica holds for this run's collect key. Never throws. */
  collect(run: CollectRun, collectKey: string): Promise<string[]>;
  /** The same for the links of the change requests the run created (`GET /change-request-links`). */
  collectLinks(run: CollectRun, collectKey: string): Promise<string[]>;
}

export interface CollectRun {
  orgId: string;
  projectId: string;
  runId: string;
}

/** The longest one lookup or one replica may take. */
const LIMIT_MS = 2000;
/** Far above 100 ids of 64 characters. */
const BODY_MAX_CHARS = 64 * 1024;
/** Collect keys remembered as already warned about; the oldest is forgotten. */
const WARNED_MAX = 1000;

const names = { orgId: z.string(), projectId: z.string(), runId: z.string() };
// A replica that does not know the key names no run.
const CollectReply = z.union([
  z.strictObject({ ...names, ids: z.array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/)).max(100) }),
  z.strictObject({ ids: z.tuple([]) }),
]);
const LinkReply = z.union([
  z.strictObject({ ...names, links: z.array(z.url({ protocol: /^https$/ }).max(500)).max(20) }),
  z.strictObject({ links: z.tuple([]) }),
]);

export const lookupAddresses = async (host: string): Promise<string[]> =>
  (await lookup(host, { all: true })).map((a) => a.address);

export const httpCollectRequest: CollectRequest = ({ address, port, authorization, signal, path = '/comment-ids' }) =>
  new Promise((resolve, reject) => {
    // No agent: every call opens its own connection, so none is pinned to a replica that has gone.
    const req = request({ host: address, port, path, headers: { authorization }, signal, agent: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if (body.length > BODY_MAX_CHARS) req.destroy(new Error('reply too large'));
      });
      res.on('error', reject);
      res.on('end', () => (res.statusCode === 200 ? resolve(body) : reject(new Error('not a 200'))));
    });
    req.on('error', reject);
    req.end();
  });

/** Runs `work` with a signal that ends it after the limit, even when `work` itself ignores the signal. */
async function limited<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('too slow'));
    }, LIMIT_MS);
  });
  try {
    return await Promise.race([work(abort.signal), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reads a run's comment ids from the broker (ADR 0107). `url` names a headless Service, so every call looks up all
 * replica addresses again and asks them at once. A reply that names another org, project or run is dropped. A failure
 * is warned about once per collect key, with a count and no address.
 */
export function createCommentCollector(o: {
  url: string;
  lookup: (host: string) => Promise<string[]>;
  request: CollectRequest;
  log: { warn(message: string, meta?: Record<string, unknown>): void };
}): CommentCollector {
  const url = new URL(o.url);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port || 80);
  const warned = new Set<string>();

  const warnOnce = (collectKey: string, runId: string, failed: number): void => {
    if (warned.has(collectKey)) return;
    warned.add(collectKey);
    for (const oldest of warned) {
      if (warned.size <= WARNED_MAX) break;
      warned.delete(oldest);
    }
    try {
      o.log.warn('comment id collect failed', { runId, failed });
    } catch {
      // No logger here (a call outside an activity): a warning must not fail the collect.
    }
  };

  /** Asks every replica at once and joins what they answer. */
  const read = async (
    run: CollectRun,
    collectKey: string,
    path: '/comment-ids' | '/change-request-links',
    parse: (body: unknown) => Partial<CollectRun> & { values: string[] },
  ): Promise<string[]> => {
    let addresses: string[];
    try {
      addresses = await limited(() => o.lookup(host));
    } catch {
      warnOnce(collectKey, run.runId, 1);
      return [];
    }
    const authorization = `Bearer ${collectKey}`;
    const answers = await Promise.allSettled(
      addresses.map(async (address) => {
        const body = await limited((signal) => o.request({ address, port, authorization, signal, path }));
        const reply = parse(JSON.parse(body));
        if (reply.runId === undefined) return [];
        if (reply.orgId !== run.orgId || reply.projectId !== run.projectId || reply.runId !== run.runId) {
          throw new Error('reply for another run');
        }
        return reply.values;
      }),
    );
    const failed = answers.filter((a) => a.status === 'rejected').length;
    if (failed > 0) warnOnce(collectKey, run.runId, failed);
    return [...new Set(answers.flatMap((a) => (a.status === 'fulfilled' ? a.value : [])))];
  };

  return {
    collect: (run, collectKey) =>
      read(run, collectKey, '/comment-ids', (body) => {
        const reply = CollectReply.parse(body);
        return { ...reply, values: reply.ids };
      }),
    collectLinks: (run, collectKey) =>
      read(run, collectKey, '/change-request-links', (body) => {
        const reply = LinkReply.parse(body);
        return { ...reply, values: reply.links };
      }),
  };
}
