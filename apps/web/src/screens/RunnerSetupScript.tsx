import { useEffect, useMemo, useState } from 'react';
import { Banner, Button, Field, Icon, LabelChip, Select, Skeleton, StatusBadge, StatusIcon, TextInput } from '@/ds';
import {
  AgentPluginBlocks,
  CodeEditor,
  KeyValue,
  PluginList,
  Section,
  SetupPhases,
  SidePanel,
  Terminal,
  TerminalBar,
  TerminalFindBar,
  TerminalPane,
  Pagination,
  VersionHistory,
  type PaginationProps,
  findMatches,
  logText,
  type AgentPluginBlock,
  type PluginListProps,
  type ScriptVersion,
  type SetupPhase,
  type TermLine,
} from '@/components';
import styles from './Screens.module.css';

/** Starter text for a runner with no saved script. */
export const SETUP_SCRIPT_STARTER = [
  '#!/usr/bin/env bash',
  "# Generic runner bootstrap: runs the repo's own setup script if it has one.",
  '# Set RUNNER_SETUP_SCRIPT to use a path other than scripts/runner-setup.sh.',
  'set -euo pipefail',
  '',
  'SETUP_REL="${RUNNER_SETUP_SCRIPT:-scripts/runner-setup.sh}"',
  '',
  '# Find the repo root: current checkout first, then the usual runner locations.',
  'ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"',
  'if [ -z "$ROOT" ] || [ ! -d "$ROOT" ]; then',
  '  ROOT=""',
  '  for d in "$PWD" /workspace /workspace/* "$HOME/work" "$HOME/repo"; do',
  '    if [ -f "$d/$SETUP_REL" ]; then',
  '      ROOT="$d"',
  '      break',
  '    fi',
  '  done',
  'fi',
  '',
  'if [ -n "$ROOT" ] && [ -f "$ROOT/$SETUP_REL" ]; then',
  '  echo "[bootstrap] found $ROOT/$SETUP_REL, running it"',
  '  cd "$ROOT"',
  '  bash "$SETUP_REL"',
  'else',
  '  echo "[bootstrap] $SETUP_REL not found (repo root: ${ROOT:-none}), skipping"',
  'fi',
  '',
].join('\n');

export interface SavedSetupScript {
  version: number;
  body: string;
  savedBy: string;
  savedAgo: string;
}

/** The latest finished test, shown when no test workspace is open. */
export interface LastSetupTest {
  /** `ended`: the workspace is gone and no result was recorded (it could not start, died, or was ended early). */
  result: 'passed' | 'failed' | 'ended';
  /** The test ran exactly the saved script (by hash). */
  matchesSaved: boolean;
  /** "Today 14:22 by kim-hale, 2m 41s. Clone, 2 plugins installed, 1 failed, setup exited 0." */
  summary: string;
  /** Plugins that did not install. A pass still means the setup script passed. */
  pluginsFailed?: number;
}

/** One agent kind a test can run, by the id of the agent that stands for it. */
export interface TestAgentOption {
  id: string;
  label: string;
}

/** A test in flight: the same phases as a run. Its workspace is deleted as soon as the result is recorded. */
export interface SetupTestView {
  status: 'running' | 'passed' | 'failed';
  phases: SetupPhase[];
  plugins: PluginListProps['plugins'];
  /** The agent kind the test ran; absent when the test did not record it. */
  agent?: string;
  /** The test ran another kind than the default agent, whose preview the `plugins` props are. */
  otherAgent?: boolean;
  /** Set until the plugin step ends: what an empty plugin list says then. */
  pluginsNote?: string;
  lines: TermLine[];
  /** Why setup failed, in words (exit code meaning, failing script line, its output). Only for a failed setup. */
  failure?: { title: string; detail: string };
  /** "Draft, 1 line changed from v4" or "Version 4". */
  scriptLabel: string;
  checkout: string;
  started: string;
}

/** What a setup test runs at: the size of the runner it tests (BR-47). */
export const SETUP_TEST_SIZE_NOTE = "Setup tests run at this runner's size.";

/** The Setup script tab of one runner: its editor, last test, test workspace, plugins and version history. */
export interface RunnerSetupScriptProps {
  /** The runner this script belongs to, named in the test facts. */
  runnerName: string;
  /** The runner's own size as text ("4 cores · 8 GB"); absent for a runner with no size of its own. */
  runnerSize?: string;
  loading?: boolean;
  loadError?: string;
  /** `null`: the runner has no setup script yet. */
  script?: SavedSetupScript | null;
  /** The editor's starting text; defaults to the saved body (or the starter). */
  draft?: string;
  /** 1-based lines marked as changed against the saved version. */
  changedLines?: number[];
  plugins: PluginListProps;
  /** One block per agent kind of the project; when given, the panel shows these instead of `plugins`. */
  agentBlocks?: AgentPluginBlock[];
  /** The agent kinds to test with, the default first (preselected). Absent: no picker, the default is tested. */
  testAgents?: TestAgentOption[];
  /** The agent picked before, kept by the caller: a viewed or restored version and a runner switch remount the screen. */
  pickedAgentId?: string;
  onPickAgent?(agentId: string): void;
  /** The plugins panel shows this runner's last test, because the default agent's plugins cannot be previewed. */
  pluginsFromTest?: boolean;
  versions: ScriptVersion[];
  /** The version count in the header; defaults to `versions.length`. */
  versionsTotal?: number;
  /** The paging control under the history; not drawn while it loads, fails or is empty. */
  versionsPagination?: PaginationProps;
  versionsLoading?: boolean;
  /** The version history could not be loaded. */
  versionsError?: string;
  lastTest?: LastSetupTest;
  test?: SetupTestView;
  saving?: boolean;
  /** e.g. the 409 "changed since you opened it". */
  saveError?: string;
  onSave?(body: string, note: string): void;
  onTest?(body: string, agentId?: string): void;
  onEndTest?(): void;
  onViewLog?(): void;
  onViewVersion?(version: number): void;
  onRestore?(version: number): void;
}

const testStatus = {
  running: { status: 'running', label: 'Setting up' },
  passed: { status: 'succeeded', label: 'Setup passed' },
  failed: { status: 'failed', label: 'Setup failed' },
} as const;

const failedPlugins = (n: number) => `${n} ${n === 1 ? 'plugin' : 'plugins'} failed`;

function lastTestTitle({ result, matchesSaved, pluginsFailed = 0 }: LastSetupTest): string {
  if (result !== 'passed') return 'Last test failed';
  if (pluginsFailed > 0) {
    return `Last test passed, ${failedPlugins(pluginsFailed)}${matchesSaved ? '' : ', and the script changed since'}`;
  }
  return matchesSaved ? 'Last test passed, matches the saved script' : 'Last test passed, but the script changed since';
}

function LastTestBanner({ lastTest, onViewLog }: { lastTest?: LastSetupTest; onViewLog?(): void }) {
  if (!lastTest) {
    return (
      <Banner tone="off" icon={<Icon name="info" size={16} />} title="Not tested yet">
        Test runs the editor&apos;s script in a throwaway workspace with this runner&apos;s variables and secrets.{' '}
        {SETUP_TEST_SIZE_NOTE}
      </Banner>
    );
  }
  if (lastTest.result === 'ended') {
    return (
      <Banner
        tone="warn"
        icon={<Icon name="warning" size={16} />}
        title="Last test ended without a result"
        live="polite"
        centered
      >
        {lastTest.summary} The test workspace could not start or was ended before setup finished. If you did not end it,
        check that the cluster is reachable and the worker is running, then test again.
      </Banner>
    );
  }
  const passed = lastTest.result === 'passed';
  const clean = lastTest.matchesSaved && !lastTest.pluginsFailed;
  return (
    <Banner
      tone={passed && clean ? 'ok' : passed ? 'warn' : 'err'}
      icon={<StatusIcon status={passed ? 'succeeded' : 'failed'} size={16} />}
      title={lastTestTitle(lastTest)}
      centered
      actions={
        <Button variant="ghost" size="sm" onClick={onViewLog}>
          View log
        </Button>
      }
    >
      {lastTest.summary}
    </Banner>
  );
}

/** The test's log: the bar's Find opens a find row that marks matches in the log, Copy all puts the whole log on the clipboard. */
function SetupLog({ lines, onEndTest }: { lines: TermLine[]; onEndTest?(): void }) {
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [current, setCurrent] = useState(0);
  const [copyStatus, setCopyStatus] = useState<'copied' | 'failed'>();
  const total = useMemo(() => findMatches(lines, query).length, [lines, query]);

  useEffect(() => {
    if (!copyStatus) return;
    const t = setTimeout(() => setCopyStatus(undefined), 2000);
    return () => clearTimeout(t);
  }, [copyStatus]);

  const copyAll = async () => {
    try {
      await navigator.clipboard.writeText(logText(lines));
      setCopyStatus('copied');
    } catch {
      // No clipboard (an insecure page) or permission denied.
      setCopyStatus('failed');
    }
  };
  const step = (by: number) => total > 0 && setCurrent((c) => (((c + by) % total) + total) % total);

  return (
    <TerminalPane
      bar={
        <TerminalBar
          views={[{ id: 'log', label: 'Log', icon: 'transcript' }]}
          activeView="log"
          connection={
            <span className={styles.setupTestMeta}>
              <Button variant="danger" size="sm" onClick={onEndTest}>
                End test
              </Button>
            </span>
          }
          copyStatus={copyStatus}
          onFind={() => setFindOpen(true)}
          onCopyAll={() => void copyAll()}
        />
      }
    >
      {findOpen && (
        <TerminalFindBar
          query={query}
          total={total}
          current={current}
          onQueryChange={(q) => {
            setQuery(q);
            setCurrent(0);
          }}
          onNext={() => step(1)}
          onPrev={() => step(-1)}
          onClose={() => setFindOpen(false)}
        />
      )}
      <Terminal
        lines={lines}
        scrollable
        find={findOpen ? { query, current } : undefined}
        aria-label="Test workspace terminal"
      />
    </TerminalPane>
  );
}

export function RunnerSetupScript({
  runnerName,
  runnerSize,
  loading,
  loadError,
  script,
  draft,
  changedLines = [],
  plugins,
  agentBlocks,
  pluginsFromTest = false,
  testAgents = [],
  pickedAgentId,
  onPickAgent,
  versions,
  versionsTotal = versions.length,
  versionsPagination,
  versionsLoading,
  versionsError,
  lastTest,
  test,
  saving = false,
  saveError,
  onSave,
  onTest,
  onEndTest,
  onViewLog,
  onViewVersion,
  onRestore,
}: RunnerSetupScriptProps) {
  const saved = script?.body ?? '';
  const [value, setValue] = useState(draft ?? (script ? script.body : SETUP_SCRIPT_STARTER));
  const [note, setNote] = useState('');
  const [picked, setPicked] = useState(pickedAgentId);
  const agentId = (testAgents.find((a) => a.id === picked) ?? testAgents[0])?.id;
  const runTest = () => (agentId === undefined ? onTest?.(value) : onTest?.(value, agentId));
  const dirty = value !== saved;
  const nextVersion = (script?.version ?? 0) + 1;
  if (loading || loadError) {
    return (
      <div className={styles.setupDeskMain} aria-busy={loading || undefined}>
        <div className={styles.setupDeskBody}>
          {loadError ? (
            <Banner tone="err" icon={<Icon name="warning" size={16} />} title="Could not load the setup script">
              {loadError}
            </Banner>
          ) : (
            <Skeleton variant="block" height={240} />
          )}
        </div>
      </div>
    );
  }

  const editor = (
    <CodeEditor
      aria-label="Setup script"
      language="shell"
      value={value}
      onChange={setValue}
      changedLines={changedLines}
    />
  );
  const save = (
    <Button
      variant="primary"
      icon="commit"
      disabled={!dirty || saving}
      aria-busy={saving || undefined}
      onClick={() => onSave?.(value, note)}
    >
      Save version {nextVersion}
    </Button>
  );

  const metaText = script
    ? test && dirty
      ? `Editing from version ${script.version}. The test runs this draft; runs keep using version ${script.version} until you save.`
      : `Version ${script.version}, saved by ${script.savedBy} ${script.savedAgo}. Runs on this runner use the saved version; Agent Desk stores it, not your repo.`
    : 'No setup script: runs on this runner start the agent right after cloning.';
  const picker = agentId !== undefined && (
    <label className={styles.setupTestPick}>
      Test with
      <Select
        value={agentId}
        onChange={(e) => {
          setPicked(e.target.value);
          onPickAgent?.(e.target.value);
        }}
      >
        {testAgents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.label}
          </option>
        ))}
      </Select>
    </label>
  );
  // The picker comes last, so a wrapping head moves it down first. The test button shares the version line where the column
  // has room for it beside at least 200px of text (it does in a 1280 window), and moves below the text otherwise. Save
  // version and the picker may wrap.
  const headActions = test ? (
    <>
      <Button icon="play" onClick={runTest}>
        Test again
      </Button>
      {save}
      {picker}
    </>
  ) : (
    <>
      <Button variant="primary" icon="play" onClick={runTest}>
        Test setup
      </Button>
      {picker}
    </>
  );
  const testPluginsFailed = test?.plugins.filter((p) => p.state === 'failed').length ?? 0;

  return (
    <div className={`${styles.deskRow} ${styles.setupDeskRow}`}>
      <div className={styles.setupDeskMain}>
        <div className={styles.setupDeskHead}>
          {/* It scrolls when the head is short of height, so it takes keyboard focus. */}
          <p
            className={`muted ${styles.grow} ${styles.helpLine13}`}
            tabIndex={0}
            role="group"
            aria-label="Script version"
          >
            {dirty && script !== null && <LabelChip name="Unsaved changes" tone="idle" />} {metaText}
            {(lastTest || test) && <> {SETUP_TEST_SIZE_NOTE}</>}
          </p>
          {headActions}
        </div>
        {saveError && (
          <div className={styles.setupDeskBanner}>
            <Banner tone="err" icon={<Icon name="warning" size={16} />} title={saveError} live="assertive" />
          </div>
        )}

        {test ? (
          <>
            <div className={`${styles.setupTestEditor} ${styles.setupTestEditorFit}`}>{editor}</div>
            <div className={styles.setupPhaseBar} tabIndex={0} role="group" aria-label="Test phases">
              <StatusBadge status={testStatus[test.status].status} variant="pill">
                {testStatus[test.status].label}
                {test.status === 'passed' && testPluginsFailed > 0 && `, ${failedPlugins(testPluginsFailed)}`}
              </StatusBadge>
              <SetupPhases phases={test.phases} />
            </div>
            {test.failure && (
              <div className={styles.setupFailure}>
                <Banner tone="err" icon={<Icon name="warning" size={16} />} title={test.failure.title} live="polite">
                  {test.failure.detail}
                </Banner>
              </div>
            )}
            <div className={styles.setupLogBox}>
              <SetupLog lines={test.lines} onEndTest={onEndTest} />
            </div>
          </>
        ) : (
          <>
            <div className={styles.setupDeskBanner}>
              <LastTestBanner lastTest={lastTest} onViewLog={onViewLog} />
            </div>
            <p className={styles.setupDeskLabel}>
              Setup script <span className="faint">runs with bash in the repo root, 10 min limit</span>
            </p>
            <div className={styles.setupEditorBox}>{editor}</div>
            <div className={styles.setupSaveBar}>
              <div className={styles.setupSaveRow}>
                <Field
                  className={styles.grow}
                  label={
                    <>
                      Change note <span className="faint">optional</span>
                    </>
                  }
                >
                  {({ id }) => (
                    <TextInput
                      id={id}
                      value={note}
                      placeholder="What changed and why"
                      onChange={(e) => setNote(e.target.value)}
                    />
                  )}
                </Field>
                <Button
                  variant="ghost"
                  disabled={!dirty || saving}
                  onClick={() => setValue(script ? script.body : SETUP_SCRIPT_STARTER)}
                >
                  Discard
                </Button>
                {save}
              </div>
              <p className={styles.setupSaveNote}>
                Don&apos;t put passwords or tokens here. Add them as secrets on the Environment tab. Runs that start
                after you save use the new version; running runs keep theirs.
              </p>
              <p className={styles.setupSaveNote}>
                A setup test gets only the secrets this script names, so a script it calls that needs another one can
                fail the test.
              </p>
            </div>
          </>
        )}
      </div>

      <SidePanel aria-label={test ? 'Test result' : 'Plugins and history'}>
        {test ? (
          <>
            <Section title="This test">
              <KeyValue
                items={[
                  { term: 'Runner', value: runnerName },
                  { term: 'Agent', value: test.agent ?? 'Agent not recorded' },
                  { term: 'Size', value: runnerSize ?? 'Platform default' },
                  { term: 'Script', value: test.scriptLabel },
                  { term: 'Checkout', value: <span className="mono">{test.checkout}</span> },
                  { term: 'Started', value: test.started },
                  {
                    term: 'Credentials',
                    value: "Repo token and this runner's variables and secrets. The agent is not started.",
                  },
                ]}
              />
            </Section>
            <Section title="Plugins" aside={<span className="faint">this test</span>}>
              <PluginList
                plugins={test.plugins}
                // With nothing to list yet, the preview's own loading or error state stands in for the empty one.
                {...(test.plugins.length === 0 && !test.otherAgent && plugins.loading === true && { loading: true })}
                {...(test.plugins.length === 0 &&
                  !test.otherAgent &&
                  plugins.error !== undefined && { error: plugins.error })}
                {...(!test.otherAgent && plugins.settingsPath !== undefined && { settingsPath: plugins.settingsPath })}
                {...(pluginsFromTest && { emptyNote: 'No plugin results yet.' })}
                {...(test.pluginsNote !== undefined && { emptyNote: test.pluginsNote })}
              />
            </Section>
          </>
        ) : (
          <>
            <Section
              title="Plugins"
              aside={
                <span className="faint">
                  {agentBlocks
                    ? 'Same for every runner, from the default branch'
                    : pluginsFromTest
                      ? 'From the last test'
                      : 'Same for every runner'}
                </span>
              }
            >
              {agentBlocks ? <AgentPluginBlocks blocks={agentBlocks} /> : <PluginList {...plugins} />}
            </Section>
            <Section
              title="Version history"
              aside={
                <span className="faint">
                  {versionsTotal} {versionsTotal === 1 ? 'version' : 'versions'}
                </span>
              }
            >
              <VersionHistory
                versions={versions}
                currentVersion={script?.version}
                loading={versionsLoading}
                error={versionsError}
                onView={onViewVersion}
                onRestore={onRestore}
              />
              {versionsPagination && !versionsLoading && !versionsError && versions.length > 0 && (
                <Pagination {...versionsPagination} />
              )}
            </Section>
          </>
        )}
      </SidePanel>
    </div>
  );
}
