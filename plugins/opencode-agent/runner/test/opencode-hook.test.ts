import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import plugin, { consume } from '../hook.mjs';

const HIDDEN_COMMENT_REFUSAL =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';
const fixtureFile = join(import.meta.dirname, 'fixtures', 'opencode-hooks', 'events.jsonl');

type Event = { type: string; data: Record<string, unknown> };
const recorded = async (file = fixtureFile): Promise<Event[]> =>
  (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Event);

let root: string;
let env: Record<string, string>;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'opencode-hook-'));
  env = {
    AGENTDESK_STATE_DIR: join(root, 'state'),
    AGENTDESK_STATUS_OUT: join(root, 'out.log'),
    AGENTDESK_RUN_DIR: join(root, 'run'),
    // No transcript flush in the status tests.
    AGENTDESK_LIB_DIR: join(root, 'no-lib'),
  };
});

async function* feed(events: Event[]): AsyncGenerator<Event> {
  for (const e of events) yield e;
}
const run = (events: Event[]) => consume(feed(events), env) as Promise<void>;
const lines = async () =>
  existsSync(env.AGENTDESK_STATUS_OUT!)
    ? (await readFile(env.AGENTDESK_STATUS_OUT!, 'utf8')).split('\n').filter(Boolean)
    : [];
const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const ev = (type: string, data: Record<string, unknown> = {}): Event => ({
  type,
  data: { sessionID: 'ses_1', ...data },
});
const declare = async (state: string, summary: string) => {
  await mkdir(env.AGENTDESK_STATE_DIR!, { recursive: true });
  await writeFile(join(env.AGENTDESK_STATE_DIR!, 'state.json'), JSON.stringify({ declared: { state, summary } }));
};
// The shape the pinned CLI (opencode v2.4.1) sends: the Job.Info sits under `info` (recorded in background-jobs.jsonl).
const job = (id: string, status: string, sessionID = 'ses_1'): Event =>
  ev('experimental.job.updated', { info: { kind: 'shell', id, sessionID, status, shellID: id } });
// The Job.Subagent schema compiled into the pinned CLI (2.4.1): { kind: 'subagent', ...base, childSessionID, agent, description }.
const sub = (id: string, sessionID: string, childSessionID: string, status = 'running'): Event =>
  ev('experimental.job.updated', { info: { kind: 'subagent', id, sessionID, childSessionID, status } });

describe('opencode status plugin: recorded spike events map to the Claude hook statuses', () => {
  it('has the default-export shape OpenCode loads', () => {
    expect(typeof plugin.id).toBe('string');
    expect(plugin.id).not.toBe('');
    expect(typeof plugin.setup).toBe('function');
  });

  it('maps the two recorded sessions: working, undeclared stop, working, approval, working, undeclared stop', async () => {
    await run(await recorded());
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: state needs_input undeclared ${b64('pong')}`,
      'agentdesk: state working',
      `agentdesk: state needs_input approval ${b64('echo hi')}`,
      'agentdesk: state working',
      `agentdesk: state needs_input undeclared ${b64('done')}`,
    ]);
  });

  it('creates hook-seen at plugin start, before any event', async () => {
    await run([]);
    expect(existsSync(join(env.AGENTDESK_RUN_DIR!, 'hook-seen'))).toBe(true);
    expect(await lines()).toEqual([]);
  });

  it('a declared done at the end of the execution is done declared, and is consumed', async () => {
    await run([ev('session.execution.started')]);
    await declare('done', 'All finished');
    await run([ev('session.execution.succeeded')]);
    expect(await lines()).toEqual([
      'agentdesk: state working',
      `agentdesk: state done declared ${b64('All finished')}`,
    ]);
    await run([ev('session.execution.succeeded')]);
    expect((await lines()).at(-1)).toBe('agentdesk: state needs_input undeclared -');
  });

  it('an execution that ends while a background job runs is waiting background, then needs_input once the job ends', async () => {
    await run([
      ev('session.execution.started'),
      job('job_1', 'running'),
      job('job_2', 'running'),
      job('job_1', 'running'),
      ev('session.text.ended', { text: 'build started' }),
      ev('session.execution.succeeded'),
      job('job_1', 'completed'),
      job('job_2', 'cancelled'),
      // OpenCode starts a new execution to read each background result.
      ev('session.execution.started'),
      ev('session.text.ended', { text: 'all built' }),
      ev('session.execution.succeeded'),
    ]);
    expect(await lines()).toEqual([
      'agentdesk: state working',
      'agentdesk: state waiting background',
      'agentdesk: state working',
      `agentdesk: state needs_input undeclared ${b64('all built')}`,
    ]);
  });

  it('a declaration wins over a running background job', async () => {
    await run([ev('session.execution.started'), job('job_1', 'running')]);
    await declare('done', 'Shipped');
    await run([ev('session.execution.succeeded')]);
    expect((await lines()).at(-1)).toBe(`agentdesk: state done declared ${b64('Shipped')}`);
  });

  it('a new execution while waiting on background work is working again', async () => {
    await run([
      ev('session.execution.started'),
      job('job_1', 'running'),
      ev('session.execution.succeeded'),
      ev('session.execution.started'),
    ]);
    expect((await lines()).slice(-2)).toEqual(['agentdesk: state waiting background', 'agentdesk: state working']);
  });

  it('replays the recorded two-background-shell session: waiting until the last job is done', async () => {
    await run(await recorded(join(import.meta.dirname, 'fixtures', 'opencode-hooks', 'background-jobs.jsonl')));
    expect(await lines()).toEqual([
      'agentdesk: state working',
      'agentdesk: state waiting background',
      'agentdesk: state working',
      'agentdesk: state waiting background',
      'agentdesk: state working',
      `agentdesk: state needs_input undeclared ${b64('done')}`,
    ]);
  });

  it.each(['session.execution.failed', 'session.execution.interrupted'])(
    '%s while a background job runs is waiting background',
    async (type) => {
      await run([ev('session.execution.started'), job('job_1', 'running'), ev(type)]);
      expect((await lines()).at(-1)).toBe('agentdesk: state waiting background');
    },
  );

  it('a job of another session still counts: the run has one status', async () => {
    await run([ev('session.execution.started'), job('job_1', 'running', 'ses_2'), ev('session.execution.succeeded')]);
    expect((await lines()).at(-1)).toBe('agentdesk: state waiting background');
  });

  it('a foreground shell (a job that is only ever completed) leaves the run needs_input', async () => {
    await run([ev('session.execution.started'), job('job_1', 'completed'), ev('session.execution.succeeded')]);
    expect((await lines()).at(-1)).toBe(`agentdesk: state needs_input undeclared -`);
  });

  it('a job ending while the execution still runs does not change the status', async () => {
    await run([ev('session.execution.started'), job('job_1', 'running'), job('job_1', 'completed')]);
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('a late duplicate running event of a finished job does not strand the run', async () => {
    await run([
      ev('session.execution.started'),
      job('job_1', 'running'),
      job('job_1', 'completed'),
      job('job_1', 'running'),
      ev('session.execution.succeeded'),
    ]);
    expect((await lines()).at(-1)).toBe(`agentdesk: state needs_input undeclared -`);
  });

  it('an approval asked while waiting on a job is reported once; the job ending adds no second needs_input', async () => {
    await run([
      ev('session.execution.started'),
      job('job_1', 'running'),
      ev('session.execution.succeeded'),
      ev('permission.asked', { resources: ['rm -rf build'] }),
      job('job_1', 'completed'),
    ]);
    expect(await lines()).toEqual([
      'agentdesk: state working',
      'agentdesk: state waiting background',
      `agentdesk: state needs_input approval ${b64('rm -rf build')}`,
    ]);
  });

  it('an unrecorded job payload (no info, no id) is ignored', async () => {
    await run([
      ev('session.execution.started'),
      ev('experimental.job.updated', { status: 'running' }),
      ev('session.execution.succeeded'),
    ]);
    expect((await lines()).at(-1)).toBe(`agentdesk: state needs_input undeclared -`);
  });

  it('a declared needs_input is needs_input declared', async () => {
    await declare('needs_input', 'Which branch?');
    await run([ev('session.execution.succeeded')]);
    expect(await lines()).toEqual([`agentdesk: state needs_input declared ${b64('Which branch?')}`]);
  });

  it('a new execution drops an old declaration', async () => {
    await declare('done', 'stale');
    await run([ev('session.execution.started'), ev('session.execution.succeeded')]);
    expect((await lines()).at(-1)).toBe('agentdesk: state needs_input undeclared -');
  });

  it.each(['session.execution.failed', 'session.execution.interrupted'])(
    '%s ends the turn like a stop',
    async (type) => {
      await run([ev('session.execution.started'), ev('session.text.ended', { text: 'half way' }), ev(type)]);
      expect(await lines()).toEqual([
        'agentdesk: state working',
        `agentdesk: state needs_input undeclared ${b64('half way')}`,
      ]);
    },
  );

  it('an approval is reported once, and any reply (once, always, reject) is working again', async () => {
    const ask = ev('permission.asked', { id: 'per_1', action: 'shell', resources: ['npm test'] });
    await run([
      ask,
      ask,
      ev('permission.replied', { requestID: 'per_1', reply: 'reject' }),
      ev('permission.replied', { reply: 'once' }),
    ]);
    expect(await lines()).toEqual([
      `agentdesk: state needs_input approval ${b64('npm test')}`,
      'agentdesk: state working',
    ]);
  });

  it('an approval with no resources falls back to the action name', async () => {
    await run([ev('permission.asked', { action: 'edit' })]);
    expect(await lines()).toEqual([`agentdesk: state needs_input approval ${b64('edit')}`]);
  });

  it('a login or model prompt (no session event) and shutdown print nothing', async () => {
    await run([{ type: 'location.shutdown', data: {} }, ev('session.step.started'), ev('session.usage.updated')]);
    expect(await lines()).toEqual([]);
  });

  it('events that are not objects with a string type are ignored', async () => {
    await consume(feed([null, 'x', { type: 5 }, { data: {} }] as unknown as Event[]), env);
    expect(await lines()).toEqual([]);
  });

  it('note text is one line, control characters removed, capped at 1000', async () => {
    await run([ev('session.text.ended', { text: `a\nb${'x'.repeat(2000)}` }), ev('session.execution.succeeded')]);
    const [line] = await lines();
    const note = Buffer.from(line!.split(' ').at(-1)!, 'base64').toString('utf8');
    expect(note.startsWith('a b')).toBe(true);
    expect(note.length).toBe(1000);
  });

  it('asks the transcript adapter to flush when a turn ends', async () => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents', 'opencode'), { recursive: true });
    await writeFile(
      join(lib, 'agents', 'opencode', 'transcript.mjs'),
      "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.MARKER, process.argv[2]);",
    );
    env = { ...env, AGENTDESK_LIB_DIR: lib, MARKER: join(root, 'flushed') };
    await run([ev('session.execution.started'), ev('session.execution.succeeded')]);
    await expect.poll(() => existsSync(join(root, 'flushed'))).toBe(true);
    expect(await readFile(join(root, 'flushed'), 'utf8')).toBe('flush');
  });

  const stubFlushCounter = async () => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents', 'opencode'), { recursive: true });
    await writeFile(
      join(lib, 'agents', 'opencode', 'transcript.mjs'),
      "import { appendFileSync } from 'node:fs'; appendFileSync(process.env.MARKER, process.argv[2] + '\\n');",
    );
    env = { ...env, AGENTDESK_LIB_DIR: lib, MARKER: join(root, 'flushes'), AGENTDESK_USAGE_FLUSH_MS: '400' };
  };
  const flushCount = async () =>
    existsSync(join(root, 'flushes'))
      ? (await readFile(join(root, 'flushes'), 'utf8')).split('\n').filter(Boolean)
      : [];

  it('flushes usage during a turn on a finished step, without waiting for the execution to end', async () => {
    await stubFlushCounter();
    await run([ev('session.execution.started'), ev('session.step.ended', { sessionID: 'ses_001' })]);
    await expect.poll(flushCount).toEqual(['flush']);
  });

  it('limits step flushes: a burst gives one at once and one trailing flush, never more', async () => {
    await stubFlushCounter();
    await run(Array.from({ length: 30 }, () => ev('session.step.ended', { sessionID: 'ses_001' })));
    await expect.poll(async () => (await flushCount()).length).toBe(2);
    await new Promise((r) => setTimeout(r, 900));
    expect(await flushCount()).toHaveLength(2);
  });

  it('a turn end flushes at once even when a step flush is waiting for the gap', async () => {
    await stubFlushCounter();
    env = { ...env, AGENTDESK_USAGE_FLUSH_MS: '60000' };
    await run([
      ev('session.step.ended', { sessionID: 'ses_001' }),
      ev('session.step.ended', { sessionID: 'ses_001' }),
      ev('session.execution.succeeded'),
    ]);
    await expect.poll(async () => (await flushCount()).length).toBe(2);
  });

  // A flush that outlasts the gap and records when it starts and ends.
  const stubSlowFlush = async (gapMs: string) => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents', 'opencode'), { recursive: true });
    await writeFile(
      join(lib, 'agents', 'opencode', 'transcript.mjs'),
      "import { appendFileSync } from 'node:fs'; const m = process.env.MARKER;" +
        "appendFileSync(m, 'start ' + Date.now() + '\\n');" +
        'await new Promise((r) => setTimeout(r, 600));' +
        "appendFileSync(m, 'end ' + Date.now() + '\\n');",
    );
    env = { ...env, AGENTDESK_LIB_DIR: lib, MARKER: join(root, 'flushes'), AGENTDESK_USAGE_FLUSH_MS: gapMs };
  };
  const marks = async () => (await flushCount()).map((l) => l.split(' ') as [string, string]);

  it('never runs two flushes at once: a turn end during a running flush gives exactly one flush right after it', async () => {
    await stubSlowFlush('60000');
    await run([
      ev('session.step.ended', { sessionID: 'ses_001' }),
      ev('session.step.ended', { sessionID: 'ses_001' }),
      ev('session.execution.succeeded'),
    ]);
    await expect
      .poll(async () => (await marks()).map(([k]) => k), { timeout: 5000 })
      .toEqual(['start', 'end', 'start', 'end']);
    await new Promise((r) => setTimeout(r, 800));
    expect((await marks()).map(([k]) => k)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('measures the gap from the end of the previous flush, not from its start', async () => {
    await stubSlowFlush('500');
    await run([ev('session.step.ended', { sessionID: 'ses_001' }), ev('session.step.ended', { sessionID: 'ses_001' })]);
    await expect.poll(async () => (await marks()).length, { timeout: 5000 }).toBe(4);
    const [, end1, start2] = (await marks()).map(([, t]) => Number(t)) as [number, number, number];
    expect(start2 - end1).toBeGreaterThanOrEqual(450);
  });

  it('a non-numeric flush gap falls back to the default instead of turning the limit off', async () => {
    await stubFlushCounter();
    env = { ...env, AGENTDESK_USAGE_FLUSH_MS: 'soon' };
    await run(Array.from({ length: 10 }, () => ev('session.step.ended', { sessionID: 'ses_001' })));
    await expect.poll(flushCount).toEqual(['flush']);
    await new Promise((r) => setTimeout(r, 300));
    expect(await flushCount()).toHaveLength(1);
  });

  it('marks a subagent session finished when its job ends, so the flush can stop exporting it', async () => {
    await run([sub('job_1', 'ses_001', 'ses_child'), sub('job_1', 'ses_001', 'ses_child', 'completed')]);
    const saved = JSON.parse(await readFile(join(root, 'state', 'sessions.json'), 'utf8')) as {
      ids: string[];
      done: string[];
    };
    expect(saved.ids).toEqual(['ses_child']);
    expect(saved.done).toEqual(['ses_child']);
  });

  it('unmarks a finished subagent session when its job runs again', async () => {
    await run([
      sub('job_1', 'ses_001', 'ses_child'),
      sub('job_1', 'ses_001', 'ses_child', 'completed'),
      sub('job_2', 'ses_001', 'ses_child'),
    ]);
    const saved = JSON.parse(await readFile(join(root, 'state', 'sessions.json'), 'utf8')) as {
      ids: string[];
      done: string[];
    };
    expect(saved.ids).toEqual(['ses_child']);
    expect(saved.done).toEqual([]);
  });

  it('records the ids of subagent sessions for the flush, once and only plain ids', async () => {
    await run([
      ev('session.step.ended', { sessionID: 'ses_001' }),
      sub('job_1', 'ses_001', 'ses_child'),
      sub('job_2', 'ses_child', 'ses_grand'),
      sub('job_3', 'ses_001', '../evil'),
      ev('session.step.ended', { sessionID: 'ses_child' }),
    ]);
    const saved = JSON.parse(await readFile(join(root, 'state', 'sessions.json'), 'utf8')) as { ids: string[] };
    expect(saved.ids).toEqual(['ses_001', 'ses_child', 'ses_grand']);
  });

  it('setup subscribes to the event stream without awaiting it', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      let subscribed = 0;
      const ctx = {
        event: {
          subscribe: () => {
            subscribed += 1;
            return feed([ev('session.execution.started')]);
          },
        },
      };
      await plugin.setup(ctx);
      expect(subscribed).toBe(1);
      await expect.poll(lines).toEqual(['agentdesk: state working']);
    } finally {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});

describe('opencode status plugin pushed branches (ADR-0108)', () => {
  const declareWith = async (pushedBranches: unknown) => {
    await mkdir(env.AGENTDESK_STATE_DIR!, { recursive: true });
    await writeFile(
      join(env.AGENTDESK_STATE_DIR!, 'state.json'),
      JSON.stringify({ declared: { state: 'done', summary: 'All finished', pushedBranches } }),
    );
  };

  it('prints the pushed line just before the declared line', async () => {
    await run([ev('session.execution.started')]);
    await declareWith(['fix/login']);
    await run([ev('session.execution.succeeded')]);
    expect((await lines()).slice(-2)).toEqual([
      `agentdesk: pushed ${b64(JSON.stringify(['fix/login']))}`,
      `agentdesk: state done declared ${b64('All finished')}`,
    ]);
  });

  it('prints nothing extra without pushedBranches, or when none is a plain ref name', async () => {
    await run([ev('session.execution.started')]);
    await declare('done', 'All finished');
    await run([ev('session.execution.succeeded')]);
    await declareWith(['a b', 5]);
    await run([ev('session.execution.succeeded')]);
    expect((await lines()).filter((l) => l.startsWith('agentdesk: pushed'))).toEqual([]);
  });
});

const DEV_REVIEW_DIGEST = createHash('sha256').update('dev-review', 'utf8').digest('hex');

describe('opencode status plugin posted comment claims', () => {
  const claimFile = join(import.meta.dirname, 'fixtures', 'opencode-hooks', 'comment-claims.jsonl');
  const agentsDir = join(import.meta.dirname, '..', '..', '..', '..', 'images', 'runner', 'agents');
  const posted = async () => (await lines()).filter((l) => l.startsWith('agentdesk: posted'));
  beforeEach(async () => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents'), { recursive: true });
    await symlink(join(agentsDir, 'comment-claims.mjs'), join(lib, 'agents', 'comment-claims.mjs'));
    env.AGENTDESK_LIB_DIR = lib;
    env.AGENTDESK_COMMENT_ID_SHAPES = JSON.stringify([{ kind: 'link', pattern: '#issuecomment-(\\d+)' }]);
  });
  const called = (input: Record<string, unknown>): Event => ev('session.tool.called', { id: 'c1', input });
  const success = (text: string, id = 'c1'): Event =>
    ev('session.tool.success', { id, content: [{ type: 'text', text }] });

  it('a called then success event with one id prints one posted line and no tool output', async () => {
    await run(await recorded(claimFile));
    expect(await lines()).toEqual([`agentdesk: posted ${b64(JSON.stringify(['1234567890']))}`]);
  });

  it('a success with no remembered call prints no posted line', async () => {
    await run([success('see #issuecomment-5')]);
    expect(await posted()).toEqual([]);
  });

  it('an id in the remembered input prints no posted line', async () => {
    await run([called({ command: 'echo #issuecomment-5' }), success('see #issuecomment-5')]);
    expect(await posted()).toEqual([]);
  });

  it('a two-comment call with a command word prints one posted object line', async () => {
    await run([
      called({ command: 'gh issue comment 641 -F n.md && gh pr comment 644 --body "/dev-review"' }),
      success('#issuecomment-501 and #issuecomment-502'),
    ]);
    expect(await lines()).toEqual([
      `agentdesk: posted ${b64(JSON.stringify({ ids: ['501', '502'], commands: [DEV_REVIEW_DIGEST] }))}`,
    ]);
  });

  it('two ids print no posted line', async () => {
    await run([called({ command: 'gh pr view' }), success('#issuecomment-5 and #issuecomment-6')]);
    expect(await posted()).toEqual([]);
  });
});

describe('opencode status plugin comment guard', () => {
  const agentsDir = join(import.meta.dirname, '..', '..', '..', '..', 'images', 'runner', 'agents');
  const recordedCall = join(import.meta.dirname, 'fixtures', 'opencode-hooks', 'execute-before-shell-recorded.json');

  afterEach(() => vi.unstubAllEnvs());

  /** Installs the shared modules, loads the plugin as the CLI does and returns one call through its before-tool hook. */
  const guarded = async ({
    installed = true,
    rules = JSON.stringify([{ words: ['hosty', 'pr', 'comment'] }]),
  } = {}) => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents'), { recursive: true });
    if (installed) {
      for (const name of ['change-request-rules.mjs', 'comment-guard.mjs', 'shell-words.mjs']) {
        await symlink(join(agentsDir, name), join(lib, 'agents', name));
      }
    }
    for (const [name, value] of Object.entries({ ...env, AGENTDESK_LIB_DIR: lib })) vi.stubEnv(name, value);
    vi.stubEnv('AGENTDESK_COMMENT_COMMANDS', rules);
    const hooks = new Map<string, (event: unknown) => unknown>();
    await plugin.setup({
      event: { subscribe: () => feed([]) },
      tool: {
        hook: (name: string, fn: (event: unknown) => unknown) => {
          hooks.set(name, fn);
          return Promise.resolve();
        },
      },
    });
    const event = JSON.parse(await readFile(recordedCall, 'utf8')) as Record<string, unknown>;
    return async (command: string, tool = 'shell') => {
      const before = hooks.get('execute.before');
      expect(before).toBeDefined();
      await before?.({ ...event, tool, input: { command } });
    };
  };

  it('comment guard: a hidden comment command is refused with the message', async () => {
    const call = await guarded();
    await expect(call('hosty pr comment 5 --body x >/dev/null')).rejects.toThrow(new Error(HIDDEN_COMMENT_REFUSAL));
  });

  it('comment guard: a tool that is not the shell is not checked', async () => {
    const call = await guarded();
    await expect(call('hosty pr comment 5 --body x >/dev/null', 'apply_patch')).resolves.toBeUndefined();
  });

  it('comment guard: a visible one prints nothing', async () => {
    const call = await guarded();
    await expect(call('hosty pr comment 5 --body x')).resolves.toBeUndefined();
    expect(await lines()).toEqual([]);
  });

  it('comment guard: 2>/dev/null is allowed', async () => {
    const call = await guarded();
    await expect(call('hosty pr comment 5 --body x 2>/dev/null')).resolves.toBeUndefined();
  });

  it('comment guard: a missing module blocks nothing', async () => {
    const call = await guarded({ installed: false });
    await expect(call('hosty pr comment 5 --body x >/dev/null')).resolves.toBeUndefined();
  });

  it('comment guard: no rules blocks nothing', async () => {
    const call = await guarded({ rules: '' });
    await expect(call('hosty pr comment 5 --body x >/dev/null')).resolves.toBeUndefined();
  });
});

describe('opencode status plugin change request report', () => {
  const agentsDir = join(import.meta.dirname, '..', '..', '..', '..', 'images', 'runner', 'agents');
  const changeRules = JSON.stringify([
    { words: ['hosty', 'pr', 'edit'], link: 'https://hosty\\.test/pull/\\d+', ref: '\\d+' },
  ]);
  beforeEach(async () => {
    const lib = join(root, 'lib');
    await mkdir(join(lib, 'agents'), { recursive: true });
    for (const name of [
      'change-request-report.mjs',
      'change-request-rules.mjs',
      'comment-claims.mjs',
      'shell-words.mjs',
    ]) {
      await symlink(join(agentsDir, name), join(lib, 'agents', name));
    }
    env.AGENTDESK_LIB_DIR = lib;
    env.AGENTDESK_CHANGE_REQUEST_COMMANDS = changeRules;
  });

  const callOf = (tool: string): Event[] => [
    ev('session.tool.input.started', { id: 'c1', name: tool }),
    ev('session.tool.called', { id: 'c1', input: { command: 'hosty pr edit 12 >/dev/null' } }),
    ev('session.tool.success', { id: 'c1', content: [] }),
  ];

  // `bash` is what the pinned CLI records when a model asks for it and it runs as `shell` (fixtures/events.jsonl).
  it.each(['shell', 'bash'])(
    'change request: a successful %s call reports the one the command edited',
    async (tool) => {
      await run(callOf(tool));
      expect(await lines()).toEqual([`agentdesk: change-request ${b64(JSON.stringify(['12']))}`]);
    },
  );

  it('change request: a tool that is not the shell reports nothing', async () => {
    await run(callOf('apply_patch'));
    expect(await lines()).toEqual([]);
  });
});
