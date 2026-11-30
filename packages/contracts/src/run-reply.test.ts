import { describe, expect, it } from 'vitest';
import { RunReply } from './schemas/run-reply';

const base = { commentId: '9001', login: 'octo' };

describe('RunReply', () => {
  it('rejects empty and whitespace-only text', () => {
    expect(RunReply.safeParse({ ...base, text: '' }).success).toBe(false);
    expect(RunReply.safeParse({ ...base, text: '  \n ' }).success).toBe(false);
  });
  it('accepts a 200,000-character text unchanged (no cap of ours)', () => {
    const text = 'x'.repeat(200_000);
    expect(RunReply.parse({ ...base, text }).text).toBe(text);
  });
  it('requires a comment id and a login', () => {
    expect(RunReply.safeParse({ text: 'a', commentId: '', login: 'octo' }).success).toBe(false);
    expect(RunReply.safeParse({ text: 'a', commentId: '1', login: '' }).success).toBe(false);
  });
});
