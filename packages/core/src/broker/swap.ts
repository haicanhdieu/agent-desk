import type { CompiledRoute } from './grant';

type Headers = Record<string, string | string[]>;

/** Task 4 replaces this. */
export function swapIntoSlot(
  _route: CompiledRoute,
  _req: { headers: Headers; url: URL },
  _values: Record<string, string>,
  _placeholders: Record<string, string>,
): { headers: Headers; url: URL; swapped: string[] } {
  throw new Error('not implemented: replaced by Task 4');
}
