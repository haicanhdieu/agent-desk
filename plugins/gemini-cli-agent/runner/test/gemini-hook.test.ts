import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'gemini-hooks', 'events.jsonl');
const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';
const HIDDEN_COMMENT_REFUSAL =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';
const UNREADABLE_CREATE_REFUSAL =
  'This command creates a change request, but its link could not be read from the output, so Agent Desk cannot link it to this run and a command in it would not start. Nothing was created. Run the create command on its own, with visible output. Hiding only errors with `2>/dev/null` is fine.';
const CANARY = 'fake-credential-canary-0000';
// Records long Atomics.wait calls and returns at once, so no test waits for real. Short (lock) naps stay real.
const FAKE_SLEEP = `data:text/javascript,${encodeURIComponent(`
import { appendFileSync } from 'node:fs';
const real = Atomics.wait;
Atomics.wait = (a, i, v, ms) => {
  if (ms < 1000) return real(a, i, v, ms);
  appendFileSync(process.env.TEST_WAIT_LOG, ms + '\\n');
  return 'timed-out';
};
`)}`;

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

let root: string;
let stateDir: string;
let runDir: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'gemini-hook-'));
  stateDir = join(root, 'state');
  runDir = join(root, 'run');
  out = join(root, 'out.log');
});

const feed = (input: string, env: Record<string, string> = {}) =>
  spawnSync(process.execPath, ['--import', FAKE_SLEEP, hook], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      AGENTDESK_STATE_DIR: stateDir,
      AGENTDESK_STATUS_OUT: out,
      AGENTDESK_RUN_DIR: runDir,
      TEST_WAIT_LOG: join(root, 'waits'),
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
const waits = async () =>
  existsSync(join(root, 'waits'))
    ? (await readFile(join(root, 'waits'), 'utf8')).split('\n').filter(Boolean).map(Number)
    : [];

const noText = () => recorded('AfterAgent', (e) => e.prompt_response === '[no response text]');
const withText = (active: boolean) =>
  recorded('AfterAgent', (e) => e.prompt_response !== '[no response text]' && e.stop_hook_active === active);

describe('gemini hook state lines', () => {
  it('SessionStart prints no state and marks the pod as past its startup screens', async () => {
    const r = send(await recorded('SessionStart'));
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([]);
    expect(existsSync(join(runDir, 'hook-seen'))).toBe(true);
  });

  it('a turn that starts is working', async () => {
    send(await recorded('BeforeAgent'));
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('a refused key with no declared state is needs_input error and asks for no further turn', async () => {
    const r = send(await noText());
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual(['agentdesk: state needs_input error -']);
  });

  it('a turn with text and nothing declared asks for one more turn, once', async () => {
    const first = send(await withText(false));
    expect(JSON.parse(first.stdout)).toEqual({ decision: 'deny', reason: BLOCK_REASON });
    expect(await lines()).toEqual([]);

    const again = await withText(true);
    const second = send(again);
    expect(second.stdout).toBe('');
    const note = String(again.prompt_response)
      .replace(/[\p{Cc}]+/gu, ' ')
      .trim();
    expect(await lines()).toEqual([`agentdesk: state needs_input undeclared ${b64(note)}`]);
  });

  it.each(['done', 'needs_input'])('a declared %s wins over a turn with text and one without', async (state) => {
    for (const event of [await withText(false), await noText()]) {
      await declare(state, 'shipped');
      expect(send(event).stdout).toBe('');
    }
    const line = `agentdesk: state ${state} declared ${b64('shipped')}`;
    expect(await lines()).toEqual([line, line]);
  });

  it('a new turn drops an earlier declaration', async () => {
    await declare('done', 'old');
    send(await recorded('BeforeAgent'));
    send(await noText());
    expect((await lines()).at(-1)).toBe('agentdesk: state needs_input error -');
  });

  it('a tool call is working, printed once', async () => {
    send(await recorded('BeforeTool'));
    send(await recorded('BeforeTool'));
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  // The CLI's yolo policy still asks a person for ask_user; BeforeTool fires before that dialog, AfterTool after it.
  it('ask_user is needs_input with its question while the person is asked, and working after the answer', async () => {
    const ask = { tool_name: 'ask_user', tool_input: { questions: [{ question: 'Which branch?' }] } };
    send(await recorded('BeforeTool'));
    send({ ...(await recorded('BeforeTool')), ...ask });
    const asked = ['agentdesk: state working', `agentdesk: state needs_input question ${b64('Which branch?')}`];
    expect(await lines()).toEqual(asked);
    send({ ...(await recorded('AfterTool')), ...ask });
    expect(await lines()).toEqual([...asked, 'agentdesk: state working']);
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

  it('a credential in the prompt or a tool payload is in no state or activity line', async () => {
    send({ ...(await recorded('BeforeAgent')), prompt: CANARY });
    send({ ...(await recorded('BeforeTool')), tool_input: { command: `echo ${CANARY}` } });
    send({ ...(await recorded('AfterTool')), tool_response: { llmContent: CANARY } });
    send({ ...(await noText()), prompt: CANARY });
    const all = (await rawLines()).filter((l) => !l.startsWith('agentdesk: transcript '));
    expect(all.length).toBeGreaterThan(0);
    const decoded = all.map((l) => l + Buffer.from(l.split(' ').at(-1) ?? '', 'base64').toString('utf8')).join('\n');
    expect(decoded).not.toContain(CANARY);
  });
});

describe('gemini hook resume wait', () => {
  const marker = () => join(runDir, 'gemini-resume-wait');
  const mark = async () => {
    await mkdir(runDir, { recursive: true });
    await writeFile(marker(), '');
  };

  it('with the marker, the first prompt waits at least 4 seconds, below the hook timeout, and no later one does', async () => {
    await mark();
    const event = await recorded('BeforeAgent');
    expect(send(event).status).toBe(0);
    const [waited, ...more] = await waits();
    expect(waited).toBeGreaterThanOrEqual(4000);
    expect(more).toEqual([]);
    expect(existsSync(marker())).toBe(false);
    send(event);
    expect(await waits()).toHaveLength(1);

    for (const file of ['managed-config.json', 'managed-config.vertex.json', 'managed-config.file.json']) {
      const settings = JSON.parse(await readFile(join(import.meta.dirname, '..', file), 'utf8')) as {
        hooks: { BeforeAgent: { hooks: { timeout: number }[] }[] };
      };
      const timeouts = settings.hooks.BeforeAgent.flatMap((g) => g.hooks.map((h) => h.timeout));
      expect(timeouts.length).toBeGreaterThan(0);
      for (const timeout of timeouts) expect(timeout).toBeGreaterThan((waited ?? Infinity) * 2);
    }
  });

  it('without the marker, a prompt does not wait', async () => {
    send(await recorded('BeforeAgent'));
    expect(await waits()).toEqual([]);
  });

  it('another event leaves the marker for the first prompt', async () => {
    await mark();
    send(await recorded('SessionStart'));
    expect(await waits()).toEqual([]);
    expect(existsSync(marker())).toBe(true);
  });
});

describe('gemini hook comment guard and reports', () => {
  const env = { AGENTDESK_COMMENT_COMMANDS: JSON.stringify([{ words: ['gh', 'pr', 'comment'] }]) };
  const comment = async (command: string) => ({
    ...(await recorded('BeforeTool', (e) => JSON.stringify(e.tool_input).includes('gh pr comment'))),
    tool_input: { command },
  });

  it('a hidden comment command is denied with the shared reason', async () => {
    const r = send(await comment('gh pr comment 1 --body x > /dev/null'), env);
    expect(JSON.parse(r.stdout)).toEqual({ decision: 'deny', reason: HIDDEN_COMMENT_REFUSAL });
  });

  it('a hidden change request is denied with the shared reason', async () => {
    const r = send(await comment('gh pr create --fill > /dev/null'), {
      AGENTDESK_CHANGE_REQUEST_CREATES: '1',
      AGENTDESK_CHANGE_REQUEST_COMMANDS: JSON.stringify([
        { words: ['gh', 'pr', 'create'], link: 'https://example\\.test/pr/\\d+', creates: true },
      ]),
    });
    expect(JSON.parse(r.stdout)).toEqual({ decision: 'deny', reason: UNREADABLE_CREATE_REFUSAL });
  });

  it('a visible comment passes', async () => {
    const r = send(await comment('gh pr comment 1 --body "visible text"'), env);
    expect(r.stdout).toBe('');
  });

  it('a comment call that shows a new id prints one posted line', async () => {
    const after = await recorded('AfterTool', (e) => JSON.stringify(e.tool_input).includes('gh pr comment'));
    send(
      { ...after, tool_response: { llmContent: 'https://example.test/pr/1#issuecomment-42' } },
      { AGENTDESK_COMMENT_ID_SHAPES: JSON.stringify([{ kind: 'link', pattern: '#issuecomment-(\\d+)' }]) },
    );
    expect((await rawLines()).filter((l) => l.startsWith('agentdesk: posted '))).toEqual([
      `agentdesk: posted ${b64('["42"]')}`,
    ]);
  });
});
