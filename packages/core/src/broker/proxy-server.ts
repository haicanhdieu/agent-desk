import type { Server } from 'node:net';
import type { Clock } from '../clock';
import type { GrantSubject } from './grant';
import type { GrantReader } from './grant-store';
import type { PodDirectory } from './pod-directory';

export type BrokerLogLine = {
  orgId?: string;
  subject?: GrantSubject;
  subjectId?: string;
  host?: string;
  method?: string;
  route?: number;
  reason?:
    | 'not_run_pod'
    | 'bad_key'
    | 'no_grant'
    | 'wrong_pod'
    | 'route'
    | 'method'
    | 'path'
    | 'blocked'
    | 'upstream'
    | 'upgrade';
  status?: number;
  bytes?: number;
};

/** Task 9 replaces this. */
export function createBrokerProxy(_o: {
  grants: GrantReader;
  pods: PodDirectory;
  runsNamespace: string;
  skipPodCheck: boolean;
  allowCidrs: readonly string[];
  upstreamCa?: readonly string[];
  resolve?: (host: string) => Promise<string[]>;
  log: (line: BrokerLogLine) => void;
  clock: Clock;
}): { server: Server; close(): Promise<void> } {
  throw new Error('not implemented: replaced by Task 9');
}
