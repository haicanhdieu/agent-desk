import { describe, expect, it } from 'vitest';
import { withClosingLine } from '../src';

const PREFIX = 'Authorized by ';
const LINE = 'Authorized by `dana`';
const close = (body: string, onlyIfMissing = false): string | null =>
  withClosingLine(body, PREFIX, LINE, onlyIfMissing);

describe('withClosingLine', () => {
  it('closing line: an empty body becomes the line', () => {
    expect(close('')).toBe(LINE);
    expect(close('\n\n')).toBe(LINE);
  });

  it('closing line: a body with no line gets it after a blank line', () => {
    expect(close('Fixes it.')).toBe(`Fixes it.\n\n${LINE}`);
    expect(close('Fixes it.', true)).toBe(`Fixes it.\n\n${LINE}`);
  });

  it('closing line: a wrong line is replaced', () => {
    expect(close('Fixes it.\n\nAuthorized by `eve`\n')).toBe(`Fixes it.\n\n${LINE}`);
  });

  it('closing line: two lines become one at the end', () => {
    expect(close(`${LINE}\nFixes it.\nAuthorized by \`eve\``)).toBe(`Fixes it.\n\n${LINE}`);
  });

  it('closing line: CRLF text is read line by line', () => {
    expect(close('Fixes it.\r\n\r\nAuthorized by `eve`\r\n')).toBe(`Fixes it.\n\n${LINE}`);
  });

  it('closing line: trailing blank lines are trimmed', () => {
    expect(close('Fixes it.\n \n\t\n\n')).toBe(`Fixes it.\n\n${LINE}`);
  });

  it('closing line: Authorized by inside a sentence stays', () => {
    const body = 'This is Authorized by the team.';
    expect(close(body)).toBe(`${body}\n\n${LINE}`);
  });

  it('closing line: the correct line already there gives null', () => {
    expect(close(LINE)).toBeNull();
    expect(close(`Fixes it.\n\n${LINE}`)).toBeNull();
    expect(close(`Fixes it.\r\n\r\n${LINE}\r\n`)).toBeNull();
  });

  it("closing line: onlyIfMissing leaves another person's line", () => {
    expect(close('Fixes it.\n\nAuthorized by `eve`', true)).toBeNull();
  });
});
