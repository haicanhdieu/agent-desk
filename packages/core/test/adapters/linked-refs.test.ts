import { describe, expect, it } from 'vitest';
import { MAX_LINKED_REFS, MAX_LINKED_REF_LENGTH, normalizeLinkedRefs } from '../../src/providers/linked-refs';

describe('normalizeLinkedRefs', () => {
  it('keeps a provider ref as the provider wrote it, because it must equal runs.ticket_ref', () => {
    // GitHub writes `#400` (migration 0055 rewrote stored refs to the same form); a digits-only filter dropped it.
    expect(normalizeLinkedRefs(['#400'])).toEqual(['#400']);
    expect(normalizeLinkedRefs(['PROJ-12', 'acme/app#5'])).toEqual(['PROJ-12', 'acme/app#5']);
  });

  it('deduplicates in first-seen order and drops non-strings, empty, padded and oversized refs', () => {
    expect(normalizeLinkedRefs(['#9', '#2', '#9'])).toEqual(['#9', '#2']);
    expect(
      normalizeLinkedRefs([
        '',
        ' #1',
        '#1 ',
        'a\nb',
        'a\0b',
        7,
        null,
        undefined,
        'x'.repeat(MAX_LINKED_REF_LENGTH + 1),
      ]),
    ).toEqual([]);
    expect(normalizeLinkedRefs(['x'.repeat(MAX_LINKED_REF_LENGTH)])).toHaveLength(1);
  });

  it('keeps at most MAX_LINKED_REFS refs', () => {
    expect(MAX_LINKED_REFS).toBe(10);
    expect(normalizeLinkedRefs(Array.from({ length: 14 }, (_, i) => `#${i + 1}`))).toEqual(
      Array.from({ length: 10 }, (_, i) => `#${i + 1}`),
    );
  });
});
