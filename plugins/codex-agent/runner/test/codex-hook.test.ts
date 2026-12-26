import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureFile = join(import.meta.dirname, 'fixtures', 'codex-hooks', 'events.jsonl');
const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';

const HIDDEN_COMMENT_REFUSAL =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';
type Event = Record<string, unknown>;

/** The recorded events of the spike, by hook_event_name. */
const recorded = async (): Promise<Record<string, Event>> => {
  const byName: Record<string, Event> = {};
  for (const line of (await readFile(fixtureFile, 'utf8')).split('\n').filter(Boolean)) {
    const e = JSON.parse(line) as Event;
    byName[String(e.hook_event_name)] = e;
  }
  return byName;
};

let root: string;
let stateDir: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-hook-'));
  stateDir = join(root, 'state');
  out = join(root, 'out.log');
});

const feed = (input: string) =>
  spawnSync(process.execPath, [hook], {
    input,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: root,
      AGENTDESK_STATE_DIR: stateDir,
      AGENTDESK_STATUS_OUT: out,
      AGENTDESK_RUN_DIR: join(root, 'run'),
    },
  });

const send = async (name: string, patch: Event = {}) => feed(JSON.stringify({ ...(await recorded())[name], ...patch }));

// Mirrors what `agentdesk-status` writes, without depending on it.
const declare = async (state: string, summary: string) => {
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'state.json');
  const prev = existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Event) : {};
  await writeFile(file, JSON.stringify({ ...prev, declared: { state, summary } }));
};

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const rawLines = async () => (existsSync(out) ? (await readFile(out, 'utf8')).split('\n').filter(Boolean) : []);
const ACTIVITY = 'agentdesk: activity ';
/** The status lines; the activity lines have their own cases below. */
const lines = async () => (await rawLines()).filter((l) => !l.startsWith(ACTIVITY));
const activityLines = async () =>
  (await rawLines())
    .filter((l) => l.startsWith(ACTIVITY))
    .map(
      (l) => JSON.parse(Buffer.from(l.slice(ACTIVITY.length), 'base64').toString('utf8')) as Record<string, unknown>,
    );

describe('codex hook: recorded spike events map to the Claude hook statuses', () => {
  it('SessionStart and SessionEnd print nothing', async () => {
    expect((await send('SessionStart')).status).toBe(0);
    expect((await send('SessionEnd')).status).toBe(0);
    expect(await lines()).toEqual([]);
  });

  it('UserPromptSubmit is working', async () => {
    const r = await send('UserPromptSubmit');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('a declared done at Stop is done declared, and is consumed', async () => {
    await send('UserPromptSubmit');
    await declare('done', 'All finished');
    const r = await send('Stop');
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: state done declared ${b64('All finished')}`,
    ]);
    // The declaration is used up: the next Stop blocks again.
    expect((await send('Stop')).stdout).toContain('"decision":"block"');
  });

  it('a declared needs_input at Stop is needs_input declared', async () => {
    await declare('needs_input', 'Which branch?');
    await send('Stop');
    expect(await lines()).toEqual([`agentdesk: state needs_input declared ${b64('Which branch?')}`]);
  });

  it("ignores Codex's side thread (no transcript): the declaration stays and nothing is printed or blocked", async () => {
    // The thread-title request runs in a session of its own that shares the state dir with the main one.
    const side = { session_id: 'side-thread', transcript_path: null };
    await send('UserPromptSubmit');
    await declare('done', 'All finished');
    expect((await send('UserPromptSubmit', side)).status).toBe(0);
    expect((await send('Stop', side)).stdout).toBe('');
    expect((await send('Stop', { ...side, stop_hook_active: true })).stdout).toBe('');
    await send('Stop');
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: state done declared ${b64('All finished')}`,
    ]);
  });

  it('Stop with nothing declared blocks once with the declare-first reason and prints no status', async () => {
    const r = await send('Stop');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ decision: 'block', reason: BLOCK_REASON });
    expect(await lines()).toEqual([]);
  });

  it('Stop again with nothing declared (stop_hook_active) is needs_input undeclared with the last message', async () => {
    const r = await send('Stop', { stop_hook_active: true });
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([`agentdesk: state needs_input undeclared ${b64('Hello from mock')}`]);
  });

  it('PermissionRequest is needs_input approval, once', async () => {
    await send('UserPromptSubmit');
    const request = { hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { description: 'Run npm' } };
    await send('UserPromptSubmit', request);
    await send('UserPromptSubmit', request);
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: state needs_input approval ${b64('Run npm')}`,
    ]);
  });

  it('a tool call after an approval request is working again, and repeated tool calls print working once', async () => {
    const tool = { hook_event_name: 'PreToolUse', tool_name: 'Bash' };
    await send('UserPromptSubmit', { hook_event_name: 'PermissionRequest', tool_input: { command: 'ls' } });
    await send('UserPromptSubmit', { hook_event_name: 'PostToolUse', tool_name: 'Bash' });
    await send('UserPromptSubmit', tool);
    await send('UserPromptSubmit', tool);
    expect(await lines()).toEqual([`agentdesk: state needs_input approval ${b64('ls')}`, 'agentdesk: state working']);
  });

  it('creates hook-seen on the first hook of any kind', async () => {
    await send('SessionStart');
    expect(existsSync(join(root, 'run', 'hook-seen'))).toBe(true);
  });

  it('ignores input that is not a JSON object', async () => {
    expect(feed('not json').status).toBe(0);
    expect(feed('[1]').status).toBe(0);
    expect(await lines()).toEqual([]);
  });

  it('note text is one line, control characters removed, capped', async () => {
    await send('Stop', { stop_hook_active: true, last_assistant_message: `a\nb${'x'.repeat(2000)}` });
    const [line] = await lines();
    const note = Buffer.from(line!.split(' ').at(-1)!, 'base64').toString('utf8');
    expect(note.startsWith('a b')).toBe(true);
    expect(note.length).toBe(1000);
  });
});

describe('codex hook pushed branches (ADR-0108)', () => {
  const declareWith = async (pushedBranches: unknown) => {
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, 'state.json'),
      JSON.stringify({ declared: { state: 'done', summary: 'All finished', pushedBranches } }),
    );
  };

  it('prints the pushed line just before the declared line', async () => {
    await send('UserPromptSubmit');
    await declareWith(['fix/login']);
    await send('Stop');
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: pushed ${b64(JSON.stringify(['fix/login']))}`,
      `agentdesk: state done declared ${b64('All finished')}`,
    ]);
  });

  it('prints nothing extra without pushedBranches, or when none is a plain ref name', async () => {
    await send('UserPromptSubmit');
    await declare('done', 'All finished');
    await send('Stop');
    await declareWith(['a b', 5]);
    await send('Stop');
    expect((await lines()).filter((l) => l.startsWith('agentdesk: pushed'))).toEqual([]);
  });
});

describe('codex hook activity step', () => {
  const postToolUse = JSON.stringify({
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'ls' },
  });

  it('the first hook of a run sends a caps-only line even when it has no op, and later hooks send none', async () => {
    expect(feed(postToolUse).status).toBe(0);
    const first = await activityLines();
    expect(first).toHaveLength(1);
    expect(first[0]).toEqual({
      v: 1,
      caps: { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' },
      ops: [],
    });
    feed(postToolUse);
    expect(await activityLines()).toHaveLength(1);
  });
});

describe('codex hook state lock', () => {
  it('waits for the state lock held by another hook process, then writes', async () => {
    await mkdir(stateDir, { recursive: true });
    const lock = join(stateDir, 'hook.lock');
    await writeFile(lock, '');
    const child = spawn(process.execPath, [hook], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
      },
    });
    const done = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit' }));
    await new Promise((r) => setTimeout(r, 400));
    expect(await lines()).toEqual([]);
    await rm(lock);
    expect(await done).toBe(0);
    expect(await lines()).toEqual(['agentdesk: state working']);
    expect(existsSync(lock)).toBe(false);
  });
});

const DEV_REVIEW_DIGEST = createHash('sha256').update('dev-review', 'utf8').digest('hex');

describe('codex hook posted comment claims', () => {
  const shapes = JSON.stringify([{ kind: 'link', pattern: '#issuecomment-(\\d+)' }]);
  const sendClaim = async (patch: Event = {}) =>
    spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ ...(await recorded()).PostToolUse, ...patch }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_COMMENT_ID_SHAPES: shapes,
      },
    });
  const posted = async () => (await rawLines()).filter((l) => l.startsWith('agentdesk: posted'));

  it('a gh comment PostToolUse prints one posted line and no tool output', async () => {
    const r = await sendClaim();
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await posted()).toEqual([`agentdesk: posted ${b64(JSON.stringify(['1234567890']))}`]);
    expect((await rawLines()).join('\n')).not.toContain('acme/widgets');
  });

  it('a list of comments PostToolUse prints no posted line', async () => {
    const r = await sendClaim({
      tool_input: { command: 'gh pr view 7 --comments' },
      tool_response: 'x#issuecomment-11 y#issuecomment-12',
    });
    expect(r.status).toBe(0);
    expect(await posted()).toEqual([]);
  });

  it('a two-comment call with a command word prints one posted object line', async () => {
    const r = await sendClaim({
      tool_input: { command: 'gh issue comment 641 -F n.md && gh pr comment 644 --body "/dev-review"' },
      tool_response: 'x#issuecomment-501 y#issuecomment-502',
    });
    expect(r.status).toBe(0);
    expect(await posted()).toEqual([
      `agentdesk: posted ${b64(JSON.stringify({ ids: ['501', '502'], commands: [DEV_REVIEW_DIGEST] }))}`,
    ]);
  });

  it('a PostToolUse with no result prints no posted line', async () => {
    const r = await sendClaim({ tool_response: undefined });
    expect(r.status).toBe(0);
    expect(await posted()).toEqual([]);
  });
});

describe('codex hook comment guard', () => {
  const rules = JSON.stringify([{ words: ['hosty', 'pr', 'comment'] }]);
  const call = async (command: string, { file = hook, commands = rules, tool = 'Bash' } = {}) => {
    const input = JSON.parse(await readFile(join(fixtureFile, '..', 'pre-tool-shell-recorded.json'), 'utf8')) as Event;
    return spawnSync(process.execPath, [file], {
      input: JSON.stringify({ ...input, tool_name: tool, tool_input: { command } }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_COMMENT_COMMANDS: commands,
      },
    });
  };
  const allowed = (r: ReturnType<typeof spawnSync>) => {
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
  };

  it('comment guard: a hidden comment command is refused with the message', async () => {
    const r = await call('hosty pr comment 5 --body x >/dev/null');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: HIDDEN_COMMENT_REFUSAL,
      },
    });
    expect(await activityLines()).toEqual([]);
  });

  it('comment guard: a patch that holds a hidden comment command is allowed', async () => {
    const patch = [
      '*** Begin Patch',
      '*** Update File: run.sh',
      '@@',
      ' hosty pr comment 5 --body x >/dev/null',
      '+hosty pr comment 6 --body y >/dev/null',
      '*** End Patch',
    ].join('\n');
    allowed(await call(patch, { tool: 'apply_patch' }));
  });

  it('comment guard: a visible one prints nothing', async () => {
    allowed(await call('hosty pr comment 5 --body x'));
    expect(await activityLines()).not.toEqual([]);
  });

  it('comment guard: 2>/dev/null is allowed', async () => {
    allowed(await call('hosty pr comment 5 --body x 2>/dev/null'));
  });

  it('comment guard: a missing module blocks nothing', async () => {
    // The hook and its own files, installed without the shared modules.
    const dir = join(root, 'lib', 'codex');
    await mkdir(dir, { recursive: true });
    for (const name of ['hook.mjs', 'activity.mjs', 'transcript.mjs']) {
      await copyFile(join(hook, '..', name), join(dir, name));
    }
    allowed(await call('hosty pr comment 5 --body x >/dev/null', { file: join(dir, 'hook.mjs') }));
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('comment guard: no rules blocks nothing', async () => {
    allowed(await call('hosty pr comment 5 --body x >/dev/null', { commands: '' }));
  });
});

describe('codex hook change request report', () => {
  const changeRules = JSON.stringify([
    { words: ['hosty', 'pr', 'edit'], link: 'https://hosty\\.test/pull/\\d+', ref: '\\d+' },
  ]);
  const call = async (event: string, command: string, tool = 'Bash') => {
    const input = JSON.parse(await readFile(join(fixtureFile, '..', 'pre-tool-shell-recorded.json'), 'utf8')) as Event;
    return spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        ...input,
        tool_name: tool,
        hook_event_name: event,
        tool_input: { command },
        tool_response: '',
      }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_CHANGE_REQUEST_COMMANDS: changeRules,
      },
    });
  };
  const reported = async () => (await lines()).filter((l) => l.startsWith('agentdesk: change-request '));

  it('change request: a PostToolUse reports the one the command edited', async () => {
    const r = await call('PostToolUse', 'hosty pr edit 12 >/dev/null');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await reported()).toEqual([
      `agentdesk: change-request ${Buffer.from(JSON.stringify(['12'])).toString('base64')}`,
    ]);
  });

  it('change request: a patch that holds a change request command reports nothing', async () => {
    const patch = ['*** Begin Patch', '*** Update File: run.sh', '@@', ' hosty pr edit 12', '*** End Patch'].join('\n');
    const r = await call('PostToolUse', patch, 'apply_patch');
    expect(r.status).toBe(0);
    expect(await reported()).toEqual([]);
  });

  it('change request: nothing is reported before the tool ran', async () => {
    await call('PreToolUse', 'hosty pr edit 12');
    expect(await reported()).toEqual([]);
  });
});
