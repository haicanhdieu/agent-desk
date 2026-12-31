import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'copilot-hooks', 'events.jsonl');
const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';
const HIDDEN_COMMENT_REFUSAL =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';
const UNREADABLE_CREATE_REFUSAL =
  'This command creates a change request, but its link could not be read from the output, so Agent Desk cannot link it to this run and a command in it would not start. Nothing was created. Run the create command on its own, with visible output. Hiding only errors with `2>/dev/null` is fine.';
const CANARY = 'fake-credential-canary-0000';

type Event = Record<string, unknown>;

const events = async (): Promise<Event[]> =>
  (await readFile(fixtureFile, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Event);
const recorded = async (name: string, where: (e: Event) => boolean = () => true): Promise<Event> => {
  const found = (await events()).find((e) => e.hook_event_name === name && where(e));
  if (!found) throw new Error(`no recorded ${name}`);
  return found;
};
const tool = (name: string) => (e: Event) => e.tool_name === name;
const main = (e: Event) => e.agent_id === undefined;
const child = (e: Event) => e.agent_id !== undefined;

let root: string;
let stateDir: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'copilot-hook-'));
  stateDir = join(root, 'state');
  out = join(root, 'out.log');
});

const feed = (input: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, [hook], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      AGENTDESK_STATE_DIR: stateDir,
      AGENTDESK_STATUS_OUT: out,
      AGENTDESK_RUN_DIR: join(root, 'run'),
      ...env,
    },
  });
const send = (event: Event, env?: Record<string, string>) => feed(JSON.stringify(event), env);

const declare = async (state: string, summary: string) => {
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'state.json');
  const prev = existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Event) : {};
  await writeFile(file, JSON.stringify({ ...prev, declared: { state, summary } }));
};

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const rawLines = async () => (existsSync(out) ? (await readFile(out, 'utf8')).split('\n').filter(Boolean) : []);
const lines = async () => (await rawLines()).filter((l) => l.startsWith('agentdesk: state '));

const stop = (active: boolean) => recorded('Stop', (e) => main(e) && e.stop_hook_active === active);
const failure = async (error_context: string, recoverable: boolean) => ({
  ...(await recorded('ErrorOccurred')),
  error_context,
  recoverable,
});

describe('copilot hook state lines', () => {
  it('SessionStart prints no state and marks the pod as past its startup screens', async () => {
    const r = send(await recorded('SessionStart'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([]);
    expect(existsSync(join(root, 'run', 'hook-seen'))).toBe(true);
  });

  it('a turn that starts is working', async () => {
    send(await recorded('UserPromptSubmit'));
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('a model call error that cannot be recovered is needs_input error', async () => {
    send(await failure('model_call', false));
    expect(await lines()).toEqual(['agentdesk: state needs_input error -']);
  });

  // The CLI marks every refusal it was recorded with as recoverable, and then fires no Stop.
  it.each(['unauthorized', 'model_not_supported'])(
    'the recorded %s model call error is needs_input error',
    async (code) => {
      const event = await recorded('ErrorOccurred', (e) => JSON.stringify(e.error).includes(code));
      expect(event.recoverable).toBe(true);
      send(event);
      expect(await lines()).toEqual(['agentdesk: state needs_input error -']);
    },
  );

  it('a tool call after a model call error is working again', async () => {
    send(await recorded('ErrorOccurred'));
    send(await recorded('PreToolUse'));
    expect(await lines()).toEqual(['agentdesk: state needs_input error -', 'agentdesk: state working']);
  });

  it.each([
    ['tool_execution', false],
    ['system', false],
    ['user_input', false],
  ])('an error in %s with recoverable %s changes nothing', async (context, recoverable) => {
    send(await failure(context, recoverable));
    expect(await lines()).toEqual([]);
    expect(existsSync(join(stateDir, 'state.json'))).toBe(false);
  });

  it('a turn that ends with nothing declared asks for one more turn, then needs_input undeclared', async () => {
    const first = send(await stop(false));
    expect(JSON.parse(first.stdout)).toEqual({ decision: 'block', reason: BLOCK_REASON });
    expect(await lines()).toEqual([]);
    const second = send(await stop(true));
    expect(second.stdout).toBe('');
    expect(await lines()).toEqual(['agentdesk: state needs_input undeclared -']);
  });

  it.each(['done', 'needs_input'])('a declared %s wins at the end of a turn', async (state) => {
    await declare(state, 'shipped');
    expect(send(await stop(false)).stdout).toBe('');
    expect(await lines()).toEqual([`agentdesk: state ${state} declared ${b64('shipped')}`]);
  });

  it('a new turn drops an earlier declaration', async () => {
    await declare('done', 'old');
    send(await recorded('UserPromptSubmit'));
    send(await stop(true));
    expect((await lines()).at(-1)).toBe('agentdesk: state needs_input undeclared -');
  });

  it("a subagent's own turn does not end the run's turn or drop its declaration", async () => {
    await declare('done', 'kept');
    send(await recorded('UserPromptSubmit', child));
    expect(send(await recorded('Stop', child)).stdout).toBe('');
    send({ ...(await failure('model_call', false)), agent_id: 'child' });
    expect(await lines()).toEqual([]);
    send(await stop(false));
    expect(await lines()).toEqual([`agentdesk: state done declared ${b64('kept')}`]);
  });

  it('a tool call is working, printed once', async () => {
    send(await recorded('PreToolUse'));
    send(await recorded('PreToolUse'));
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('a question to the person is needs_input with its text, and working after the answer', async () => {
    send(await recorded('PreToolUse', tool('AskUserQuestion')));
    const asked = `agentdesk: state needs_input question ${b64('Which colour?')}`;
    expect(await lines()).toEqual([asked]);
    send(await recorded('PostToolUse', tool('AskUserQuestion')));
    expect(await lines()).toEqual([asked, 'agentdesk: state working']);
  });

  it('a payload that is not a JSON object changes nothing and exits 0', async () => {
    for (const input of ['{not json', '[1]', 'null']) {
      const r = feed(input);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe('');
    }
    expect(await rawLines()).toEqual([]);
    expect(existsSync(join(stateDir, 'state.json'))).toBe(false);
  });

  it('a credential in a prompt, an error or a tool payload is in no line the hook adds', async () => {
    send({ ...(await recorded('UserPromptSubmit')), prompt: CANARY });
    send({ ...(await recorded('PreToolUse')), tool_input: { command: `echo ${CANARY}` } });
    send({ ...(await recorded('PostToolUse')), tool_result: { text_result_for_llm: CANARY } });
    send({ ...(await failure('model_call', false)), error: { message: CANARY } });
    const all = (await rawLines()).filter((l) => !l.startsWith('agentdesk: transcript '));
    expect(all.length).toBeGreaterThan(0);
    const decoded = all.map((l) => l + Buffer.from(l.split(' ').at(-1) ?? '', 'base64').toString('utf8')).join('\n');
    expect(decoded).not.toContain(CANARY);
  });
});

describe('copilot hook transcript path', () => {
  const session = '11111111-1111-4111-8111-111111111111';
  it('a payload without a transcript path reads the log of its own session', async () => {
    const dir = join(root, '.copilot', 'session-state', session);
    await mkdir(dir, { recursive: true });
    const row = { type: 'user.message', id: 'u1', data: { content: 'hello' } };
    await writeFile(join(dir, 'events.jsonl'), `${JSON.stringify(row)}\n`);
    send(await recorded('PostToolUse'));
    expect((await rawLines()).filter((l) => l.startsWith('agentdesk: transcript '))).toHaveLength(1);
  });
});

describe('copilot hook comment guard and reports', () => {
  const env = { AGENTDESK_COMMENT_COMMANDS: JSON.stringify([{ words: ['gh', 'pr', 'comment'] }]) };
  const gh = (e: Event) => JSON.stringify(e.tool_input).includes('gh pr comment');
  const comment = async (command: string) => ({ ...(await recorded('PreToolUse', gh)), tool_input: { command } });
  const denied = (reason: string) => ({ permissionDecision: 'deny', permissionDecisionReason: reason });

  it('a hidden comment command is denied with the shared reason', async () => {
    const r = send(await comment('gh pr comment 1 --body x > /dev/null'), env);
    expect(JSON.parse(r.stdout)).toEqual(denied(HIDDEN_COMMENT_REFUSAL));
  });

  it('a hidden change request is denied with the shared reason', async () => {
    const r = send(await comment('gh pr create --fill > /dev/null'), {
      AGENTDESK_CHANGE_REQUEST_CREATES: '1',
      AGENTDESK_CHANGE_REQUEST_COMMANDS: JSON.stringify([
        { words: ['gh', 'pr', 'create'], link: 'https://example\\.test/pr/\\d+', creates: true },
      ]),
    });
    expect(JSON.parse(r.stdout)).toEqual(denied(UNREADABLE_CREATE_REFUSAL));
  });

  it('a visible comment passes', async () => {
    const r = send(await comment('gh pr comment 1 --body "visible text"'), env);
    expect(r.stdout).toBe('');
  });

  it('a comment call that shows a new id prints one posted line', async () => {
    const after = await recorded('PostToolUse', gh);
    send(
      { ...after, tool_result: { text_result_for_llm: 'https://example.test/pr/1#issuecomment-42' } },
      { AGENTDESK_COMMENT_ID_SHAPES: JSON.stringify([{ kind: 'link', pattern: '#issuecomment-(\\d+)' }]) },
    );
    expect((await rawLines()).filter((l) => l.startsWith('agentdesk: posted '))).toEqual([
      `agentdesk: posted ${b64('["42"]')}`,
    ]);
  });
});
