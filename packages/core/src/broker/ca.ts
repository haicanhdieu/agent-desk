import type { Clock } from '../clock';

export interface PemPair {
  certPem: string;
  keyPem: string;
}

/** Task 6 replaces this. */
export function createRunCa(_o: { clock: Clock; validForMs: number }): Promise<PemPair> {
  throw new Error('not implemented: replaced by Task 6');
}

/** Task 6 replaces this. */
export function issueLeaf(_ca: PemPair, _host: string, _o: { clock: Clock }): Promise<PemPair> {
  throw new Error('not implemented: replaced by Task 6');
}
