import type { ClientRequest } from 'node:http';
import { Transform, type TransformCallback } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

/** The time the close of a client gets to be read, once its body is. */
const CLIENT_CLOSE_MS = 500;

/**
 * Keeps back the last piece of a body, and so the end of its request, until the close of its client had time to be
 * read: a body left unread did not show it. The request of a client that left is broken off and never arrives whole.
 */
export function lastPieceHeldBack(up: ClientRequest, clientLeft: () => boolean): Transform {
  let last: Buffer | undefined;
  return new Transform({
    transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
      if (last) this.push(last);
      last = chunk;
      done();
    },
    flush(done: TransformCallback): void {
      void sleep(CLIENT_CLOSE_MS).then(() => {
        if (clientLeft()) return void up.destroy();
        done(null, last);
      });
    },
  });
}
