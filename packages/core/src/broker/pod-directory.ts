import type { CoreV1Api, Watch } from '@kubernetes/client-node';
import type { GrantSubject } from './grant';

export interface PodEntry {
  ip: string;
  namespace: string;
  labels: Record<string, string>;
}

export interface PodDirectory {
  lookup(ip: string): PodEntry | null;
  close(): void;
}

/** Task 8 replaces this. */
export function createKubePodDirectory(_o: {
  api: CoreV1Api;
  watch: Watch;
  runsNamespace: string;
}): Promise<PodDirectory> {
  throw new Error('not implemented: replaced by Task 8');
}

/** Task 8 replaces this. */
export function skipPodDirectory(): PodDirectory {
  throw new Error('not implemented: replaced by Task 8');
}

/** Task 8 replaces this. */
export function checkSourcePod(
  _dir: PodDirectory,
  _ip: string,
  _o: {
    runsNamespace: string;
    expect: { orgId: string; subject: GrantSubject; subjectId: string } | null;
    skip: boolean;
  },
): 'ok' | 'not_run_pod' | 'wrong_pod' {
  throw new Error('not implemented: replaced by Task 8');
}
