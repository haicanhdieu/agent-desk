import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  AGENT_CAPABILITIES,
  BOARD_CAPABILITIES,
  CODE_CAPABILITIES,
  defineBrokerGate,
} from '../src/testkit/broker-gate';

const run = { repoPath: 'acme/widgets', ticketRef: '12', boardPath: null };
const command = { run: 'true', expect: 'ok' };

describe('broker gate spec contract', () => {
  it('names the required capabilities of each kind', () => {
    expect(CODE_CAPABILITIES).toEqual([
      'clone',
      'fetch',
      'push',
      'issue_read',
      'issue_comment',
      'change_read',
      'change_create',
      'change_edit',
      'change_comment',
      'public_read_elsewhere',
      'other_repo_gets_no_credential',
    ]);
    expect(BOARD_CAPABILITIES).toEqual([
      'ticket_read',
      'comments_read',
      'comment_post',
      'other_ticket_gets_no_credential',
    ]);
    expect(AGENT_CAPABILITIES).toEqual(['sign_in_and_turn', 'tool_call', 'resume_turn']);
  });

  it('returns its argument', () => {
    const spec = { kind: 'login' } as const;
    expect(defineBrokerGate(spec)).toBe(spec);
  });

  it('will not typecheck a code case without a push command', () => {
    const commands = {
      clone: command,
      fetch: command,
      issue_read: command,
      issue_comment: command,
      change_read: command,
      change_create: command,
      change_edit: command,
      change_comment: command,
      public_read_elsewhere: command,
      other_repo_gets_no_credential: command,
    };
    const spec = defineBrokerGate({
      kind: 'code',
      hosts: [],
      repos: [],
      // @ts-expect-error `push` is missing
      cases: [{ name: 'token', method: 'token', credential: {}, config: {}, run, commands }],
    });
    expect(spec.kind).toBe('code');
  });

  it('imports no test runner: the worker image loads gate specs', () => {
    const source = readFileSync(fileURLToPath(new URL('../src/testkit/broker-gate.ts', import.meta.url)), 'utf8');
    expect(source).not.toContain('vitest');
  });
});
