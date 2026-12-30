import type {
  AgentDto,
  AgentPluginDto,
  EnvEntryDto,
  RunnerDto,
  RunnerSetupState,
  PluginsDto,
  RunEventDto,
  SetupScriptDto,
  SetupScriptVersionDto,
  SetupTestDto,
} from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { SETUP_SCRIPT_STARTER } from '@/screens/RunnerSetupScript';
import {
  runnerSetupWarningOf,
  setupScriptSaveProblem,
  setupStateWarningOf,
  setupWarningOf,
  toEnvRows,
  toRunnerSetupScriptProps,
  toSetupStepTest,
} from './map';

const ID = 'b0000000-0000-4000-8000-000000000001';
const PROJECT = 'a0000000-0000-4000-8000-000000000001';
/** A local-time ISO string, so HH:mm assertions hold in any time zone. */
const local = (h: number, m: number, s = 0) => new Date(2026, 10, 12, h, m, s).toISOString();
const now = new Date(2026, 10, 12, 14, 30, 0);

const script = (over: Partial<SetupScriptDto> = {}): SetupScriptDto => ({
  version: 4,
  body: 'set -e\nnpm ci\n',
  note: 'Restore tools',
  createdBy: 'kim-hale',
  createdAt: local(14, 0),
  ...over,
});
const SETTINGS = '.claude/settings.json';
const noPlugins: PluginsDto = { plugins: [], settingsPath: SETTINGS, settingsError: null, agents: [] };
/** The default agent is one whose plugin config the API cannot read. */
const noPreview: PluginsDto = { plugins: [], settingsPath: null, settingsError: null, agents: [] };
const test = (over: Partial<SetupTestDto> = {}): SetupTestDto => ({
  id: ID,
  projectId: PROJECT,
  runnerId: null,
  status: 'running',
  agent: null,
  scriptSha256: 'a'.repeat(64),
  matchesCurrentScript: true,
  checkoutSha: null,
  plugins: { installed: [], skipped: [], failed: [] },
  exitCode: null,
  startedBy: 'kim-hale',
  createdAt: local(14, 22),
  finishedAt: null,
  endedAt: null,
  ...over,
});
let seq = 0;
const ev = (ts: string, payload: Record<string, unknown>): RunEventDto => ({
  seq: ++seq,
  ts,
  type: 'lifecycle',
  payload,
});
const SHA = 'a91c3e2' + '0'.repeat(33);
const data = (over: Partial<Parameters<typeof toRunnerSetupScriptProps>[0]> = {}) => ({
  script: script(),
  runnerName: 'Default',
  versions: [] as SetupScriptVersionDto[],
  plugins: noPlugins,
  latest: null,
  events: [] as RunEventDto[],
  ...over,
});
const props = (over: Partial<Parameters<typeof toRunnerSetupScriptProps>[0]> = {}) =>
  toRunnerSetupScriptProps(data(over), now);

describe('toRunnerSetupScriptProps', () => {
  it('names the runner the script belongs to', () => {
    expect(props({ runnerName: 'Large build' }).runnerName).toBe('Large build');
  });

  it("gives the runner's own size as text, and none for a runner that follows the default", () => {
    expect(props({ runnerSize: { cpuMillicores: 4000, memoryMiB: 8192 } }).runnerSize).toBe('4 cores · 8 GB');
    expect(props({ runnerSize: null })).not.toHaveProperty('runnerSize');
    expect(props()).not.toHaveProperty('runnerSize');
  });

  it('no script yet: script null (the screen shows the starter text and its empty copy), no test, no history', () => {
    const p = props({ script: null });
    expect(p.script).toBeNull();
    expect(p.versions).toEqual([]);
    expect(p.lastTest).toBeUndefined();
    expect(p.test).toBeUndefined();
    expect(SETUP_SCRIPT_STARTER).toContain('set -euo pipefail');
  });

  it('the saved script: version, body, author and relative save time', () => {
    expect(props().script).toEqual({
      version: 4,
      body: 'set -e\nnpm ci\n',
      savedBy: 'kim-hale',
      savedAgo: '30 min ago',
    });
  });

  it('versions: as given (newest first) with author, relative time and the note when there is one', () => {
    const p = props({
      versions: [
        { version: 2, note: null, createdBy: 'dana-ortiz', createdAt: local(13, 0) },
        { version: 1, note: 'First', createdBy: 'kim-hale', createdAt: local(9, 0) },
      ],
    });
    expect(p.versions).toEqual([
      { version: 2, author: 'dana-ortiz', ago: '1 hour ago' },
      { version: 1, author: 'kim-hale', ago: '5 hours ago', note: 'First' },
    ]);
  });

  describe('plugins panel', () => {
    it('every plugin the repo settings enable is will_install', () => {
      const p = props({
        plugins: {
          plugins: [
            { id: 'a@claude-plugins-official', name: 'a', store: 'claude-plugins-official', state: 'will_install' },
            { id: 'b@acme', name: 'b', store: 'acme', state: 'will_install' },
          ],
          settingsPath: SETTINGS,
          settingsError: null,
          agents: [],
        },
      });
      expect(p.plugins).toEqual({
        plugins: [
          { id: 'a@claude-plugins-official', state: 'will_install' },
          { id: 'b@acme', state: 'will_install' },
        ],
        settingsPath: SETTINGS,
      });
      expect(p.pluginsFromTest).toBeUndefined();
    });

    it('unreadable repo settings → an error line naming the previewed file, and no plugins', () => {
      const p = props({
        plugins: { ...noPlugins, settingsPath: '.vendor/settings.json', settingsError: 'unreadable' },
      });
      expect(p.plugins.plugins).toEqual([]);
      expect(p.plugins.error).toBe('Could not read .vendor/settings.json from the repository.');
    });

    it('no preview and no test: says so, and lists nothing', () => {
      const p = props({ plugins: noPreview });
      expect(p.plugins).toEqual({
        plugins: [],
        emptyNote:
          "Agent Desk cannot preview this agent's plugins. Test the setup to see what installs and what fails.",
      });
      expect(p.pluginsFromTest).toBe(true);
    });

    it('no preview: the last test says what installed and what failed, also after its workspace ended', () => {
      const p = props({
        plugins: noPreview,
        latest: test({
          status: 'passed',
          plugins: { installed: ['a@s'], skipped: [], failed: ['b@s'] },
          finishedAt: local(14, 24),
          endedAt: local(14, 40),
        }),
      });
      expect(p.plugins.plugins).toEqual([
        { id: 'a@s', state: 'installed' },
        { id: 'b@s', state: 'failed' },
      ]);
      expect(p.test).toBeUndefined();
    });

    it('no preview and a test without plugin results: says the last test had none', () => {
      const p = props({ plugins: noPreview, latest: test({ status: 'passed', finishedAt: local(14, 24) }) });
      expect(p.plugins).toEqual({ plugins: [], emptyNote: 'No plugin results from the last test.' });
    });

    it('the preview not loaded yet: nothing is assumed about the agent', () => {
      const p = props({ plugins: null });
      expect(p.plugins).toEqual({ plugins: [] });
      expect(p.pluginsFromTest).toBeUndefined();
    });
  });

  describe('last test', () => {
    // As the backend stores a pass: status passed, no exit code; ended_at set once the workspace is gone.
    const finished = {
      status: 'passed' as const,
      exitCode: null,
      checkoutSha: SHA,
      plugins: { installed: ['a@s', 'b@s'], skipped: ['c@x'], failed: [] },
      createdAt: local(14, 22, 0),
      finishedAt: local(14, 24, 41),
      endedAt: local(14, 40),
    };

    it('passed, matching the saved script (by hash): summary with who, when, how long and what ran', () => {
      const p = props({ latest: test({ ...finished, matchesCurrentScript: true }) });
      expect(p.lastTest).toEqual({
        result: 'passed',
        matchesSaved: true,
        summary:
          'Today 14:22 by kim-hale, 2m 41s. Agent not recorded. Clone, 2 plugins installed, 1 skipped, setup passed.',
      });
      expect(p.test).toBeUndefined();
    });

    it('matchesSaved follows matchesCurrentScript', () => {
      expect(props({ latest: test({ ...finished, matchesCurrentScript: false }) }).lastTest?.matchesSaved).toBe(false);
    });

    it('a non-zero exit is a failed test', () => {
      const p = props({ latest: test({ ...finished, status: 'failed', exitCode: 1 }) });
      expect(p.lastTest?.result).toBe('failed');
      expect(p.lastTest?.summary).toContain('setup exited 1');
    });

    describe('the four shapes the backend stores', () => {
      const marker = (kind: string, extra: Record<string, unknown> = {}) => [
        ev(local(14, 24, 41), { kind, text: kind, ...extra }),
      ];
      const shapes = [
        {
          name: 'passed, no exit code',
          latest: { ...finished, status: 'passed' as const, exitCode: null },
          events: marker('setup_passed'),
          result: 'passed',
          view: 'passed',
          tail: 'setup passed.',
        },
        {
          name: 'no script (setup skipped), no exit code',
          latest: { ...finished, status: 'passed' as const, exitCode: null },
          events: marker('setup_skipped'),
          result: 'passed',
          view: 'passed',
          tail: 'setup skipped.',
        },
        {
          name: 'failed with an exit code',
          latest: { ...finished, status: 'failed' as const, exitCode: 3 },
          events: marker('setup_failed', { exitCode: 3 }),
          result: 'failed',
          view: 'failed',
          tail: 'setup exited 3.',
        },
        {
          name: 'timed out, no exit code',
          latest: { ...finished, status: 'failed' as const, exitCode: null },
          events: marker('setup_timed_out'),
          result: 'failed',
          view: 'failed',
          tail: 'setup timed out.',
        },
      ] as const;

      for (const shape of shapes) {
        it(`${shape.name}: banner and the ended log agree`, () => {
          const p = toRunnerSetupScriptProps(data({ latest: test(shape.latest), events: [...shape.events] }), now, {
            showEnded: true,
          });
          expect(p.lastTest?.result).toBe(shape.result);
          expect(p.lastTest?.summary.endsWith(shape.tail)).toBe(true);
          expect(p.lastTest?.summary).not.toContain('exited 0');
          expect(p.test).toMatchObject({ status: shape.view });
        });

        it(`${shape.name}: with the test's own events missing, the status decides`, () => {
          const p = props({ latest: test(shape.latest) });
          expect(p.lastTest?.result).toBe(shape.result);
        });
      }

      it('ended without a result (status ended): the banner says so; the log shows as failed', () => {
        const latest = test({ status: 'ended', exitCode: null, finishedAt: null, endedAt: local(14, 25) });
        const p = toRunnerSetupScriptProps(data({ latest }), now, { showEnded: true });
        expect(p.lastTest).toMatchObject({ result: 'ended', matchesSaved: false });
        expect(p.lastTest?.summary).toContain('ended before setup finished');
        expect(p.test).toMatchObject({ status: 'failed' });
        expect(props({ latest }).test).toBeUndefined();
      });

      it('a test that passed and was later ended keeps status passed: ended, not an open workspace', () => {
        const latest = test({ ...finished, status: 'passed' });
        expect(props({ latest }).test).toBeUndefined();
        expect(props({ latest }).lastTest?.result).toBe('passed');
      });

      it('the result marker wins over the status, then the status, then finishedAt without an exit code', () => {
        const running = test({ status: 'running', exitCode: null, finishedAt: null });
        const withMarker = props({ latest: running, events: marker('setup_passed') });
        expect(withMarker.lastTest?.result).toBe('passed');
        const finishedNoStatus = test({ status: 'running', exitCode: null, finishedAt: local(14, 24, 41) });
        expect(props({ latest: finishedNoStatus }).lastTest?.result).toBe('passed');
        expect(props({ latest: running }).lastTest).toBeUndefined();
      });
    });

    it('a test ended before setup finished reports "ended", never a pass or a fail', () => {
      expect(props({ latest: test({ status: 'ended', endedAt: local(14, 25) }) }).lastTest?.result).toBe('ended');
    });

    it('no test at all: no banner data', () => {
      expect(props({ latest: null }).lastTest).toBeUndefined();
    });
  });

  describe('test workspace', () => {
    const running = test({ status: 'running', createdAt: local(14, 29, 0), checkoutSha: SHA });

    it('queued and running are "running"; passed and failed carry through; ended has no workspace', () => {
      expect(props({ latest: test({ status: 'queued' }) }).test?.status).toBe('running');
      expect(props({ latest: running }).test?.status).toBe('running');
      expect(props({ latest: test({ status: 'passed', exitCode: null }) }).test?.status).toBe('passed');
      expect(props({ latest: test({ status: 'failed', exitCode: 1 }) }).test?.status).toBe('failed');
      expect(props({ latest: test({ status: 'ended', endedAt: local(14, 25) }) }).test).toBeUndefined();
    });

    it('script label: the saved version when it matches, otherwise a draft; checkout and start time', () => {
      expect(props({ latest: running }).test).toMatchObject({
        scriptLabel: 'Version 4',
        checkout: 'a91c3e2',
        started: '14:29',
      });
      expect(props({ latest: { ...running, matchesCurrentScript: false } }).test?.scriptLabel).toBe('Draft, not saved');
      expect(props({ script: null, latest: { ...running, matchesCurrentScript: false } }).test?.scriptLabel).toBe(
        'Draft, not saved',
      );
    });

    describe('phases from the events', () => {
      const begin = [
        ev(local(14, 29, 1), { kind: 'checkout', text: `agentdesk: checkout ${SHA}`, sha: SHA }),
        ev(local(14, 29, 2), { kind: 'plugins_begin', text: 'agentdesk: plugins begin' }),
        ev(local(14, 29, 3), { kind: 'plugin_installed', text: 'x', pluginId: 'a@claude-plugins-official' }),
        ev(local(14, 29, 4), { kind: 'plugin_skipped', text: 'x', pluginId: 'b@acme' }),
        ev(local(14, 29, 5), { kind: 'plugins_end', text: 'agentdesk: plugins end' }),
        ev(local(14, 29, 6), { kind: 'setup_begin', text: 'agentdesk: setup begin' }),
      ];
      const phases = (status: SetupTestDto['status'], events: RunEventDto[], exitCode: number | null = null) =>
        props({ latest: test({ status, exitCode, checkoutSha: null }), events }).test?.phases;

      it('nothing yet: the clone is in progress, the rest pending', () => {
        expect(phases('queued', [])).toEqual([
          { label: 'Clone', state: 'active' },
          { label: 'Plugins', state: 'pending' },
          { label: 'Setup', state: 'pending' },
        ]);
      });

      it('checkout marks the clone done with its short sha', () => {
        expect(phases('running', begin.slice(0, 1))?.[0]).toEqual({ label: 'Clone', state: 'done', detail: 'a91c3e2' });
        expect(phases('running', begin.slice(0, 1))?.[1]).toEqual({ label: 'Plugins', state: 'active' });
      });

      it('plugins end → counts of installed and skipped; setup begin → setup in progress with its running time', () => {
        expect(phases('running', begin)).toEqual([
          { label: 'Clone', state: 'done', detail: 'a91c3e2' },
          { label: 'Plugins', state: 'done', detail: '1 installed, 1 skipped' },
          { label: 'Setup', state: 'active', detail: 'running for 54s' },
        ]);
      });

      it('setup passed → ✓ with exit 0 and how long it took', () => {
        const events = [...begin, ev(local(14, 31, 37), { kind: 'setup_passed', text: 'agentdesk: setup passed' })];
        const p = phases('passed', events, 0);
        expect(p?.[2]).toEqual({ label: 'Setup', state: 'done', detail: 'exit 0 after 2m 31s' });
      });

      it('setup failed → ✗ with the exit code and time under a minute', () => {
        const events = [
          ...begin,
          ev(local(14, 29, 54), { kind: 'setup_failed', text: 'agentdesk: setup failed exit=1', exitCode: 1 }),
        ];
        const p = phases('failed', events, 1);
        expect(p?.[2]).toEqual({ label: 'Setup', state: 'failed', detail: 'exit 1 after 48s' });
      });

      it('setup timed out → ✗', () => {
        const events = [...begin, ev(local(14, 39, 6), { kind: 'setup_timed_out', text: 'x' })];
        expect(phases('failed', events)?.[2]).toEqual({
          label: 'Setup',
          state: 'failed',
          detail: 'timed out after 10m 0s',
        });
      });

      // Plugin code can write a result marker to the log before the runner's own, so the last one decides, as in the
      // worker. The time is the runner's first print of it, not the reprint after the plugins.
      it('the last result marker wins over one a plugin printed, timed at its first print', () => {
        const events = [
          ...begin.slice(0, 5),
          ev(local(14, 29, 5), { kind: 'setup_passed', text: 'agentdesk: setup passed' }),
          ...begin.slice(5),
          ev(local(14, 29, 54), { kind: 'setup_failed', text: 'agentdesk: setup failed exit=3', exitCode: 3 }),
          ev(local(14, 29, 59), { kind: 'setup_failed', text: 'agentdesk: setup failed exit=3', exitCode: 3 }),
        ];
        const view = props({ latest: test({ status: 'running', checkoutSha: null }), events });
        expect(view.test?.phases[2]).toEqual({ label: 'Setup', state: 'failed', detail: 'exit 3 after 48s' });
        expect(view.test?.status).toBe('failed');
        expect(view.lastTest?.summary).toContain('setup exited 3');
      });

      // With a setup script the runner installs plugins after setup, in the container without the Setup only secrets.
      describe('setup before the plugins', () => {
        const setupFirst = [
          begin[0] as RunEventDto,
          ev(local(14, 29, 6), { kind: 'setup_begin', text: 'agentdesk: setup begin' }),
        ];
        const passed = [
          ...setupFirst,
          ev(local(14, 29, 54), { kind: 'setup_passed', text: 'agentdesk: setup passed' }),
        ];

        it('setup runs while the plugins wait', () => {
          expect(phases('running', setupFirst)?.slice(1)).toEqual([
            { label: 'Setup', state: 'active', detail: 'running for 54s' },
            { label: 'Plugins', state: 'pending' },
          ]);
        });

        it('says the plugins install after setup, not that there are none, until the plugin step ends', () => {
          const note = (events: RunEventDto[]) =>
            props({ latest: test({ status: 'running', checkoutSha: null }), events }).test?.pluginsNote;
          for (const events of [setupFirst, passed, [...passed, begin[1] as RunEventDto]]) {
            expect(note(events)).toBe('Plugins install after setup.');
          }
          expect(note([...passed, begin[1] as RunEventDto, begin[4] as RunEventDto])).toBeUndefined();
          // Before the first marker the order is not known yet.
          expect(note([])).toBe('No plugin results yet.');
          const failed = test({ status: 'failed', exitCode: 1, finishedAt: local(14, 30) });
          expect(props({ latest: failed, events: setupFirst }).test?.pluginsNote).toBe('No plugin results.');
        });

        it('a setup result is not the test result until the plugins ended', () => {
          const installing = [...passed, begin[1] as RunEventDto];
          for (const events of [passed, installing]) {
            const view = props({ latest: test({ status: 'running', checkoutSha: null }), events });
            expect(view.test?.status).toBe('running');
            expect(view.lastTest).toBeUndefined();
            expect(view.test?.phases.slice(1)).toEqual([
              { label: 'Setup', state: 'done', detail: 'exit 0 after 48s' },
              { label: 'Plugins', state: 'active' },
            ]);
          }
          const done = [...installing, begin[4] as RunEventDto];
          expect(props({ latest: test({ status: 'running' }), events: done }).test?.status).toBe('passed');
        });
      });

      it('no script saved: setup skipped', () => {
        const events = [
          begin[0] as RunEventDto,
          ev(local(14, 29, 6), { kind: 'setup_skipped', text: 'agentdesk: setup skipped (no script)' }),
        ];
        expect(phases('passed', events, 0)?.[2]).toEqual({ label: 'Setup', state: 'done', detail: 'no script' });
      });

      it('a test that failed before its clone finished marks the clone failed', () => {
        expect(phases('failed', [])?.[0]).toEqual({ label: 'Clone', state: 'failed' });
      });

      it('events with an unknown shape are ignored', () => {
        const events = [ev(local(14, 29), { kind: 'nonsense' }), ev(local(14, 29), { text: 5 }), ev(local(14, 29), {})];
        expect(phases('queued', events)?.[0]).toEqual({ label: 'Clone', state: 'active' });
      });
    });

    describe('plugins of this test', () => {
      it('what each plugin did, from the events and the test, once each', () => {
        const events = [
          ev(local(14, 29, 3), { kind: 'plugin_installed', text: 'x', pluginId: 'a@s' }),
          ev(local(14, 29, 4), { kind: 'plugin_skipped', text: 'x', pluginId: 'b@x' }),
          ev(local(14, 29, 5), { kind: 'plugin_failed', text: 'x', pluginId: 'c@s' }),
        ];
        const p = props({
          latest: test({ plugins: { installed: ['a@s'], skipped: ['b@x'], failed: ['c@s', 'd@s'] } }),
          events,
        });
        expect(p.test?.plugins).toEqual([
          { id: 'a@s', state: 'installed' },
          { id: 'b@x', state: 'skipped' },
          { id: 'c@s', state: 'failed' },
          { id: 'd@s', state: 'failed' },
        ]);
      });
    });

    describe('log lines', () => {
      it('markers as accent lines, output chunks split into lines, escapes and controls dropped', () => {
        const events = [
          ev(local(14, 29, 1), { kind: 'checkout', text: `agentdesk: checkout ${SHA}`, sha: SHA }),
          ev(local(14, 29, 2), { kind: 'plugin_installed', text: 'agentdesk: plugin installed a@s', pluginId: 'a@s' }),
          ev(local(14, 29, 3), { kind: 'plugin_skipped', text: 'agentdesk: plugin skipped b@x (store not approved)' }),
          ev(local(14, 29, 4), { kind: 'plugin_failed', text: 'agentdesk: plugin failed c@s' }),
          ev(local(14, 29, 5), {
            kind: 'setup_output',
            text: '+ npm ci\n\u001b[31mnpm ERR\u001b[0m\u0007\n',
            truncated: false,
          }),
          ev(local(14, 29, 6), { kind: 'plugin_output', text: 'plugin says hi', truncated: true }),
        ];
        const lines = props({ latest: test(), events }).test?.lines;
        expect(lines).toEqual([
          [{ text: `agentdesk: checkout ${SHA}`, tone: 'accent' }],
          [{ text: 'agentdesk: plugin installed a@s', tone: 'green' }],
          [{ text: 'agentdesk: plugin skipped b@x (store not approved)', tone: 'yellow' }],
          [{ text: 'agentdesk: plugin failed c@s', tone: 'red' }],
          [{ text: '+ npm ci' }],
          [{ text: 'npm ERR' }],
          [{ text: 'plugin says hi' }],
          [{ text: '[output truncated]', tone: 'dim' }],
        ]);
      });

      it('a failed setup line is red', () => {
        const events = [
          ev(local(14, 29), { kind: 'setup_failed', text: 'agentdesk: setup failed exit=1', exitCode: 1 }),
        ];
        expect(props({ latest: test(), events }).test?.lines).toEqual([
          [{ text: 'agentdesk: setup failed exit=1', tone: 'red' }],
        ]);
      });
    });
  });

  it('an ended test shown as a log keeps its result', () => {
    const p = toRunnerSetupScriptProps(
      data({ latest: test({ status: 'passed', exitCode: null, endedAt: local(14, 25) }) }),
      now,
      {
        showEnded: true,
      },
    );
    expect(p.test).toMatchObject({ status: 'passed' });
  });
});

describe('setupScriptSaveProblem', () => {
  const ok = (s: string) => setupScriptSaveProblem(s, '');
  /** "é" is two bytes in UTF-8, so 32768 of them are exactly the 64 KiB limit. */
  const exactly = 'é'.repeat(32768);

  it('accepts a script of exactly 65536 bytes, multi-byte characters included', () => {
    expect(new TextEncoder().encode(exactly).length).toBe(65536);
    expect(ok(exactly)).toBeUndefined();
  });

  it('rejects 65537 bytes with the contract message, though it is fewer than 65537 characters', () => {
    const over = `${exactly}a`;
    expect(new TextEncoder().encode(over).length).toBe(65537);
    expect(over.length).toBeLessThan(65537);
    expect(ok(over)).toBe('Setup script is larger than 64 KiB');
  });

  it('rejects a change note over 200 characters', () => {
    expect(setupScriptSaveProblem('x', 'n'.repeat(201))).toMatch(/200/);
    expect(setupScriptSaveProblem('x', 'n'.repeat(200))).toBeUndefined();
  });
});

describe('setupWarningOf', () => {
  const done = (over: Partial<SetupTestDto> = {}) =>
    test({ status: 'passed', finishedAt: local(14, 23), endedAt: local(14, 40), ...over });

  it('has nothing to warn about without a saved script, even after a failed draft test', () => {
    expect(setupWarningOf(null, null)).toBeUndefined();
    expect(setupWarningOf(null, done({ status: 'failed', exitCode: 1 }))).toBeUndefined();
  });

  it('warns when the latest test failed', () => {
    expect(setupWarningOf(script(), done({ status: 'failed', exitCode: 1 }))?.kind).toBe('failed');
  });

  it('does not blame the saved script for a failed test of an unsaved draft', () => {
    const draftFailed = done({ status: 'failed', exitCode: 1, matchesCurrentScript: false });
    expect(setupWarningOf(script(), draftFailed)?.kind).toBe('untested');
  });

  it('treats an empty saved script as no script', () => {
    expect(setupWarningOf(script({ body: '' }), null)).toBeUndefined();
    expect(setupWarningOf(script({ body: '' }), done({ status: 'failed', exitCode: 1 }))).toBeUndefined();
  });

  it('reads a failure from status, not from an exit code of 0', () => {
    expect(setupWarningOf(script(), done({ status: 'failed', exitCode: 0 }))?.kind).toBe('failed');
    expect(setupWarningOf(script(), done({ status: 'passed', exitCode: 1 }))).toBeUndefined();
  });

  it('is quiet when the latest passing test matches the saved script, ended or not', () => {
    expect(setupWarningOf(script(), done())).toBeUndefined();
    expect(setupWarningOf(script(), done({ endedAt: null }))).toBeUndefined();
  });

  it('warns when the script changed since the last passing test', () => {
    expect(setupWarningOf(script(), done({ matchesCurrentScript: false }))?.kind).toBe('changed');
  });

  it('warns when a saved script was never tested, or its latest test has no result', () => {
    expect(setupWarningOf(script(), null)?.kind).toBe('untested');
    expect(setupWarningOf(script(), test({ status: 'ended', endedAt: local(14, 25) }))?.kind).toBe('untested');
  });
});

describe('setupStateWarningOf', () => {
  const lastTest = (over: Partial<NonNullable<RunnerSetupState['lastTest']>> = {}) => ({
    status: 'passed' as const,
    exitCode: 0,
    finishedAt: local(14, 23),
    matchesCurrentScript: true,
    ...over,
  });

  it('has nothing to warn about without a script', () => {
    expect(setupStateWarningOf({ version: null, lastTest: null })).toBeUndefined();
    expect(
      setupStateWarningOf({ version: null, lastTest: lastTest({ status: 'failed', exitCode: 1 }) }),
    ).toBeUndefined();
  });

  it('reads the raw fields as the script and test would give them', () => {
    expect(setupStateWarningOf({ version: 2, lastTest: lastTest({ status: 'failed', exitCode: 1 }) })).toBe('failed');
    expect(setupStateWarningOf({ version: 2, lastTest: lastTest({ matchesCurrentScript: false }) })).toBe('changed');
    expect(setupStateWarningOf({ version: 2, lastTest: null })).toBe('untested');
    expect(setupStateWarningOf({ version: 2, lastTest: lastTest() })).toBeUndefined();
    expect(
      setupStateWarningOf({ version: 2, lastTest: lastTest({ status: 'failed', matchesCurrentScript: false }) }),
    ).toBe('untested');
  });

  it('a test that ended without a result says untested', () => {
    expect(
      setupStateWarningOf({ version: 2, lastTest: lastTest({ status: 'ended', exitCode: null, finishedAt: null }) }),
    ).toBe('untested');
  });
});

describe('runnerSetupWarningOf', () => {
  const runner = (over: Partial<RunnerDto> & { name: string; id: string }): RunnerDto => ({
    projectId: PROJECT,
    description: null,
    isDefault: false,
    size: null,
    effectiveSize: { cpuMillicores: 1000, memoryMiB: 2048 },
    aboveMaximum: false,
    variables: 0,
    secrets: 0,
    exposedSecrets: 0,
    setupState: { version: 1, lastTest: null },
    usage: { rules: 1, blockingRuns: 0 },
    networkProfiles: {
      setup: { level: 'full', allowedRules: [], allowPackageManagers: true },
      agent: { level: 'full', allowedRules: [], allowPackageManagers: true },
    },
    networkAccess: { level: 'full', allowedRules: [], allowPackageManagers: true },
    createdAt: local(9, 0),
    updatedAt: local(9, 0),
    ...over,
  });
  const failed = {
    version: 3,
    lastTest: { status: 'failed' as const, exitCode: 1, finishedAt: local(14, 23), matchesCurrentScript: true },
  };
  const hrefOf = (id: string) => `/runners/${id}`;

  it('names the default runner first, then by name, and links its Setup script tab', () => {
    const warning = runnerSetupWarningOf(
      [
        runner({ id: 'z', name: 'Zed', setupState: failed }),
        runner({ id: 'a', name: 'Alpha', setupState: failed }),
        runner({ id: 'd', name: 'Default', isDefault: true, setupState: failed }),
      ],
      hrefOf,
    );
    expect(warning).toEqual({
      title: 'The last setup test of runner Default failed',
      detail: 'Runs on it still start, but setup may fail in them. Open the runner to see the log.',
      href: '/runners/d',
    });
  });

  it('orders unordered input by name when no runner is the default', () => {
    const warning = runnerSetupWarningOf(
      [runner({ id: 'z', name: 'Zed' }), runner({ id: 'a', name: 'Alpha' })],
      hrefOf,
    );
    expect(warning).toMatchObject({
      title: 'The setup script of runner Alpha has not passed a test yet',
      href: '/runners/a',
    });
  });

  it('ignores a runner no spawner uses', () => {
    const warning = runnerSetupWarningOf(
      [
        runner({ id: 'u', name: 'Alpha', usage: { rules: 0, blockingRuns: 0 } }),
        runner({
          id: 'b',
          name: 'Beta',
          setupState: {
            ...failed,
            lastTest: { ...failed.lastTest, status: 'passed', exitCode: 0, matchesCurrentScript: false },
          },
        }),
      ],
      hrefOf,
    );
    expect(warning).toMatchObject({
      title: 'The setup script of runner Beta changed since the last passing test',
      detail: 'Runs on it use the saved script as it is. Test it again to be sure it still works.',
    });
  });

  it('skips a runner in a good state and gives nothing when none is in a warning state or used', () => {
    expect(runnerSetupWarningOf([], hrefOf)).toBeUndefined();
    expect(
      runnerSetupWarningOf([runner({ id: 'u', name: 'Alpha', usage: { rules: 0, blockingRuns: 0 } })], hrefOf),
    ).toBeUndefined();
    expect(
      runnerSetupWarningOf([runner({ id: 'n', name: 'Alpha', setupState: { version: null, lastTest: null } })], hrefOf),
    ).toBeUndefined();
  });
});

describe('toSetupStepTest', () => {
  it('is idle without a test', () => {
    expect(toSetupStepTest({})).toEqual({ state: 'idle' });
  });

  // The workspace is deleted as soon as the result is recorded, so a finished test is always an ended one.
  it('still reports the result of a test whose workspace is already deleted', () => {
    const base = { script: script(), runnerName: 'Default', versions: [], plugins: noPlugins, events: [] };
    const passed = test({
      status: 'passed',
      exitCode: null,
      finishedAt: local(14, 23),
      endedAt: local(14, 23),
      checkoutSha: SHA,
    });
    const failed = test({
      status: 'failed',
      exitCode: 1,
      finishedAt: local(14, 23),
      endedAt: local(14, 23),
      checkoutSha: SHA,
    });
    expect(toSetupStepTest(toRunnerSetupScriptProps({ ...base, latest: passed }, now))).toMatchObject({
      state: 'passed',
      title: 'Setup passed',
      detail: expect.stringContaining('setup passed'),
    });
    expect(toSetupStepTest(toRunnerSetupScriptProps({ ...base, latest: failed }, now))).toMatchObject({
      state: 'failed',
      title: 'Setup failed',
    });
  });

  it('is idle for a test that ended without a result', () => {
    const latest = test({ status: 'ended', exitCode: null, finishedAt: null, endedAt: local(14, 25) });
    const view = toRunnerSetupScriptProps(
      { script: script(), runnerName: 'Default', versions: [], plugins: noPlugins, latest, events: [] },
      now,
    );
    expect(toSetupStepTest(view)).toEqual({ state: 'idle' });
  });

  it('shows a running test with the phase it is in', () => {
    const view = toRunnerSetupScriptProps(
      { script: script(), runnerName: 'Default', versions: [], plugins: noPlugins, latest: test(), events: [] },
      now,
    );
    expect(toSetupStepTest(view)).toMatchObject({ state: 'running', detail: expect.stringContaining('Clone') });
  });

  it('shows a settled test as passed or failed with the last-test summary', () => {
    const latest = test({ status: 'failed', exitCode: 1, finishedAt: local(14, 23), checkoutSha: SHA });
    const view = toRunnerSetupScriptProps(
      { script: script(), runnerName: 'Default', versions: [], plugins: noPlugins, latest, events: [] },
      now,
    );
    expect(toSetupStepTest(view)).toMatchObject({ state: 'failed', title: 'Setup failed' });
  });
});

describe('a failed setup explains itself', () => {
  const failedRun = (exitCode: number, output: string) =>
    props({
      script: script({ body: '#!/usr/bin/env bash\nset -e\necho hi\nsudo apt-get update\n' }),
      latest: test({ status: 'failed', exitCode, finishedAt: local(14, 23), checkoutSha: SHA }),
      events: [
        ev(local(14, 22, 10), { kind: 'setup_begin', text: 'agentdesk: setup begin' }),
        ev(local(14, 22, 11), { kind: 'setup_output', text: output, truncated: false }),
        ev(local(14, 22, 12), { kind: 'setup_failed', text: `agentdesk: setup failed exit=${exitCode}`, exitCode }),
      ],
    });

  it('names the exit code, quotes the failing script line and the error output', () => {
    const p = failedRun(127, '/tmp/tmp.U1RRh1KlsN: line 4: sudo: command not found\n');
    expect(p.test?.failure).toEqual({
      title: 'Setup script failed: exit 127 (command not found)',
      detail: 'Line 4 of the script: sudo apt-get update. Output: sudo: command not found',
    });
  });

  it('shows the script as "setup script, line N" instead of the runner temp path', () => {
    const p = failedRun(127, '/tmp/tmp.U1RRh1KlsN: line 4: sudo: command not found\n');
    const text = p.test?.lines.map((l) => l.map((x) => x.text).join('')).join('\n');
    expect(text).toContain('setup script, line 4: sudo: command not found');
    expect(text).not.toContain('/tmp/tmp.');
  });

  it('without a line number, still gives the exit meaning; the draft script is not quoted when it differs', () => {
    const p = failedRun(1, 'npm ERR! missing script\n');
    expect(p.test?.failure?.title).toBe('Setup script failed: exit 1');
    expect(p.test?.failure?.detail).toBe('Output: npm ERR! missing script');
    const draft = props({
      latest: test({ status: 'failed', matchesCurrentScript: false, finishedAt: local(14, 23) }),
      events: [
        ev(local(14, 22, 11), { kind: 'setup_output', text: 'x: line 2: boom\n', truncated: false }),
        ev(local(14, 22, 12), { kind: 'setup_failed', text: 'agentdesk: setup failed exit=2', exitCode: 2 }),
      ],
    });
    expect(draft.test?.failure?.detail).not.toContain('of the script:');
  });

  it('a passing or running test has no failure summary', () => {
    expect(props({ latest: test({ status: 'running' }) }).test?.failure).toBeUndefined();
  });
});

describe('toEnvRows', () => {
  const at = new Date('2026-11-12T12:00:00.000Z');
  const entry = (over: Partial<EnvEntryDto>): EnvEntryDto => ({
    name: 'NAME',
    kind: 'plain',
    value: 'v',
    mode: null,
    gateway: null,
    updatedAt: '2026-11-12T11:59:40.000Z',
    updatedBy: 'kim-hale',
    ...over,
  });

  it('a plain row carries its value and no meta', () => {
    expect(toEnvRows([entry({ name: 'DB_HOST', value: 'db.internal' })], at)).toEqual([
      { name: 'DB_HOST', value: 'db.internal' },
    ]);
  });

  it('an empty plain value maps to the empty string', () => {
    expect(toEnvRows([entry({ value: '' })], at)).toEqual([{ name: 'NAME', value: '' }]);
  });

  it('a secret row says when and by whom it was set, 2 days ago', () => {
    const secret = entry({
      name: 'NPM_TOKEN',
      kind: 'secret',
      value: null,
      mode: 'exposed',
      updatedAt: '2026-11-10T11:00:00.000Z',
    });
    expect(toEnvRows([secret], at)).toEqual([
      { name: 'NPM_TOKEN', meta: 'Set 2 days ago by kim-hale', mode: 'exposed' },
    ]);
  });

  it('a secret set seconds ago reads "Set just now by ..."', () => {
    const secret = entry({ kind: 'secret', value: null, mode: 'setup_only' });
    expect(toEnvRows([secret], at)).toEqual([{ name: 'NAME', meta: 'Set just now by kim-hale', mode: 'setup_only' }]);
  });

  it('a Gateway secret row carries its mode and gateway', () => {
    const gateway = { hosts: ['api.example.com'], attach: { kind: 'basic' as const } };
    const secret = entry({ kind: 'secret', value: null, mode: 'gateway', gateway });
    expect(toEnvRows([secret], at)).toEqual([
      { name: 'NAME', meta: 'Set just now by kim-hale', mode: 'gateway', gateway },
    ]);
  });

  it('a secret set minutes, hours, a day or long ago', () => {
    const secret = (updatedAt: string) => entry({ kind: 'secret', value: null, mode: 'exposed', updatedAt });
    const metas = toEnvRows(
      [
        secret('2026-11-12T11:45:00.000Z'),
        secret('2026-11-12T09:00:00.000Z'),
        secret('2026-11-11T09:00:00.000Z'),
        secret('2026-11-03T09:00:00.000Z'),
      ],
      at,
    ).map((r) => r.meta);
    expect(metas).toEqual([
      'Set 15 min ago by kim-hale',
      'Set 3 hours ago by kim-hale',
      'Set 1 day ago by kim-hale',
      'Set Nov 3 by kim-hale',
    ]);
  });

  it('never reads the value of a secret, even a stray one', () => {
    const [row] = toEnvRows([entry({ kind: 'secret', value: 'test-token-not-real-1' })], at);
    expect(row).not.toHaveProperty('value');
    expect(JSON.stringify(row)).not.toContain('test-token-not-real-1');
  });

  it('keeps the server order', () => {
    expect(toEnvRows([entry({ name: 'B' }), entry({ name: 'A' })], at).map((r) => r.name)).toEqual(['B', 'A']);
  });
});

describe('a setup test with blocked sites', () => {
  const blockedEvents = (hosts: string[]) =>
    hosts.map((host) =>
      ev(local(14, 22, 5), { kind: 'blocked_site', host, scope: 'site', text: `Network access blocked ${host}.` }),
    );
  const outputLines = (n: number) =>
    Array.from({ length: n }, (_, i) => ev(local(14, 22, 6), { kind: 'setup_output', text: `out ${i + 1}\n` }));
  const failedWith = (events: RunEventDto[]) =>
    props({
      latest: test({ status: 'failed', exitCode: 1, finishedAt: local(14, 23) }),
      events: [...events, ev(local(14, 22, 30), { kind: 'setup_failed', exitCode: 1 })],
    });

  it('keeps every blocked site line of a long log', () => {
    const p = props({ latest: test(), events: [...blockedEvents(['a.test', 'b.test']), ...outputLines(5001)] });
    const lines = p.test?.lines.map((l) => l.map((x) => x.text).join('')) ?? [];
    expect(lines.filter((l) => /^Network access blocked/.test(l))).toEqual([
      'Network access blocked a.test.',
      'Network access blocked b.test.',
    ]);
    expect(lines.filter((l) => /^out /.test(l))).toHaveLength(5000);
    expect(lines).not.toContain('out 1');
  });

  it.each([
    [['a.test'], 'Network access blocked a.test.'],
    [['a.test', 'b.test', 'c.test', 'd.test'], 'Network access blocked a.test and 3 more. The log lists them all.'],
  ])('names the blocked sites %s in the failure banner', (hosts, text) => {
    expect(failedWith(blockedEvents(hosts)).test?.failure).toEqual({
      title: 'Setup script failed: exit 1',
      detail: text,
    });
  });
});

describe('the agent of a setup test', () => {
  const pick = (id: string, provider: string, name: string, isDefault = false) =>
    ({ id, provider, name, isDefault }) as AgentDto;
  const agents = [
    pick('c1', 'codex', 'Second coder'),
    pick('a1', 'claude', 'Agent'),
    pick('a2', 'claude', 'Reviewer', true),
    pick('o1', 'opencode', 'Open'),
  ];
  const plugin = (id: string, label: string) => ({ id, logo: id, capabilities: { label } }) as AgentPluginDto;
  const agentPlugins = [
    plugin('claude', 'Claude Code'),
    plugin('codex', 'OpenAI Codex'),
    plugin('opencode', 'OpenCode'),
  ];
  const openCode = { id: 'o1', name: 'Open', kind: 'opencode' };
  const done = { status: 'passed' as const, finishedAt: local(14, 24, 41), endedAt: local(14, 24, 41) };
  const failedOne = { installed: [], skipped: [], failed: ['lint@acme'] };

  it('offers one choice per configured agent kind, the default first and marked', () => {
    expect(props({ agents, agentPlugins }).testAgents).toEqual([
      { id: 'a2', label: 'Claude Code (default)' },
      { id: 'c1', label: 'OpenAI Codex' },
      { id: 'o1', label: 'OpenCode' },
    ]);
  });

  it('offers no choice while the agents are not known', () => {
    expect(props()).not.toHaveProperty('testAgents');
  });

  it('says in the last-test summary which agent it tested, and counts failed plugins', () => {
    const p = props({ agents, agentPlugins, latest: test({ ...done, agent: openCode, plugins: failedOne }) });
    expect(p.lastTest?.summary).toBe('Today 14:22 by kim-hale, 2m 41s. Tested with OpenCode. 1 failed, setup passed.');
    expect(p.lastTest?.pluginsFailed).toBe(1);
  });

  it('a test from before agents were stored says the agent was not recorded', () => {
    const p = props({ agents, agentPlugins, latest: test({ ...done, agent: null }) });
    expect(p.lastTest?.summary).toContain('Agent not recorded.');
  });

  it("names a kind with no installed plugin by the agent's name", () => {
    const p = props({ agents, agentPlugins: [], latest: test({ ...done, agent: openCode }) });
    expect(p.lastTest?.summary).toContain('Tested with Open.');
  });

  it('the running test names its agent, and only a test of another kind ignores the default preview', () => {
    const other = props({ agents, agentPlugins, latest: test({ agent: openCode }) }).test;
    expect(other?.agent).toBe('OpenCode');
    expect(other?.otherAgent).toBe(true);
    const same = props({ agents, agentPlugins, latest: test({ agent: { id: 'a1', name: 'Agent', kind: 'claude' } }) });
    expect(same.test?.otherAgent).toBeUndefined();
    expect(props({ latest: test() }).test?.agent).toBeUndefined();
  });

  it("does not show another kind's test results as the default agent's plugins", () => {
    const p = props({
      agents,
      agentPlugins,
      plugins: noPreview,
      latest: test({ ...done, agent: openCode, plugins: failedOne }),
    });
    expect(p.plugins.plugins).toEqual([]);
    expect(p.plugins.emptyNote).toContain('Test the setup');
  });

  it("lists the default agent's own entry when its plugin names no settings file for the top level", () => {
    const entry = {
      kind: 'codex',
      isDefault: true,
      status: 'listed' as const,
      configPaths: ['.codex/config.toml'],
      foundPaths: ['.codex/config.toml'],
      plugins: [{ id: 'a@s', name: 'a', store: 's', state: 'will_install' as const }],
    };
    const listed = props({ plugins: { ...noPreview, agents: [entry] } });
    expect(listed.plugins).toEqual({
      plugins: [{ id: 'a@s', state: 'will_install' }],
      settingsPath: '.codex/config.toml',
    });
    expect(listed.pluginsFromTest).toBeUndefined();
    const broken = props({ plugins: { ...noPreview, agents: [{ ...entry, status: 'unreadable', plugins: [] }] } });
    expect(broken.plugins.error).toBe('Could not read .codex/config.toml from the repository.');
    const none = props({ plugins: { ...noPreview, agents: [{ ...entry, status: 'no_preview', plugins: [] }] } });
    expect(none.pluginsFromTest).toBe(true);
  });

  it('the onboarding step says a failed plugin next to passed', () => {
    const view = props({ latest: test({ ...done, plugins: failedOne }) });
    expect(toSetupStepTest({ lastTest: view.lastTest })).toMatchObject({ title: 'Setup passed, 1 plugin failed' });
  });
});

describe('agent plugin blocks', () => {
  const planned = { id: 'a@s', name: 'a', store: 's', state: 'will_install' as const };
  const entry = (kind: string, over: Partial<PluginsDto['agents'][number]> = {}): PluginsDto['agents'][number] => ({
    kind,
    isDefault: false,
    status: 'listed',
    configPaths: [`.${kind}/config`],
    foundPaths: [`.${kind}/config`],
    plugins: [],
    ...over,
  });
  const preview = (...agents: PluginsDto['agents']): PluginsDto => ({ ...noPlugins, agents });
  const missing = { status: 'no_config' as const, foundPaths: [] };
  const ran = (kind: string, over: Partial<SetupTestDto> = {}) =>
    test({
      agent: { id: 'x', name: 'X', kind },
      status: 'passed',
      finishedAt: local(14, 24),
      endedAt: local(14, 24),
      ...over,
    });
  const agentPlugins = [{ id: 'claude', capabilities: { label: 'Claude Code' } } as AgentPluginDto];
  const blocks = (over: Parameters<typeof props>[0]) => props({ agentPlugins, ...over }).agentBlocks;

  it('gives one block per agent kind, the default marked, with what will install', () => {
    const got = blocks({ plugins: preview(entry('claude', { isDefault: true, plugins: [planned] }), entry('codex')) });
    expect(got).toMatchObject([
      {
        kind: 'claude',
        label: 'Claude Code (default)',
        paths: ['.claude/config'],
        plugins: [{ id: 'a@s', state: 'will_install' }],
      },
      { kind: 'codex', label: 'codex', plugins: [] },
    ]);
  });

  it('is absent while the preview lists no agents', () => {
    expect(props().agentBlocks).toBeUndefined();
  });

  it('warns of a missing config only when another agent has plugins', () => {
    const warned = blocks({ plugins: preview(entry('claude', { plugins: [planned] }), entry('codex', missing)) });
    expect(warned?.[1]?.noConfig).toEqual({ warn: true, addPath: '.codex/config' });
    const neutral = blocks({ plugins: preview(entry('claude'), entry('codex', missing)) });
    expect(neutral?.[1]?.noConfig).toEqual({ warn: false, addPath: '.codex/config' });
  });

  it('says what could not be read and keeps only what could', () => {
    const got = blocks({
      plugins: preview(
        entry('claude', { status: 'unreadable', foundPaths: [], plugins: [] }),
        entry('opencode', { status: 'unreadable', configPaths: ['a.json', 'b.json'], plugins: [planned] }),
      ),
    });
    expect(got?.[0]?.error).toBe('Could not read .claude/config from the repository.');
    expect(got?.[1]?.error).toBe("Could not read all of this agent's plugin config from the repository.");
    expect(got?.[1]?.plugins).toEqual([{ id: 'a@s', state: 'will_install' }]);
  });

  it('keeps the tested line per agent kind', () => {
    const got = blocks({
      plugins: preview(entry('claude'), entry('codex'), entry('opencode'), entry('other')),
      kindTests: {
        claude: { test: ran('claude') },
        codex: { test: ran('codex', { plugins: { installed: [], skipped: [], failed: ['b@s'] } }) },
        opencode: { test: null },
      },
    });
    expect(got?.map((b) => b.tested)).toEqual([
      { text: 'Tested today 14:22: passed' },
      { text: 'Tested today 14:22: passed, 1 plugin failed', tone: 'warn' },
      { text: 'Not tested on this runner' },
      undefined,
    ]);
  });

  it('says tested on an older script, a failed setup, a running test and one without a result', () => {
    const line = (t: SetupTestDto) =>
      blocks({ plugins: preview(entry('claude')), kindTests: { claude: { test: t } } })?.[0]?.tested;
    expect(line(ran('claude', { matchesCurrentScript: false }))).toEqual({
      text: 'Tested today 14:22 on an older script: passed',
    });
    expect(line(ran('claude', { status: 'failed' }))).toEqual({
      text: 'Tested today 14:22: setup failed',
      tone: 'err',
    });
    expect(line(ran('claude', { status: 'running', finishedAt: null, endedAt: null }))).toEqual({
      text: 'Testing now',
    });
    expect(line(ran('claude', { status: 'ended', finishedAt: null }))).toEqual({
      text: 'Tested today 14:22: ended without a result',
      tone: 'warn',
    });
  });

  it("says when a kind's last test could not be loaded", () => {
    const got = blocks({ plugins: preview(entry('claude')), kindTests: { claude: { failed: true } } });
    expect(got?.[0]?.tested).toEqual({ text: 'Could not load the last test.', tone: 'err' });
  });

  it('does not say "not tested" while the last test has no agent recorded', () => {
    const got = blocks({
      plugins: preview(entry('claude')),
      latest: test({ status: 'passed', finishedAt: local(14, 24), agent: null }),
      kindTests: { claude: { test: null } },
    });
    expect(got?.[0]?.tested).toEqual({ text: 'No test recorded for this agent' });
  });

  it('says how many plugins the list leaves out', () => {
    expect(blocks({ plugins: preview(entry('claude', { plugins: [planned], more: 4 })) })?.[0]?.more).toBe(4);
  });

  it('takes the latest test over the fetched one of its kind', () => {
    const got = blocks({
      plugins: preview(entry('claude')),
      latest: ran('claude', { status: 'failed' }),
      kindTests: { claude: { test: null } },
    });
    expect(got?.[0]?.tested?.text).toBe('Tested today 14:22: setup failed');
  });

  it('shows the last test of a kind it cannot preview', () => {
    const of = (t: SetupTestDto | null) =>
      blocks({
        plugins: preview(entry('codex', { status: 'no_preview' })),
        kindTests: { codex: { test: t } },
      })?.[0];
    expect(of(ran('codex', { plugins: { installed: ['a@s'], skipped: [], failed: ['b@s'] } }))).toMatchObject({
      fromTest: true,
      plugins: [
        { id: 'a@s', state: 'installed' },
        { id: 'b@s', state: 'failed' },
      ],
    });
    expect(of(ran('codex'))).toMatchObject({ plugins: [], emptyNote: 'No plugin results from the last test.' });
    expect(of(null)?.emptyNote).toBe(
      "Agent Desk cannot preview this agent's plugins. Test the setup to see what installs and what fails.",
    );
    expect(blocks({ plugins: preview(entry('codex', { status: 'no_preview' })) })?.[0]?.loading).toBe(true);
  });
});
