import type { Clock } from '../clock';
import type { Config } from '../config';
import type { Grant, GrantSubject } from './grant';

export interface GrantBackend {
  namespace: string;
  put(name: string, data: Record<string, string>, labels: Record<string, string>): Promise<void>;
  get(name: string): Promise<Record<string, string> | null>;
  delete(name: string): Promise<void>;
  list(): Promise<{ name: string; labels: Record<string, string> }[]>;
}

/** Task 7 replaces this. */
export function createGrantBackend(
  _config: Pick<Config, 'KUBE_MODE' | 'KUBECONFIG' | 'FAKE_STATE_DIR' | 'BROKER_NAMESPACE'>,
): GrantBackend {
  throw new Error('not implemented: replaced by Task 7');
}

/** Task 7 replaces this. */
export class MemoryGrantBackend implements GrantBackend {
  readonly namespace = 'memory';
  put(_name: string, _data: Record<string, string>, _labels: Record<string, string>): Promise<void> {
    throw new Error('not implemented: replaced by Task 7');
  }
  get(_name: string): Promise<Record<string, string> | null> {
    throw new Error('not implemented: replaced by Task 7');
  }
  delete(_name: string): Promise<void> {
    throw new Error('not implemented: replaced by Task 7');
  }
  list(): Promise<{ name: string; labels: Record<string, string> }[]> {
    throw new Error('not implemented: replaced by Task 7');
  }
}

/** Task 7 replaces this. */
export class GrantWriter {
  constructor(_backend: GrantBackend) {}
  write(_grant: Grant): Promise<void> {
    throw new Error('not implemented: replaced by Task 7');
  }
  remove(_orgId: string, _subject: GrantSubject, _subjectId: string): Promise<void> {
    throw new Error('not implemented: replaced by Task 7');
  }
  list(): Promise<{ orgId: string; subject: GrantSubject; subjectId: string; name: string }[]> {
    throw new Error('not implemented: replaced by Task 7');
  }
}

/** Task 7 replaces this. */
export class GrantReader {
  constructor(_backend: GrantBackend, _o: { ttlMs: number; clock: Clock }) {}
  read(_name: string): Promise<Grant | null> {
    throw new Error('not implemented: replaced by Task 7');
  }
}
