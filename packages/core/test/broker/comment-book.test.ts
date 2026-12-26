import { describe, expect, it } from 'vitest';
import { createCommentBook } from '../../src/broker/comment-book';

const RUN = { orgId: 'org-a', projectId: 'project-1', runId: 'run-1' };
const HOUR = 3_600_000;

describe('createCommentBook', () => {
  it('keeps the newest 100 ids of a key, 10,000 in total, and drops an id after an hour', () => {
    let at = 0;
    const book = createCommentBook({ now: () => at });
    for (let i = 0; i < 101; i++) book.add('first', RUN, `a${i}`);
    expect(book.list('first')?.ids).toHaveLength(100);
    expect(book.list('first')?.ids[0]).toBe('a1');

    for (let k = 0; k < 99; k++) for (let i = 0; i < 100; i++) book.add(`key-${k}`, RUN, `b${i}`);
    expect(book.list('first')?.ids).toHaveLength(100);
    book.add('last', RUN, 'c');
    expect(book.list('first')?.ids).toHaveLength(99);
    expect(book.list('first')?.ids[0]).toBe('a2');

    at = HOUR - 1;
    book.add('last', RUN, 'd');
    expect(book.list('last')?.ids).toEqual(['c', 'd']);
    at = HOUR;
    expect(book.list('last')?.ids).toEqual(['d']);
    expect(book.list('first')).toBeNull();
  });

  it('an unknown key is null', () => {
    const book = createCommentBook({ now: () => 0 });
    book.add('known', RUN, '1');
    expect(book.list('unknown')).toBeNull();
    expect(book.list('known')).toEqual({ ...RUN, ids: ['1'] });
  });

  it('holds an id reported twice once, as the newest', () => {
    const book = createCommentBook({ now: () => 0, perKey: 2 });
    for (const id of ['1', '2', '1', '3']) book.add('k', RUN, id);
    expect(book.list('k')?.ids).toEqual(['1', '3']);
  });
});
