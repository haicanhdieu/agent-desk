export const MAX_LINKED_REFS = 10;

const MAX_REF = 2147483647;
const REF = /^#?([1-9]\d{0,9})$/;

/** A ticket number from `12` or `#12`. Anything else, or a number past the GraphQL Int range, is null. */
export function parseGithubRef(ref: string): number | null {
  const m = REF.exec(ref);
  if (!m?.[1]) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 1 && n <= MAX_REF ? n : null;
}

export function formatGithubRef(n: number): string {
  return `#${n}`;
}

/** Ticket numbers as `#N`, deduplicated, ascending, at most MAX_LINKED_REFS. Anything that is not a number is dropped. */
export function normalizeLinkedRefs(refs: readonly (string | number)[]): string[] {
  const kept = new Set<number>();
  for (const ref of refs) {
    const n = typeof ref === 'number' ? ref : parseGithubRef(ref);
    if (n !== null && Number.isSafeInteger(n) && n >= 1 && n <= MAX_REF) kept.add(n);
  }
  return [...kept]
    .sort((a, b) => a - b)
    .slice(0, MAX_LINKED_REFS)
    .map(formatGithubRef);
}
