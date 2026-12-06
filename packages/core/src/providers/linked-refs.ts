export const MAX_LINKED_REFS = 10;
export const MAX_LINKED_REF_LENGTH = 200;

// Control characters (incl. NUL, which Postgres text rejects) or edge whitespace: never a ref a provider wrote.
// eslint-disable-next-line no-control-regex
const UNSAFE_REF = /[\u0000-\u001f\u007f]|^\s|\s$/;

/**
 * Refs the way the provider plugin wrote them (`#400` for GitHub), so they equal `runs.ticket_ref`. The shape is the
 * plugin's business, not core's: this only bounds untrusted input. Strings only, non-empty, at most
 * MAX_LINKED_REF_LENGTH characters, no control characters or edge whitespace, deduplicated in first-seen order, at most
 * MAX_LINKED_REFS. Anything else is dropped. Callers bind the result as query parameters, never interpolate it.
 */
export function normalizeLinkedRefs(refs: readonly unknown[]): string[] {
  const kept = new Set<string>();
  for (const ref of refs) {
    if (typeof ref !== 'string' || ref === '' || ref.length > MAX_LINKED_REF_LENGTH || UNSAFE_REF.test(ref)) continue;
    kept.add(ref);
    if (kept.size === MAX_LINKED_REFS) break;
  }
  return [...kept];
}
