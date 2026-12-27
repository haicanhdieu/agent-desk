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

describe('plugin lines', () => {
  it.each(['gate-plugin', '@acme/review', '@acme/review@1.2.0', 'is-number@?1', 'B_2.x@Acme'])(
    'reads the package id %s as installed and as failed',
    (id) => {
      for (const state of ['installed', 'failed'] as const) {
        expect(parseLogLine(`agentdesk: plugin ${state} ${id}`)).toMatchObject({
          kind: `plugin_${state}`,
          pluginId: id,
        });
      }
    },
  );

  it.each(['https://u:tok@host.example/r.git', 'a/b', '@acme/a/b', 'two words', 'x'.repeat(130)])(
    'keeps a line with %s as plain text',
    (id) => {
      for (const state of ['installed', 'failed']) {
        expect(parseLogLine(`agentdesk: plugin ${state} ${id}`).kind).toBe('text');
      }
    },
  );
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

  const digest = (c: string) => c.repeat(64);

  it('posted line with ids and command digests parses', () => {
    const parsed = parseLogLine(`agentdesk: posted ${b64({ ids: ['1', '2'], commands: [digest('a'), digest('0')] })}`);
    expect(parsed).toEqual({
      kind: 'posted_comments',
      text: '',
      postedCommentIds: ['1', '2'],
      postedCommandDigests: [digest('a'), digest('0')],
    });
  });

  it('posted: the largest object line (20 ids of 64 characters, 16 digests) parses within the line cap', () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i).padEnd(64, 'x'));
    const commands = Array.from({ length: 16 }, (_, i) => i.toString(16).repeat(64));
    const line = `agentdesk: posted ${b64({ ids, commands })}`;
    expect(line.length).toBeLessThanOrEqual(4096);
    expect(parseLogLine(line).postedCommentIds).toEqual(ids);
  });

  it.each([
    ['a digest that is not hex', { ids: ['1', '2'], commands: ['z'.repeat(64)] }],
    ['an upper-case digest', { ids: ['1', '2'], commands: ['A'.repeat(64)] }],
    ['a short digest', { ids: ['1', '2'], commands: ['a'.repeat(63)] }],
    ['no digests', { ids: ['1', '2'], commands: [] }],
    ['17 digests', { ids: ['1', '2'], commands: Array.from({ length: 17 }, () => digest('a')) }],
    ['one id', { ids: ['1'], commands: [digest('a')] }],
    ['21 ids', { ids: Array.from({ length: 21 }, (_, i) => `${i}`), commands: [digest('a')] }],
    ['a missing commands field', { ids: ['1', '2'] }],
    ['an extra field', { ids: ['1', '2'], commands: [digest('a')], x: 1 }],
    ['a bad id', { ids: ['1', 'a b'], commands: [digest('a')] }],
  ])('a posted object with %s stores nothing', (_name, value) => {
    expect(parseLogLine(`agentdesk: posted ${b64(value)}`)).toEqual(empty);
  });

  it('posted: accepts 20 ids of 64 characters', () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i).padEnd(64, 'x'));
    const line = `agentdesk: posted ${b64(ids)}`;
    expect(line.length).toBeLessThanOrEqual(4096);
    expect(parseLogLine(line).postedCommentIds).toEqual(ids);
  });
});

describe('change request line', () => {
  const empty = { kind: 'change_requests', text: '', changeRequestRefs: [] };
  const link = 'https://hosty.test/acme/app/pull/5';

  it('change request: parses the reported links and refs and nothing else', () => {
    const parsed = parseLogLine(`agentdesk: change-request ${b64([link, '12'])}`);
    expect(parsed).toEqual({ kind: 'change_requests', text: '', changeRequestRefs: [link, '12'] });
  });

  it('change request: 5 strings of 500 characters are accepted', () => {
    const values = Array.from({ length: 5 }, () => '\u20ac'.repeat(500));
    expect(parseLogLine(`agentdesk: change-request ${b64(values)}`).changeRequestRefs).toEqual(values);
  });

  it.each([
    ['6 strings', `agentdesk: change-request ${b64(['1', '2', '3', '4', '5', '6'])}`],
    ['a 501-character string', `agentdesk: change-request ${b64(['a'.repeat(501)])}`],
    ['an empty string', `agentdesk: change-request ${b64([''])}`],
    ['no strings', `agentdesk: change-request ${b64([])}`],
    ['a number', `agentdesk: change-request ${b64([1])}`],
    ['not an array', `agentdesk: change-request ${b64({ a: 1 })}`],
    ['malformed base64', 'agentdesk: change-request !!!'],
    ['an oversized line', `agentdesk: change-request ${'A'.repeat(20_100)}`],
  ])('change request: %s yields an empty list and empty text', (_name, line) => {
    expect(parseLogLine(line)).toEqual(empty);
  });
});

describe('created change request lines', () => {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');

  it('reads the links apart from the change-request line', () => {
    expect(parseLogLine(`agentdesk: change-request-created ${b64(['https://code.example/pull/1'])}`)).toMatchObject({
      kind: 'created_change_requests',
      createdChangeRequestLinks: ['https://code.example/pull/1'],
    });
  });

  it.each(['%%%', b64('not a list'), b64(Array.from({ length: 6 }, () => 'x'))])('yields none for %s', (body) => {
    expect(parseLogLine(`agentdesk: change-request-created ${body}`).createdChangeRequestLinks).toEqual([]);
  });
});
