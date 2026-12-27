import { describe, expect, it } from 'vitest';
import { parseDiff } from './transcriptDiff';

describe('parseDiff', () => {
  it('numbers each line by its side of the change', () => {
    expect(parseDiff('Added 1 line\n@@ -4,2 +4,3 @@\n a\n-b\n+c\n+d')).toEqual([
      { kind: 'text', text: 'Added 1 line' },
      { kind: 'context', number: 4, text: 'a' },
      { kind: 'removed', number: 5, text: 'b' },
      { kind: 'added', number: 5, text: 'c' },
      { kind: 'added', number: 6, text: 'd' },
    ]);
  });

  it('marks the gap between two hunks of a file, and not between two files', () => {
    const hunk = (n: number) => `@@ -${n} +${n} @@\n-x\n+y`;
    expect(parseDiff(`${hunk(1)}\n${hunk(9)}`).filter((l) => l.kind === 'gap')).toHaveLength(1);
    const files = parseDiff(`└ a.ts\n${hunk(1)}\n\n└ b.ts\n${hunk(1)}`);
    expect(files.filter((l) => l.kind === 'gap')).toHaveLength(0);
    expect(files.flatMap((l) => (l.kind === 'text' ? [l.text] : []))).toEqual(['└ a.ts', '', '└ b.ts']);
  });

  it('reads a changed line that looks like a hunk header or a sign as text of the file', () => {
    expect(parseDiff('@@ -1,1 +1,2 @@\n-@@ -9 +9 @@\n+--x\n+++y\nafter')).toEqual([
      { kind: 'removed', number: 1, text: '@@ -9 +9 @@' },
      { kind: 'added', number: 1, text: '--x' },
      { kind: 'added', number: 2, text: '++y' },
      { kind: 'text', text: 'after' },
    ]);
  });

  it('ends early when the diff was cut', () => {
    expect(parseDiff('@@ -1,9 +1,9 @@\n a')).toEqual([{ kind: 'context', number: 1, text: 'a' }]);
  });
});
