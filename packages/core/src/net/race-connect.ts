import type { Socket } from 'node:net';
import { TLSSocket } from 'node:tls';

/** When each attempt starts, counted from the first. There are no more than these. */
const ATTEMPT_AT_MS = [0, 1_000, 3_000];
/** A connection not made after this long is worth telling the caller about. */
const SLOW_MS = 500;

export interface RaceOptions {
  /** The checked addresses, looked up once. A rejection fails the whole connection. */
  addresses: () => Promise<readonly string[]>;
  /** A new, unconnected socket to `address`. Nothing but the handshake may be sent on it. */
  open: (address: string) => Socket;
  ready: 'connect' | 'secureConnect';
  /** For the lookup and every attempt together. */
  timeoutMs: number;
  /** Aborted when the client is gone: every attempt stops. */
  leave?: AbortSignal;
  onSlow?: () => void;
}

/**
 * Connects with overlapping attempts, so one stuck connection does not fail the request. An attempt that fails starts
 * the next one at once; a refused certificate fails them all. The first socket that is ready wins and the others are
 * closed. Nothing is remembered between calls.
 */
export function raceConnect(o: RaceOptions): Promise<Socket> {
  return new Promise((done, fail) => {
    const open = new Set<Socket>();
    let settled = false;
    let next: NodeJS.Timeout | undefined;
    let slow: NodeJS.Timeout | undefined;

    const settle = (winner?: Socket): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(limit);
      clearTimeout(next);
      clearTimeout(slow);
      o.leave?.removeEventListener('abort', gone);
      for (const socket of open) if (socket !== winner) socket.destroy();
      return true;
    };
    const lose = (error: unknown): void => {
      if (settle()) fail(error instanceof Error ? error : new Error('connection failed', { cause: error }));
    };
    const gone = (): void => lose(new Error('the client left'));
    const limit = setTimeout(() => lose(new Error('connect timeout')), o.timeoutMs);
    if (o.leave?.aborted) return gone();
    o.leave?.addEventListener('abort', gone);
    if (o.onSlow) slow = setTimeout(o.onSlow, SLOW_MS);

    const race = (addresses: readonly string[]): void => {
      const from = Date.now();
      let started = 0;
      const attempt = (): void => {
        clearTimeout(next);
        const address = addresses[started % addresses.length];
        if (address === undefined) return lose(new Error('no address'));
        started += 1;
        let socket: Socket;
        try {
          socket = o.open(address);
        } catch (error) {
          return lose(error);
        }
        open.add(socket);
        let over = false;
        const failed = (error: Error): void => {
          if (over || settled) return;
          over = true;
          open.delete(socket);
          socket.destroy();
          // Set only when the certificate was judged and refused: another attempt would be shown the same one.
          if (socket instanceof TLSSocket && socket.authorizationError) return lose(error);
          if (started < ATTEMPT_AT_MS.length) return attempt();
          if (open.size === 0) lose(error);
        };
        socket.once(o.ready, () => {
          if (settle(socket)) done(socket);
        });
        socket.on('error', failed);
        socket.once('close', () => failed(new Error('closed')));
        const at = ATTEMPT_AT_MS[started];
        if (at !== undefined) next = setTimeout(attempt, from + at - Date.now());
      };
      attempt();
    };

    o.addresses().then((addresses) => {
      if (!settled) race(addresses);
    }, lose);
  });
}
