import {
  type AgentDto,
  type AgentPluginDto,
  PutSetupScriptRequest,
  SetupScriptBody,
  type EnvEntryDto,
  type PluginsDto,
  type RunEventDto,
  type RunnerDto,
  type RunnerSetupState,
  type RunnerSize,
  type SetupScriptDto,
  type SetupScriptVersionDto,
  type SetupTestDto,
} from '@agentdesk/contracts';
import { z } from 'zod';
import type { AgentPluginBlock, EnvEntryRow, ScriptVersion, SetupPhase, TermLine, TermTone } from '@/components';
import type { LastSetupTest, RunnerSetupScriptProps, SetupStepTest, SetupTestView } from '@/screens';
import type { FrameWarning } from '@/screens/DeskFrame';
import { runnerSizeText } from '../runners/map';
import { relativeTime } from '../relativeTime';
import { plainLines, SCROLLBACK_MAX_LINES } from '../runs/detail.map';
import { clockTime } from '../runs/map';

/** What a runner's Setup script tab shows, without the callbacks the route adds. */
export type SetupViewProps = Omit<
  RunnerSetupScriptProps,
  'onSave' | 'onTest' | 'onEndTest' | 'onViewLog' | 'onViewVersion' | 'onRestore'
>;

export interface SetupData {
  /** The runner the script belongs to. */
  runnerName: string;
  /** The runner's own size; null or absent when it follows the project's (no size of its own). */
  runnerSize?: RunnerSize | null;
  script: SetupScriptDto | null;
  versions: SetupScriptVersionDto[];
  /** The preview; null until it is loaded. */
  plugins: PluginsDto | null;
  latest: SetupTestDto | null;
  events: RunEventDto[];
  /** The project's agents, to pick from; absent while unknown or when the viewer may not read them. */
  agents?: AgentDto[] | undefined;
  agentPlugins?: readonly AgentPluginDto[] | undefined;
  /** The runner's latest test of each agent kind; a kind with no entry is still loading. */
  kindTests?: Readonly<Record<string, KindTest | undefined>> | undefined;
}

/** One kind's latest test as fetched: `test` is null when the kind has none; `failed`: it could not be loaded. */
export type KindTest = { test: SetupTestDto | null } | { failed: true };

type KindName = (agent: NonNullable<SetupTestDto['agent']>) => string;

/** A test's agent kind as its plugin names it; the agent's own name when that plugin is not offered. */
const kindNameOf =
  (plugins: readonly AgentPluginDto[]): KindName =>
  (agent) =>
    plugins.find((p) => p.id === agent.kind)?.capabilities.label ?? agent.name;

/** One choice per agent kind the project has, the default first: the default agent stands for its own kind. */
function testAgentsOf(agents: AgentDto[], plugins: readonly AgentPluginDto[]) {
  const ordered = [...agents].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  return ordered
    .filter((a, i) => ordered.findIndex((b) => b.provider === a.provider) === i)
    .map((a) => {
      const label = kindNameOf(plugins)({ id: a.id, name: a.name, kind: a.provider });
      return { id: a.id, label: a.isDefault ? `${label} (default)` : label };
    });
}

const SHA7 = 7;
const NOTE_MAX = 200;

/**
 * What stops a save or a test before it is sent: the script over 64 KiB (UTF-8 bytes, the contract's own message), a
 * change note over 200 characters. Undefined when the request is fine.
 */
export function setupScriptSaveProblem(script: string, note: string): string | undefined {
  const body = SetupScriptBody.safeParse(script);
  if (!body.success) return body.error.issues[0]?.message ?? 'The setup script is not valid.';
  if (!PutSetupScriptRequest.shape.note.safeParse(note.trim()).success) {
    return `Change note is longer than ${NOTE_MAX} characters`;
  }
  return undefined;
}

// The runner's log markers and output chunks arrive as `lifecycle` run events (packages/core's LogLineKind). Payloads
// are untrusted: only this shape is read, anything else is skipped.
const KINDS = [
  'checkout',
  'plugins_begin',
  'plugin_installed',
  'plugin_skipped',
  'plugin_failed',
  'plugins_end',
  'setup_begin',
  'setup_skipped',
  'setup_passed',
  'setup_failed',
  'setup_timed_out',
  'setup_output',
  'plugin_output',
  'blocked_site',
] as const;
const Payload = z.object({
  kind: z.enum(KINDS),
  text: z.string().optional(),
  pluginId: z.string().optional(),
  sha: z.string().optional(),
  exitCode: z.number().int().optional(),
  truncated: z.boolean().optional(),
  host: z.string().optional(),
  scope: z.enum(['site', 'path']).optional(),
});
type Payload = z.infer<typeof Payload>;
type Kind = (typeof KINDS)[number];

interface Parsed {
  ts: number;
  p: Payload;
}

const parseEvents = (events: RunEventDto[]): Parsed[] =>
  events.flatMap((e) => {
    if (e.type !== 'lifecycle') return [];
    const p = Payload.safeParse(e.payload);
    return p.success ? [{ ts: Date.parse(e.ts), p: p.data }] : [];
  });

/** "48s", "2m 31s". */
function shortDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${total % 60}s`;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
/**
 * Ended: the workspace is gone. The backend sets `endedAt` for every test; `status` becomes `ended` only when no
 * result was recorded, so a test that passed and was later ended keeps status `passed` with `endedAt` set.
 */
const isEnded = (t: SetupTestDto) => t.endedAt !== null || t.status === 'ended';
const isOpen = (t: SetupTestDto) => !isEnded(t);
const settled = (t: SetupTestDto) => t.status === 'passed' || t.status === 'failed';

/** The plugin ids each state holds: from the events in order, then what only the test row knows. */
function pluginStates(
  test: SetupTestDto,
  parsed: Parsed[],
): { id: string; state: 'installed' | 'skipped' | 'failed' }[] {
  const out: { id: string; state: 'installed' | 'skipped' | 'failed' }[] = [];
  const add = (id: string | undefined, state: 'installed' | 'skipped' | 'failed') => {
    if (id !== undefined && !out.some((o) => o.id === id)) out.push({ id, state });
  };
  const byKind = { plugin_installed: 'installed', plugin_skipped: 'skipped', plugin_failed: 'failed' } as const;
  for (const { p } of parsed) if (p.kind in byKind) add(p.pluginId, byKind[p.kind as keyof typeof byKind]);
  for (const id of test.plugins.installed) add(id, 'installed');
  for (const id of test.plugins.skipped) add(id, 'skipped');
  for (const id of test.plugins.failed) add(id, 'failed');
  return out;
}

function phasesOf(test: SetupTestDto, parsed: Parsed[], plugins: { state: string }[], now: Date): SetupPhase[] {
  const first = (...kinds: Kind[]) => parsed.find((x) => kinds.some((k) => k === x.p.kind));
  const checkout = first('checkout');
  const sha = checkout?.p.sha ?? test.checkoutSha ?? undefined;
  const cloned = checkout !== undefined || test.checkoutSha !== null;
  const begin = first('setup_begin');
  const result = resultMarker(parsed);
  const setupFirst = setupRanFirst(parsed);
  const pluginsDone =
    first('plugins_end') !== undefined || (!setupFirst && (begin !== undefined || result !== undefined));

  const clone: SetupPhase = cloned
    ? { label: 'Clone', state: 'done', ...(sha !== undefined && { detail: sha.slice(0, SHA7) }) }
    : { label: 'Clone', state: settled(test) ? 'failed' : 'active' };

  const count = (s: string) => plugins.filter((p) => p.state === s).length;
  const counts = [
    count('installed') > 0 && `${count('installed')} installed`,
    count('skipped') > 0 && `${count('skipped')} skipped`,
    count('failed') > 0 && `${count('failed')} failed`,
  ].filter((x): x is string => x !== false);
  const pluginsPhase: SetupPhase = pluginsDone
    ? { label: 'Plugins', state: 'done', detail: counts.length > 0 ? counts.join(', ') : 'none enabled' }
    : { label: 'Plugins', state: (setupFirst ? result !== undefined : cloned) ? 'active' : 'pending' };

  const took = begin && result ? ` after ${shortDuration(result.ts - begin.ts)}` : '';
  let setup: SetupPhase;
  switch (result?.p.kind) {
    case 'setup_skipped':
      setup = { label: 'Setup', state: 'done', detail: 'no script' };
      break;
    case 'setup_passed':
      setup = { label: 'Setup', state: 'done', detail: `exit 0${took}` };
      break;
    case 'setup_failed':
      setup = { label: 'Setup', state: 'failed', detail: `exit ${result.p.exitCode ?? test.exitCode ?? 1}${took}` };
      break;
    case 'setup_timed_out':
      setup = { label: 'Setup', state: 'failed', detail: `timed out${took}` };
      break;
    default:
      setup = begin
        ? { label: 'Setup', state: 'active', detail: `running for ${shortDuration(now.getTime() - begin.ts)}` }
        : { label: 'Setup', state: pluginsDone ? 'active' : 'pending' };
  }

  return setupFirst ? [clone, setup, pluginsPhase] : [clone, pluginsPhase, setup];
}

/** bash names the script by its temp path ("/tmp/tmp.Ab1: line 11: ..."); the person knows it as the setup script. */
const scriptName = (text: string) =>
  text.replace(/^\/tmp\/tmp\.[A-Za-z0-9]+: line (\d+): /gm, 'setup script, line $1: ');

const EXIT_MEANING: Record<number, string> = {
  126: 'command not executable',
  127: 'command not found',
  130: 'interrupted',
  137: 'killed, out of memory or timed out',
};
const DETAIL_MAX = 200;

/** The blocked sites in one sentence: the first by name, and how many more. Undefined when none was blocked. */
function blockedDetail(parsed: Parsed[]): string | undefined {
  const sites = new Map(
    parsed.flatMap(({ p }) => (p.kind === 'blocked_site' && p.host !== undefined ? [[p.host, p.scope] as const] : [])),
  );
  const [first] = sites;
  if (first === undefined) return undefined;
  const [host, scope] = first;
  return sites.size === 1
    ? `Network access blocked ${host}${scope === 'path' ? ', some paths' : ''}.`
    : `Network access blocked ${host} and ${sites.size - 1} more. The log lists them all.`;
}

/**
 * Why setup failed, in words: what the exit code means, the failing line of the script (only when the test ran the saved
 * script, so the line is the one shown) and the output that line printed. Undefined unless setup failed or timed out.
 */
function failureOf(test: SetupTestDto, parsed: Parsed[], script: SetupScriptDto | null): SetupTestView['failure'] {
  const marker = resultMarker(parsed);
  const blocked = blockedDetail(parsed);
  if (marker?.p.kind === 'setup_timed_out') {
    return {
      title: 'Setup script timed out',
      detail: blocked ?? 'It did not finish within the time limit and was stopped.',
    };
  }
  if (marker?.p.kind !== 'setup_failed') return undefined;
  const code = marker.p.exitCode ?? test.exitCode ?? 1;
  const meaning = EXIT_MEANING[code];
  const title = `Setup script failed: exit ${code}${meaning ? ` (${meaning})` : ''}`;
  // A refused site is the likelier cause than the line that tripped over it.
  if (blocked !== undefined) return { title, detail: blocked };
  const output = parsed
    .flatMap(({ p }) => (p.kind === 'setup_output' ? scriptName(p.text ?? '').split(/\r?\n/) : []))
    .map((l) => l.trim())
    .filter((l) => l !== '');
  const at = output
    .map((l) => /^setup script, line (\d+): (.*)$/.exec(l))
    .filter((m) => m !== null)
    .at(-1);
  const lineNo = at ? Number(at[1]) : undefined;
  const message = (at ? at[2] : output.at(-1)) ?? undefined;
  const source =
    lineNo !== undefined && script !== null && test.matchesCurrentScript
      ? script.body.split('\n')[lineNo - 1]?.trim()
      : undefined;
  const detail = [
    source ? `Line ${lineNo} of the script: ${source.slice(0, DETAIL_MAX)}.` : undefined,
    message ? `Output: ${message.slice(0, DETAIL_MAX)}` : undefined,
  ]
    .filter((x): x is string => x !== undefined)
    .join(' ');
  return {
    title,
    detail: detail === '' ? 'The script printed no output. Open the log below.' : detail,
  };
}

const markerTone: Partial<Record<Kind, TermTone>> = {
  plugin_installed: 'green',
  plugin_skipped: 'yellow',
  plugin_failed: 'red',
  setup_failed: 'red',
  setup_timed_out: 'red',
  checkout: 'accent',
  plugins_begin: 'accent',
  plugins_end: 'accent',
  setup_begin: 'accent',
  setup_skipped: 'accent',
  setup_passed: 'accent',
};

/**
 * The test's log as terminal lines: the runner's markers toned, script and plugin output as plain text. The newest
 * SCROLLBACK_MAX_LINES only; blocked-site lines are not counted there and never dropped.
 */
function logLines(parsed: Parsed[]): TermLine[] {
  const lines: TermLine[] = [];
  const blocked = new Set<TermLine>();
  for (const { p } of parsed) {
    const text = p.text ?? p.kind;
    if (p.kind === 'setup_output' || p.kind === 'plugin_output') {
      lines.push(...plainLines(scriptName(text).replace(/\r?\n$/, '')));
      if (p.truncated === true) lines.push([{ text: '[output truncated]', tone: 'dim' }]);
      continue;
    }
    const tone = markerTone[p.kind];
    for (const line of plainLines(text)) {
      const toned = line.map((span) => (tone ? { ...span, tone } : span));
      if (p.kind === 'blocked_site') blocked.add(toned);
      lines.push(toned);
    }
  }
  let dropped = lines.length - blocked.size - SCROLLBACK_MAX_LINES;
  return lines.filter((line) => blocked.has(line) || dropped-- <= 0);
}

const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

type Result = 'passed' | 'failed';

const RESULT_KINDS: Kind[] = ['setup_passed', 'setup_skipped', 'setup_failed', 'setup_timed_out'];
/**
 * How setup ended: the last result marker, as the worker reads it, since plugin code can print one before the runner's
 * own. Its time is the first print after setup began: the runner prints it again after the plugins.
 */
function resultMarker(parsed: Parsed[]): Parsed | undefined {
  const last = parsed.filter((x) => RESULT_KINDS.some((k) => k === x.p.kind)).at(-1);
  if (!last) return undefined;
  const ran = parsed.slice(parsed.findIndex((x) => x.p.kind === 'setup_begin') + 1);
  return { ...last, ts: ran.find((x) => x.p.kind === last.p.kind)?.ts ?? last.ts };
}

/**
 * With a setup script, the runner installs the plugins after setup only for Setup only secrets, OpenCode or a setup
 * test with no default agent. Otherwise, without a script, and in older logs, it installs them before setup. The marker
 * order says which.
 */
function setupRanFirst(parsed: Parsed[]): boolean {
  const first = parsed.find((x) => ['plugins_begin', 'plugins_end', 'setup_begin'].includes(x.p.kind));
  return first?.p.kind === 'setup_begin';
}

/**
 * How setup went. The backend stores `exitCode` only for `setup_failed` (null for a pass, a skip and a timeout), so
 * the result comes from the test's result marker, else its status (`passed`/`failed` are set only when a result was
 * recorded), else a recorded finish. Undefined: no result (still running, or ended without one).
 */
function resultOf(test: SetupTestDto, parsed: Parsed[]): Result | undefined {
  const marker = resultMarker(parsed);
  // While plugins still install after setup, the test is not done: only the test row can say so.
  const installing = setupRanFirst(parsed) && !parsed.some((x) => x.p.kind === 'plugins_end');
  if (marker && !installing)
    return marker.p.kind === 'setup_passed' || marker.p.kind === 'setup_skipped' ? 'passed' : 'failed';
  if (test.status === 'passed' || test.status === 'failed') return test.status;
  if (test.finishedAt !== null) return test.exitCode === null || test.exitCode === 0 ? 'passed' : 'failed';
  return undefined;
}

/** The last part of the summary: how setup ended, never an exit code the test does not have. */
function setupOutcome(test: SetupTestDto, parsed: Parsed[], result: Result): string {
  const marker = resultMarker(parsed);
  if (marker?.p.kind === 'setup_skipped') return 'setup skipped';
  if (marker?.p.kind === 'setup_timed_out') return 'setup timed out';
  const exitCode = marker?.p.exitCode ?? test.exitCode;
  if (exitCode !== null && exitCode !== undefined) return `setup exited ${exitCode}`;
  return result === 'passed' ? 'setup passed' : 'setup failed';
}

function lastTestOf(test: SetupTestDto, parsed: Parsed[], now: Date, kindName: KindName): LastSetupTest | undefined {
  const result = resultOf(test, parsed);
  // Still running: nothing to report yet.
  if (result === undefined && !isEnded(test)) return undefined;
  const created = new Date(test.createdAt);
  const when = sameDay(created, now) ? `Today ${clockTime(test.createdAt)}` : relativeTime(test.createdAt, now);
  if (result === undefined) {
    return {
      result: 'ended',
      matchesSaved: false,
      summary: `${when} by ${test.startedBy}. The test ended before setup finished.`,
    };
  }
  const took = test.finishedAt === null ? '' : `, ${shortDuration(Date.parse(test.finishedAt) - created.getTime())}`;
  const { installed, skipped, failed } = test.plugins;
  const tested = test.agent === null ? 'Agent not recorded' : `Tested with ${kindName(test.agent)}`;
  const parts = [
    test.checkoutSha !== null && 'Clone',
    installed.length > 0 && `${plural(installed.length, 'plugin', 'plugins')} installed`,
    skipped.length > 0 && `${skipped.length} skipped`,
    failed.length > 0 && `${failed.length} failed`,
    setupOutcome(test, parsed, result),
  ].filter((x): x is string => x !== false);
  return {
    result,
    matchesSaved: test.matchesCurrentScript,
    summary: `${when} by ${test.startedBy}${took}. ${tested}. ${parts.join(', ')}.`,
    ...(failed.length > 0 && { pluginsFailed: failed.length }),
  };
}

/** Until the plugin step ends, an empty plugin list means "not yet", never "none". */
function pluginsNoteOf(status: SetupTestView['status'], phases: SetupPhase[], parsed: Parsed[]): string | undefined {
  if (phases.some((p) => p.label === 'Plugins' && p.state === 'done')) return undefined;
  if (status !== 'running') return 'No plugin results.';
  return setupRanFirst(parsed) ? 'Plugins install after setup.' : 'No plugin results yet.';
}

/** How the runner's last test of one agent kind went, as the kind's plugin block says it. */
function testedLine(
  test: SetupTestDto | null,
  now: Date,
  unrecorded: boolean,
): NonNullable<AgentPluginBlock['tested']> {
  // With a last test of no recorded agent, "not tested" could contradict the banner: that test may have run this kind.
  if (test === null) return { text: unrecorded ? 'No test recorded for this agent' : 'Not tested on this runner' };
  const result = stateResultOf(test);
  if (result === undefined && !isEnded(test)) return { text: 'Testing now' };
  const created = new Date(test.createdAt);
  const when = sameDay(created, now) ? `today ${clockTime(test.createdAt)}` : relativeTime(test.createdAt, now);
  if (result === undefined) return { text: `Tested ${when}: ended without a result`, tone: 'warn' };
  const failed = test.plugins.failed.length;
  const outcome = [
    result === 'passed' ? 'passed' : 'setup failed',
    failed > 0 && `${plural(failed, 'plugin', 'plugins')} failed`,
  ].filter((x): x is string => x !== false);
  const older = test.matchesCurrentScript ? '' : ' on an older script';
  const tone = result === 'failed' ? 'err' : failed > 0 ? 'warn' : undefined;
  return { text: `Tested ${when}${older}: ${outcome.join(', ')}`, ...(tone && { tone }) };
}

/** Why a kind's list may be incomplete: one file is named, more are not listed one by one. */
function unreadableText([path, ...more]: string[]): string {
  return path !== undefined && more.length === 0
    ? `Could not read ${path} from the repository.`
    : "Could not read all of this agent's plugin config from the repository.";
}

/** One plugin block per agent kind the preview lists. A kind without a preview shows what its last test did. */
function agentBlocksOf(data: SetupData, parsed: Parsed[], now: Date): AgentPluginBlock[] | undefined {
  const { plugins: preview, latest, kindTests = {}, agents = [], agentPlugins = [] } = data;
  if (!preview || preview.agents.length === 0) return undefined;
  return preview.agents.map((entry): AgentPluginBlock => {
    const { kind, status, configPaths, foundPaths } = entry;
    const fallback = agents.find((a) => a.provider === kind)?.name ?? kind;
    const name = kindNameOf(agentPlugins)({ id: kind, name: fallback, kind });
    // The latest test is streamed, so it is newer than what was fetched for its kind.
    const isLatest = latest?.agent?.kind === kind;
    const fetched = isLatest ? { test: latest } : kindTests[kind];
    const block: AgentPluginBlock = {
      kind,
      label: entry.isDefault ? `${name} (default)` : name,
      paths: foundPaths,
      plugins: entry.plugins.map(({ id, state }) => ({ id, state })),
      ...(entry.more !== undefined && { more: entry.more }),
      ...(fetched && {
        tested:
          'failed' in fetched
            ? { text: 'Could not load the last test.', tone: 'err' as const }
            : testedLine(fetched.test, now, latest !== null && latest.agent === null),
      }),
    };
    if (status === 'no_config') {
      const warn = preview.agents.some((other) => other.kind !== kind && other.plugins.length > 0);
      const [addPath] = configPaths;
      return { ...block, noConfig: { warn, ...(addPath !== undefined && { addPath }) } };
    }
    if (status === 'unreadable') return { ...block, error: unreadableText(configPaths) };
    if (status === 'listed') return block;
    if (!fetched) return { ...block, loading: true };
    const tested = 'failed' in fetched ? null : fetched.test;
    const rows = tested === null ? [] : pluginStates(tested, isLatest ? parsed : []);
    const emptyNote =
      tested === null
        ? "Agent Desk cannot preview this agent's plugins. Test the setup to see what installs and what fails."
        : 'No plugin results from the last test.';
    return {
      ...block,
      plugins: rows,
      ...(tested !== null && { fromTest: true }),
      ...(rows.length === 0 && { emptyNote }),
    };
  });
}

function testView(
  test: SetupTestDto,
  parsed: Parsed[],
  script: SetupScriptDto | null,
  now: Date,
  kindName: KindName,
  otherAgent: boolean,
) {
  const states = pluginStates(test, parsed);
  // A test that ended without a result shows as failed in its log.
  const status: SetupTestView['status'] = resultOf(test, parsed) ?? (isEnded(test) ? 'failed' : 'running');
  const sha = test.checkoutSha ?? parsed.find((x) => x.p.kind === 'checkout')?.p.sha;
  const failure = failureOf(test, parsed, script);
  const phases = phasesOf(test, parsed, states, now);
  const pluginsNote = pluginsNoteOf(status, phases, parsed);
  const view: SetupTestView = {
    status,
    phases,
    plugins: states,
    ...(test.agent !== null && { agent: kindName(test.agent) }),
    ...(otherAgent && { otherAgent }),
    ...(pluginsNote !== undefined && { pluginsNote }),
    lines: logLines(parsed),
    ...(failure && { failure }),
    scriptLabel: test.matchesCurrentScript && script !== null ? `Version ${script.version}` : 'Draft, not saved',
    checkout: sha === undefined ? 'Cloning…' : sha.slice(0, SHA7),
    started: clockTime(test.createdAt),
  };
  return view;
}

/**
 * The plugins panel. With a preview, what the repo settings enable for the next run: the top-level fields, or the
 * default agent's own entry when they are empty. A default agent with neither shows what the last test installed and
 * what failed instead.
 */
function pluginPanel(
  preview: PluginsDto | null,
  latest: SetupTestDto | null,
  parsed: Parsed[],
): Pick<SetupViewProps, 'plugins' | 'pluginsFromTest'> {
  if (preview === null) return { plugins: { plugins: [] } };
  const { settingsPath, settingsError } = preview;
  const lead = preview.agents.find((a) => a.isDefault);
  const more = lead?.more === undefined ? {} : { more: lead.more };
  if (settingsPath === null && lead !== undefined && lead.status !== 'no_preview') {
    const path = lead.foundPaths[0] ?? lead.configPaths[0];
    return {
      plugins: {
        plugins: lead.plugins.map(({ id, state }) => ({ id, state })),
        ...(path !== undefined && { settingsPath: path }),
        ...(lead.status === 'unreadable' && { error: unreadableText(lead.configPaths) }),
        ...more,
      },
    };
  }
  if (settingsPath === null) {
    const plugins = latest === null ? [] : pluginStates(latest, parsed);
    const emptyNote =
      latest === null
        ? "Agent Desk cannot preview this agent's plugins. Test the setup to see what installs and what fails."
        : 'No plugin results from the last test.';
    return { plugins: { plugins, ...(plugins.length === 0 && { emptyNote }) }, pluginsFromTest: true };
  }
  return {
    plugins: {
      plugins: settingsError === null ? preview.plugins.map(({ id, state }) => ({ id, state })) : [],
      settingsPath,
      ...(settingsError !== null && { error: `Could not read ${settingsPath} from the repository.` }),
      ...(settingsError === null && more),
    },
  };
}

/**
 * A runner's Setup script tab data. `latest` is the runner's newest setup test and `events` its log (from
 * the stream); an open test (not ended) is the test workspace, a finished one also gives the last-test banner.
 * `showEnded` opens an ended test as a read-only log. Times are local; `now` is `useNow()`.
 */
export function toRunnerSetupScriptProps(
  data: SetupData,
  now: Date,
  opts: { showEnded?: boolean } = {},
): SetupViewProps {
  const { script, runnerName, runnerSize, versions, plugins, latest, events, agents, agentPlugins = [] } = data;
  const parsed = parseEvents(events);
  const kindName = kindNameOf(agentPlugins);
  const defaultKind = agents?.find((a) => a.isDefault)?.provider;
  /** The preview is the default agent's: another kind's test says nothing about it. */
  const otherAgent = defaultKind !== undefined && !!latest?.agent && latest.agent.kind !== defaultKind;
  const open = latest !== null && (isOpen(latest) || opts.showEnded === true);
  const lastTest = latest === null ? undefined : lastTestOf(latest, parsed, now, kindName);
  const agentBlocks = agentBlocksOf(data, parsed, now);
  return {
    runnerName,
    ...(runnerSize && { runnerSize: runnerSizeText(runnerSize) }),
    script:
      script === null
        ? null
        : {
            version: script.version,
            body: script.body,
            savedBy: script.createdBy,
            savedAgo: relativeTime(script.createdAt, now),
          },
    ...pluginPanel(plugins, otherAgent ? null : latest, parsed),
    ...(agentBlocks && { agentBlocks }),
    ...(agents && agents.length > 0 && { testAgents: testAgentsOf(agents, agentPlugins) }),
    versions: versions.map((v): ScriptVersion => ({
      version: v.version,
      author: v.createdBy,
      ago: relativeTime(v.createdAt, now),
      ...(v.note !== null && { note: v.note }),
    })),
    ...(lastTest && { lastTest }),
    ...(latest !== null && open && { test: testView(latest, parsed, script, now, kindName, otherAgent) }),
  };
}

/**
 * The onboarding step's test panel from the Desk Setup view: running with the phase it is in; passed or failed with
 * the same summary line as the Desk's last-test banner, whether or not the test workspace is still there (it is
 * deleted as soon as the result is recorded); idle with no test, or one that ended without a result.
 */
export function toSetupStepTest(view: Pick<SetupViewProps, 'test' | 'lastTest'>): SetupStepTest {
  const { test, lastTest } = view;
  const failed = test ? test.plugins.filter((p) => p.state === 'failed').length : (lastTest?.pluginsFailed ?? 0);
  const passedTitle = failed > 0 ? `Setup passed, ${plural(failed, 'plugin', 'plugins')} failed` : 'Setup passed';
  if (test === undefined) {
    if (lastTest === undefined || lastTest.result === 'ended') return { state: 'idle' };
    return {
      state: lastTest.result,
      title: lastTest.result === 'passed' ? passedTitle : 'Setup failed',
      detail: lastTest.summary,
    };
  }
  if (test.status === 'running') {
    const phase = test.phases.find((p) => p.state === 'active');
    const detail = phase ? `${phase.label}${phase.detail ? `: ${phase.detail}` : ''}` : 'Starting the workspace';
    return { state: 'running', detail };
  }
  return {
    state: test.status,
    title: test.status === 'passed' ? passedTitle : 'Setup failed',
    detail: lastTest?.summary ?? '',
  };
}

/** A setup warning: what to tell the person, never a reason to stop them. */
export interface SetupWarning {
  kind: 'failed' | 'changed' | 'untested';
  title: string;
  detail: string;
}

type LastTestState = NonNullable<RunnerSetupState['lastTest']>;

/** The result of a test row, as `resultOf` reads it: status, then a recorded finish. Undefined: no result. */
function stateResultOf(test: LastTestState): Result | undefined {
  if (test.status === 'passed' || test.status === 'failed') return test.status;
  if (test.finishedAt !== null) return test.exitCode === null || test.exitCode === 0 ? 'passed' : 'failed';
  return undefined;
}

/**
 * What a runner's raw setup fields warn about: nothing without a saved script (`version` null: none saved, or an empty
 * one), `failed` when the latest test of the script failed, `changed` when the script changed since the last passing
 * test, `untested` when no passing test exists. A failed test of an unsaved draft is not blamed on the saved script; a
 * test that ended without a result says nothing about it.
 */
export function setupStateWarningOf(state: RunnerSetupState): SetupWarning['kind'] | undefined {
  if (state.version === null) return undefined;
  const { lastTest } = state;
  const result = lastTest === null ? undefined : stateResultOf(lastTest);
  if (lastTest !== null && result === 'failed' && lastTest.matchesCurrentScript) return 'failed';
  if (lastTest !== null && result === 'passed' && lastTest.matchesCurrentScript) return undefined;
  if (lastTest !== null && result === 'passed') return 'changed';
  return 'untested';
}

const WARNINGS: Record<SetupWarning['kind'], Omit<SetupWarning, 'kind'>> = {
  failed: {
    title: 'The last workspace setup test failed',
    detail: 'Runs still start, but setup may fail in them. Open Workspace setup to see the log.',
  },
  changed: {
    title: 'The setup script changed since the last passing test',
    detail: 'Runs use the saved script as it is. Test it again to be sure it still works.',
  },
  untested: {
    title: 'The setup script has not passed a test yet',
    detail: 'Runs use the saved script as it is. Test it in Workspace setup to be sure it works.',
  },
};

/**
 * Warns about a saved script and its latest test (see `setupStateWarningOf`). The result is read as the Setup script
 * tab reads it, from the test row alone: the log is not loaded here.
 */
export function setupWarningOf(script: SetupScriptDto | null, latest: SetupTestDto | null): SetupWarning | undefined {
  const kind = setupStateWarningOf({
    version: script === null || script.body === '' ? null : script.version,
    lastTest:
      latest === null
        ? null
        : {
            status: latest.status,
            exitCode: latest.exitCode,
            finishedAt: latest.finishedAt,
            matchesCurrentScript: latest.matchesCurrentScript,
          },
  });
  return kind === undefined ? undefined : { kind, ...WARNINGS[kind] };
}

const RUNNER_WARNINGS = (name: string): Record<SetupWarning['kind'], Omit<FrameWarning, 'href'>> => ({
  failed: {
    title: `The last setup test of runner ${name} failed`,
    detail: 'Runs on it still start, but setup may fail in them. Open the runner to see the log.',
  },
  changed: {
    title: `The setup script of runner ${name} changed since the last passing test`,
    detail: 'Runs on it use the saved script as it is. Test it again to be sure it still works.',
  },
  untested: {
    title: `The setup script of runner ${name} has not passed a test yet`,
    detail: 'Runs on it use the saved script as it is. Test it on its Setup script tab to be sure it works.',
  },
});

/**
 * The banner above the Desk pages: the first runner in a warning state among those in use (the default, or one a spawner picks), the default first,
 * then by name. `hrefOf` gives the link to a runner's Setup script tab. Undefined when none warns.
 */
export function runnerSetupWarningOf(
  runners: RunnerDto[],
  hrefOf: (runnerId: string) => string,
): FrameWarning | undefined {
  const ordered = runners
    .filter((r) => r.isDefault || r.usage.rules > 0)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  for (const r of ordered) {
    const kind = setupStateWarningOf(r.setupState);
    if (kind !== undefined) return { ...RUNNER_WARNINGS(r.name)[kind], href: hrefOf(r.id) };
  }
  return undefined;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK_DAYS = 7;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "just now", "15 min ago", "3 hours ago", "2 days ago", then a short UTC date ("Nov 3"), as the Environment boards. */
function setAgo(iso: string, now: Date): string {
  const at = new Date(iso);
  const diff = now.getTime() - at.getTime();
  if (diff < MINUTE) return 'just now';
  if (diff < HOUR) return `${Math.floor(diff / MINUTE)} min ago`;
  if (diff < DAY) return plural(Math.floor(diff / HOUR), 'hour ago', 'hours ago');
  if (diff < WEEK_DAYS * DAY) return plural(Math.floor(diff / DAY), 'day ago', 'days ago');
  return `${MONTHS[at.getUTCMonth()]} ${at.getUTCDate()}`;
}

/**
 * The Environment tab's rows. A plain row carries its value (empty stays ''); a secret row
 * carries who set it and when, its mode and Gateway, and its `value` is never read, whatever the DTO holds.
 */
export function toEnvRows(entries: EnvEntryDto[], now: Date): EnvEntryRow[] {
  return entries.map((e): EnvEntryRow =>
    e.kind === 'secret'
      ? {
          name: e.name,
          meta: `Set ${setAgo(e.updatedAt, now)} by ${e.updatedBy}`,
          ...(e.mode !== null && { mode: e.mode }),
          ...(e.gateway !== null && { gateway: e.gateway }),
        }
      : { name: e.name, value: e.value ?? '' },
  );
}
