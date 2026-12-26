import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';

const hook = join(import.meta.dirname, '..', 'hook.mjs');
const fixtureDir = join(import.meta.dirname, 'fixtures', 'claude-hooks');
const BLOCK_REASON =
  'Before ending your turn, run `agentdesk-status done "<summary>"` if the task is complete, or `agentdesk-status needs_input "<the question>"` if you need an answer from the human. Then end your turn.';

const HIDDEN_COMMENT_REFUSAL =
  'This command posts a comment but hides its output, so Agent Desk cannot link the comment to this run and a command in it would not start. Nothing was posted. Run it again without hiding or capturing its output. Hiding only errors with `2>/dev/null` is fine.';
const DEV_REVIEW_DIGEST = createHash('sha256').update('dev-review', 'utf8').digest('hex');

const runnerAgents = join(import.meta.dirname, '..', '..', '..', '..', 'images', 'runner', 'agents');
const commentClaims = join(runnerAgents, 'comment-claims.mjs');
const shapes = JSON.stringify([
  { kind: 'link', pattern: '#issuecomment-(\\d+)' },
  { kind: 'json', field: 'id', whenKey: 'issue_url' },
]);
const managedSettings = join(import.meta.dirname, '..', 'managed-settings.json');

const fixture = async (name: string): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(fixtureDir, `${name}.json`), 'utf8')) as Record<string, unknown>;

let root: string;
let stateDir: string;
let out: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'claude-hook-'));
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
      AGENTDESK_COMMENT_CLAIMS: commentClaims,
      AGENTDESK_COMMENT_ID_SHAPES: shapes,
    },
  });

const send = async (name: string, patch: Record<string, unknown> = {}) =>
  feed(JSON.stringify({ ...(await fixture(name)), ...patch }));

// Mirrors what `agentdesk-status` writes, without depending on it.
const declare = async (state: string, summary: string) => {
  await mkdir(stateDir, { recursive: true });
  const file = join(stateDir, 'state.json');
  const prev = existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>) : {};
  await writeFile(file, JSON.stringify({ ...prev, declared: { state, summary } }));
};

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

const lines = async () => (existsSync(out) ? (await readFile(out, 'utf8')).split('\n').filter(Boolean) : []);

describe('spike scenarios', () => {
  it('background shell: waiting background', async () => {
    const r = await send('stop-background-shell');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual(['agentdesk: state waiting background']);
  });

  it('background subagent: waiting background', async () => {
    await send('stop-background-subagent');
    expect(await lines()).toEqual(['agentdesk: state waiting background']);
  });

  it('wake-up task notification: working', async () => {
    await send('user-prompt-task-notification');
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('AskUserQuestion: needs_input question, then working', async () => {
    await send('pre-ask-user-question');
    await send('post-ask-user-question');
    expect(await lines()).toEqual([
      `agentdesk: state needs_input question ${b64('Which database?')}`,
      'agentdesk: state working',
    ]);
  });

  it('plain question with needs_input declared: needs_input declared', async () => {
    await declare('needs_input', 'Should I use Postgres?');
    await send('stop-plain');
    expect(await lines()).toEqual([`agentdesk: state needs_input declared ${b64('Should I use Postgres?')}`]);
  });

  it('done declared: done declared', async () => {
    await declare('done', 'Fixed it');
    await send('stop-plain');
    expect(await lines()).toEqual([`agentdesk: state done declared ${b64('Fixed it')}`]);
  });
});

describe('claude hook rules', () => {
  it('declared done wins over running background tasks', async () => {
    await declare('done', 'Built');
    const r = await send('stop-background-shell');
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([`agentdesk: state done declared ${b64('Built')}`]);
  });

  it('undeclared stop blocks once with the exact reason, then falls back to needs_input undeclared', async () => {
    const first = await send('stop-plain');
    expect(JSON.parse(first.stdout)).toEqual({ decision: 'block', reason: BLOCK_REASON });
    expect(await lines()).toEqual([]);
    const second = await send('stop-plain-hook-active');
    expect(second.stdout).toBe('');
    expect(await lines()).toEqual([`agentdesk: state needs_input undeclared ${b64('Should I use Postgres?')}`]);
  });

  it('background finishes after done: working, then done again on the next declared stop', async () => {
    await declare('done', 'Build started');
    await send('stop-background-shell');
    await send('user-prompt-task-notification');
    await declare('done', 'Build finished');
    await send('stop-plain');
    expect(await lines()).toEqual([
      `agentdesk: state done declared ${b64('Build started')}`,
      'agentdesk: state working',
      `agentdesk: state done declared ${b64('Build finished')}`,
    ]);
  });

  it('a declaration lasts one turn: a new prompt clears it', async () => {
    await declare('done', 'Old');
    await send('user-prompt-submit');
    const r = await send('stop-plain');
    expect(JSON.parse(r.stdout).decision).toBe('block');
  });

  it('a tool call after done emits working once; the next tool call emits nothing', async () => {
    await declare('done', 'Done');
    await send('stop-plain');
    await send('pre-tool-bash');
    await send('pre-tool-bash');
    expect(await lines()).toEqual([`agentdesk: state done declared ${b64('Done')}`, 'agentdesk: state working']);
  });

  it('permission_prompt during an open question emits nothing more', async () => {
    await send('pre-ask-user-question');
    await send('notification-permission-prompt');
    expect(await lines()).toEqual([`agentdesk: state needs_input question ${b64('Which database?')}`]);
  });

  it('permission_prompt outside a question emits needs_input approval', async () => {
    await send('user-prompt-submit');
    await send('notification-permission-prompt');
    expect((await lines()).at(-1)).toBe(
      `agentdesk: state needs_input approval ${b64('Claude needs your permission to use Bash')}`,
    );
  });

  it('StopFailure emits needs_input error with an empty note', async () => {
    await send('stop-failure');
    expect(await lines()).toEqual(['agentdesk: state needs_input error -']);
  });

  it('unknown events emit nothing', async () => {
    await send('user-prompt-submit', { hook_event_name: 'SessionStart' });
    expect(await lines()).toEqual([]);
  });

  it('note with newline, 10 kB and $(rm -rf /) is one line, <=1000 chars, base64, and nothing is executed', async () => {
    const marker = join(root, 'pwned');
    const nasty = `line1\nline2 $(touch ${marker}) \`touch ${marker}\` ${'x'.repeat(10_000)}`;
    await declare('needs_input', nasty);
    await send('stop-plain');
    const all = await lines();
    expect(all).toHaveLength(1);
    const m = /^agentdesk: state needs_input declared ([A-Za-z0-9+/=]+)$/.exec(all[0] ?? '');
    expect(m).not.toBeNull();
    const note = Buffer.from(m?.[1] ?? '', 'base64').toString('utf8');
    expect(note).not.toMatch(/[\r\n]/);
    expect(note.length).toBe(1000);
    expect(note.startsWith('line1 line2 $(touch')).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it('a PreToolUse while already working does not rewrite the state file', async () => {
    await send('user-prompt-submit');
    const file = join(stateDir, 'state.json');
    const before = await stat(file);
    for (let i = 0; i < 3; i++) await send('pre-tool-bash');
    const after = await stat(file);
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('marks the pod as having heard from a hook, which switches the entrypoint startup check off', async () => {
    const seen = join(root, 'run', 'hook-seen');
    expect(existsSync(seen)).toBe(false);
    await send('pre-tool-bash');
    expect(existsSync(seen)).toBe(true);
  });

  it('the first hook in a pod re-emits working even when a saved state from an earlier pod says working', async () => {
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, 'state.json'), JSON.stringify({ last: 'working' }));
    await send('pre-tool-bash');
    await send('pre-tool-bash');
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('still works when the run dir cannot be written', async () => {
    await writeFile(join(root, 'run'), 'not a directory');
    const r = await send('pre-tool-bash');
    expect(r.status).toBe(0);
    expect(await lines()).toEqual(['agentdesk: state working']);
  });

  it('invalid JSON on stdin emits nothing and exits 0', async () => {
    const r = feed('{nope');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual([]);
  });
});

describe('claude hook transcript step', () => {
  it('every handled event also sends new transcript entries', async () => {
    const transcript = join(root, 't.jsonl');
    await writeFile(
      transcript,
      `${JSON.stringify({ type: 'user', uuid: 'u1', message: { content: 'fix the bug' } })}\n`,
    );
    const r = await send('user-prompt-submit', { transcript_path: transcript });
    expect(r.status).toBe(0);
    const all = await lines();
    expect(all[0]).toBe('agentdesk: state working');
    expect(all).toHaveLength(2);
    expect(all[1]?.startsWith('agentdesk: transcript ')).toBe(true);
    const entry = JSON.parse(
      Buffer.from((all[1] ?? '').replace('agentdesk: transcript ', ''), 'base64').toString('utf8'),
    );
    expect(entry).toMatchObject({ id: 'u1:0', kind: 'user', text: 'fix the bug' });
  });

  it('a throwing transcript step leaves the status line and exit code unchanged', async () => {
    const dir = join(root, 'a-directory');
    await mkdir(dir);
    const r = await send('user-prompt-submit', { transcript_path: dir });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await lines()).toEqual(['agentdesk: state working']);
  });
});

describe('claude hook pushed branches (ADR-0108)', () => {
  const declareWith = async (pushedBranches: unknown) => {
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(stateDir, 'state.json'),
      JSON.stringify({ declared: { state: 'done', summary: 'Fixed it', pushedBranches } }),
    );
  };

  it('prints the pushed line just before the declared line', async () => {
    await declareWith(['fix/login', 'main']);
    await send('stop-plain');
    expect(await lines()).toEqual([
      `agentdesk: pushed ${b64(JSON.stringify(['fix/login', 'main']))}`,
      `agentdesk: state done declared ${b64('Fixed it')}`,
    ]);
  });

  it('prints nothing extra without pushedBranches, or when none is a plain ref name', async () => {
    await declare('done', 'Fixed it');
    await send('stop-plain');
    await declareWith(['a b', 'x;rm -rf /', 5]);
    await send('stop-plain');
    expect(await lines()).toEqual([
      `agentdesk: state done declared ${b64('Fixed it')}`,
      `agentdesk: state done declared ${b64('Fixed it')}`,
    ]);
  });
});

describe('claude hook state lock', () => {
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
        AGENTDESK_ACTIVITY_LINE: join(
          import.meta.dirname,
          '..',
          '..',
          '..',
          '..',
          'images',
          'runner',
          'agents',
          'activity-line.mjs',
        ),
      },
    });
    const done = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.stdin.end(JSON.stringify({ hook_event_name: 'UserPromptSubmit' }));
    await new Promise((r) => setTimeout(r, 400));
    expect(await lines()).toEqual([]);
    await rm(lock);
    expect(await done).toBe(0);
    expect((await lines()).filter((l) => !l.startsWith('agentdesk: activity '))).toEqual(['agentdesk: state working']);
    expect(existsSync(lock)).toBe(false);
  });
});

describe('claude hook posted comment claims', () => {
  it('the managed PostToolUse matcher is * so every tool is reported', async () => {
    const settings = JSON.parse(await readFile(managedSettings, 'utf8')) as {
      hooks: { PostToolUse: { matcher: string }[] };
    };
    expect(settings.hooks.PostToolUse.map((e) => e.matcher)).toEqual(['*']);
  });

  it('a gh comment PostToolUse prints exactly one posted line with the id and no activity line', async () => {
    const r = await send('post-tool-bash-gh-comment');
    expect(r.status).toBe(0);
    expect(await lines()).toEqual([`agentdesk: posted ${b64(JSON.stringify(['1234567890']))}`]);
  });

  it.each(['post-tool-bash-gh-list-comments', 'post-tool-mcp-comment-added', 'post-tool-no-response'])(
    '%s prints no posted line',
    async (name) => {
      const r = await send(name);
      expect(r.status).toBe(0);
      expect((await lines()).filter((l) => l.startsWith('agentdesk: posted'))).toEqual([]);
    },
  );

  it('a two-comment call with a command word prints one posted object line', async () => {
    const r = await send('post-tool-bash-gh-comment', {
      tool_input: { command: 'gh issue comment 641 -F n.md && gh pr comment 644 --body "/dev-review"' },
      tool_response: { stdout: 'x#issuecomment-501\ny#issuecomment-502' },
    });
    expect(r.status).toBe(0);
    expect(await lines()).toEqual([
      `agentdesk: posted ${b64(JSON.stringify({ ids: ['501', '502'], commands: [DEV_REVIEW_DIGEST] }))}`,
    ]);
  });

  it('stdout never holds tool output', async () => {
    const r = await send('post-tool-bash-gh-comment', {
      tool_response: { stdout: `#issuecomment-42 $(touch x) ${'y'.repeat(5000)}` },
    });
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(await lines()).toEqual([`agentdesk: posted ${b64(JSON.stringify(['42']))}`]);
  });

  it('a hook that overlaps another waits for the state lock, then prints the posted line', async () => {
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
        AGENTDESK_COMMENT_CLAIMS: commentClaims,
        AGENTDESK_COMMENT_ID_SHAPES: shapes,
        AGENTDESK_ACTIVITY_LINE: join(runnerAgents, 'activity-line.mjs'),
      },
    });
    const done = new Promise<number | null>((resolve) => child.on('close', resolve));
    child.stdin.end(JSON.stringify(await fixture('post-tool-bash-gh-comment')));
    await new Promise((r) => setTimeout(r, 400));
    expect(await lines()).toEqual([]);
    await rm(lock);
    expect(await done).toBe(0);
    expect((await lines()).filter((l) => l.startsWith('agentdesk: posted'))).toEqual([
      `agentdesk: posted ${b64(JSON.stringify(['1234567890']))}`,
    ]);
  });
});

describe('managed settings', () => {
  it('refuses plugin sources that run a command', async () => {
    const settings = JSON.parse(await readFile(managedSettings, 'utf8')) as { disableCommandPluginSources?: boolean };
    expect(settings.disableCommandPluginSources).toBe(true);
  });
});

describe('claude hook comment guard', () => {
  const guard = join(runnerAgents, 'comment-guard.mjs');
  const rules = JSON.stringify([{ words: ['hosty', 'pr', 'comment'] }]);
  const call = async (command: string, env: Record<string, string> = {}, tool = 'Bash') => {
    const input = await fixture('pre-tool-shell-recorded');
    return spawnSync(process.execPath, [hook], {
      input: JSON.stringify({ ...input, tool_name: tool, tool_input: { command } }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_ACTIVITY_LINE: join(runnerAgents, 'activity-line.mjs'),
        AGENTDESK_COMMENT_GUARD: guard,
        AGENTDESK_COMMENT_COMMANDS: rules,
        ...env,
      },
    });
  };
  const activity = async () => (await lines()).filter((l) => l.startsWith('agentdesk: activity '));
  const allowed = async (r: ReturnType<typeof spawnSync>) => {
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await activity()).not.toEqual([]);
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
    expect(await activity()).toEqual([]);
  });

  it('comment guard: the other shell tool is checked too', async () => {
    const r = await call('hosty pr comment 5 --body x >/dev/null', {}, 'Monitor');
    expect(r.stdout).toContain('"permissionDecision":"deny"');
  });

  it('comment guard: a tool that is not a shell is not checked', async () => {
    await allowed(await call('hosty pr comment 5 --body x >/dev/null', {}, 'mcp__editor__apply_patch'));
  });

  it('comment guard: a visible one prints nothing', async () => {
    await allowed(await call('hosty pr comment 5 --body x'));
  });

  it('comment guard: 2>/dev/null is allowed', async () => {
    await allowed(await call('hosty pr comment 5 --body x 2>/dev/null'));
  });

  it('comment guard: a missing module blocks nothing', async () => {
    const env = { AGENTDESK_COMMENT_GUARD: join(root, 'no-such-guard.mjs') };
    await allowed(await call('hosty pr comment 5 --body x >/dev/null', env));
  });

  it('comment guard: no rules blocks nothing', async () => {
    await allowed(await call('hosty pr comment 5 --body x >/dev/null', { AGENTDESK_COMMENT_COMMANDS: '' }));
  });
});

describe('claude hook change request report', () => {
  const changeRules = JSON.stringify([
    { words: ['hosty', 'pr', 'edit'], link: 'https://hosty\\.test/pull/\\d+', ref: '\\d+' },
  ]);
  const call = async (event: string, command: string, tool = 'Bash') => {
    const input = await fixture('post-tool-bash-gh-comment');
    return spawnSync(process.execPath, [hook], {
      input: JSON.stringify({
        ...input,
        tool_name: tool,
        hook_event_name: event,
        tool_input: { command },
        tool_response: { stdout: '' },
      }),
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: root,
        AGENTDESK_STATE_DIR: stateDir,
        AGENTDESK_STATUS_OUT: out,
        AGENTDESK_RUN_DIR: join(root, 'run'),
        AGENTDESK_CHANGE_REQUEST_REPORT: join(runnerAgents, 'change-request-report.mjs'),
        AGENTDESK_CHANGE_REQUEST_COMMANDS: changeRules,
      },
    });
  };
  const reported = async () => (await lines()).filter((l) => l.startsWith('agentdesk: change-request '));

  it('change request: a PostToolUse reports the one the command edited', async () => {
    const r = await call('PostToolUse', 'hosty pr edit 12 >/dev/null');
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(await reported()).toEqual([`agentdesk: change-request ${b64(JSON.stringify(['12']))}`]);
  });

  it('change request: the other shell tool is reported too', async () => {
    await call('PostToolUse', 'hosty pr edit 12', 'Monitor');
    expect(await reported()).toHaveLength(1);
  });

  it('change request: a tool that is not a shell reports nothing', async () => {
    const r = await call('PostToolUse', 'hosty pr edit 12', 'mcp__editor__apply_patch');
    expect(r.status).toBe(0);
    expect(await reported()).toEqual([]);
  });

  it('change request: nothing is reported before the tool ran', async () => {
    await call('PreToolUse', 'hosty pr edit 12');
    expect(await reported()).toEqual([]);
  });
});
