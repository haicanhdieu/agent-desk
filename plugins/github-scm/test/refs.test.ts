import { describe, expect, it } from 'vitest';
import { MAX_LINKED_REFS, normalizeLinkedRefs, parseGithubRef } from '../src/refs';

describe('parseGithubRef', () => {
  it('accepts a bare number and a number with a hash', () => {
    expect(parseGithubRef('12')).toBe(12);
    expect(parseGithubRef('#12')).toBe(12);
  });

  it.each(['', '#', '0', '#0', '-1', '#-1', '1.5', '12abc', '#12 ', 'acme/widgets#12', '2147483648', '01'])(
    'refuses %j',
    (ref) => {
      expect(parseGithubRef(ref)).toBeNull();
    },
  );
});

describe('normalizeLinkedRefs', () => {
  it('returns #N strings, deduplicated and ascending, dropping anything that is not a ticket number', () => {
    expect(normalizeLinkedRefs(['21', '#5', 5, 'x', '0', 7, '5'])).toEqual(['#5', '#7', '#21']);
  });

  it('keeps at most ten refs, the lowest numbers first', () => {
    const many = Array.from({ length: 12 }, (_, i) => i + 1);
    const out = normalizeLinkedRefs(many.reverse());
    expect(MAX_LINKED_REFS).toBe(10);
    expect(out).toEqual(Array.from({ length: 10 }, (_, i) => `#${i + 1}`));
  });
});
