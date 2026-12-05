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
