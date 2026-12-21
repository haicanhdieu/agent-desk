import { describe, expect, it } from 'vitest';
import { parseLogLine } from './log-parser.js';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');

describe('pushed branches line', () => {
  it('parses the pushed branch names', () => {
    const parsed = parseLogLine(`agentdesk: pushed ${b64(['feat/one', 'fix-2'])}`);
    expect(parsed.kind).toBe('pushed_branches');
    expect(parsed.pushedBranches).toEqual(['feat/one', 'fix-2']);
    expect(parsed.text).toBe('');
  });

  it.each([
    ['not JSON', `agentdesk: pushed ${Buffer.from('nope').toString('base64')}`],
    ['not an array', `agentdesk: pushed ${b64({ a: 1 })}`],
    ['a non-string entry', `agentdesk: pushed ${b64(['a', 3])}`],
    ['a name with a space', `agentdesk: pushed ${b64(['a b'])}`],
    ['a name with a shell character', `agentdesk: pushed ${b64(['a;rm'])}`],
    ['too many branches', `agentdesk: pushed ${b64(Array.from({ length: 21 }, (_, i) => `b${i}`))}`],
    ['bad base64 characters', 'agentdesk: pushed !!!'],
  ])('keeps %s as a plain text line', (_name, line) => {
    expect(parseLogLine(line).kind).toBe('text');
  });

  it('leaves the existing state lines unchanged', () => {
    expect(parseLogLine('agentdesk: state working').kind).toBe('agent_state');
  });
});

describe('posted comments line', () => {
  const empty = { kind: 'posted_comments', text: '', postedCommentIds: [] };

  it('posted: parses the reported comment ids and nothing else', () => {
    const parsed = parseLogLine(`agentdesk: posted ${b64(['123', 'IC_kwDO-abc'])}`);
    expect(parsed).toEqual({ kind: 'posted_comments', text: '', postedCommentIds: ['123', 'IC_kwDO-abc'] });
  });

  it.each([
    ['malformed base64', 'agentdesk: posted !!!'],
    ['not JSON', `agentdesk: posted ${Buffer.from('nope').toString('base64')}`],
    ['not an array', `agentdesk: posted ${b64({ a: 1 })}`],
    ['a non-string id', `agentdesk: posted ${b64(['1', 2])}`],
    ['an id of 65 characters', `agentdesk: posted ${b64(['a'.repeat(65)])}`],
    ['an id with a space', `agentdesk: posted ${b64(['a b'])}`],
    ['no ids', `agentdesk: posted ${b64([])}`],
    ['21 ids', `agentdesk: posted ${b64(Array.from({ length: 21 }, (_, i) => `${i}`))}`],
    ['an oversized line', `agentdesk: posted ${'A'.repeat(4100)}`],
  ])('posted: %s yields empty ids and empty text', (_name, line) => {
    expect(parseLogLine(line)).toEqual(empty);
  });

  it('posted: accepts 20 ids of 64 characters', () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i).padEnd(64, 'x'));
    const line = `agentdesk: posted ${b64(ids)}`;
    expect(line.length).toBeLessThanOrEqual(4096);
    expect(parseLogLine(line).postedCommentIds).toEqual(ids);
  });
});
