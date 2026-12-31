import { useState, type ReactElement } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  PROJECT_MAXIMUM,
  deskFrame,
  runnerById,
  runnerIds,
  runnerListItems,
  runnerRunDetails,
  runnerUsageText,
  setupPhases,
  setupPlugins,
  setupScript,
  setupTestTerminal,
  setupVersions,
  terminalByRun,
} from '@/mocks';
import { RunnerSetupScript, SETUP_SCRIPT_STARTER, type RunnerSetupScriptProps } from './RunnerSetupScript';
import { DeskRunners, type DeskRunnersProps, type RunnerPaneTab } from './DeskRunners';
import type { DeskSetupEnvironmentProps } from './DeskSetupEnvironment';
import type { PaginationProps } from '@/components';
import { SetupWorkspace } from './SetupWorkspace';
import { RunDetail } from './RunDetail';
import { ProjectShellFrame } from './projectShellFrame';
import { expectShellOwnedPage, headerActions } from '@/test/shellAssert';

const props: RunnerSetupScriptProps = {
  runnerName: 'Default',
  script: { version: 4, body: setupScript, savedBy: 'kim-hale', savedAgo: '2 days ago' },
  plugins: { plugins: setupPlugins.planned },
  versions: setupVersions,
};

describe('RunnerSetupScript', () => {
  it('saves a new version only after an edit, with the note', async () => {
    const onSave = vi.fn();
    render(<RunnerSetupScript {...props} onSave={onSave} />);
    const save = screen.getByRole('button', { name: 'Save version 5' });
    expect(save).toBeDisabled();
    await userEvent.type(screen.getByRole('textbox', { name: 'Setup script' }), '\ndotnet build');
    await userEvent.type(screen.getByLabelText(/Change note/), 'Build once');
    expect(save).toBeEnabled();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await userEvent.click(save);
    expect(onSave).toHaveBeenCalledWith(`${setupScript}\ndotnet build`, 'Build once');
  });

  it('tests the editor draft, not the saved script', async () => {
    const onTest = vi.fn();
    render(<RunnerSetupScript {...props} draft="echo draft" onTest={onTest} />);
    await userEvent.click(screen.getByRole('button', { name: 'Test setup' }));
    expect(onTest).toHaveBeenCalledWith('echo draft');
  });

  it('#784: puts the agent picker after Test setup, so the button keeps the version line when the picker wraps', () => {
    render(<RunnerSetupScript {...props} testAgents={[{ id: 'claude', label: 'Claude Code (default)' }]} />);
    const test = screen.getByRole('button', { name: 'Test setup' });
    const picker = screen.getByRole('combobox', { name: 'Test with' });
    expect(test.compareDocumentPosition(picker)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('#784: the version text is a focusable, named scroll box', () => {
    render(<RunnerSetupScript {...props} />);
    expect(screen.getByRole('group', { name: 'Script version' })).toHaveAttribute('tabindex', '0');
  });

  it('shows why the version history is missing instead of the empty copy', () => {
    render(<RunnerSetupScript {...props} versions={[]} versionsError="Could not load the version history." />);
    expect(screen.getByText('Could not load the version history.')).toBeInTheDocument();
    expect(screen.queryByText(/No versions yet/)).not.toBeInTheDocument();
  });

  it('warns when the last test ended without a result', () => {
    render(
      <RunnerSetupScript
        {...props}
        lastTest={{ result: 'ended', matchesSaved: false, summary: 'Today 14:22 by kim.' }}
      />,
    );
    expect(screen.getByText('Last test ended without a result')).toBeInTheDocument();
    expect(screen.getByText(/could not start/i)).toBeInTheDocument();
  });

  it('warns when the last pass was on an older script', () => {
    render(
      <RunnerSetupScript {...props} lastTest={{ result: 'passed', matchesSaved: false, summary: 'On version 3.' }} />,
    );
    expect(screen.getByText('Last test passed, but the script changed since')).toBeInTheDocument();
  });

  it('without a script, starts from the starter and saves version 1', () => {
    render(<RunnerSetupScript {...props} script={null} versions={[]} />);
    expect(
      screen.getByText(/No setup script: runs on this runner start the agent right after cloning/),
    ).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Setup script' })).toHaveValue(SETUP_SCRIPT_STARTER);
    expect(screen.getByRole('button', { name: 'Save version 1' })).toBeEnabled();
  });
  it('says a setup test gets only the secrets the script names', () => {
    render(<RunnerSetupScript {...props} script={null} versions={[]} />);
    expect(screen.getByText(/A setup test gets only the secrets this script names/)).toBeInTheDocument();
  });

  it('offers a starter that runs the repository setup script and names no project', () => {
    const lines = SETUP_SCRIPT_STARTER.split('\n');
    expect(lines[0]).toBe('#!/usr/bin/env bash');
    expect(lines).toContain('SETUP_REL="${RUNNER_SETUP_SCRIPT:-scripts/runner-setup.sh}"');
    expect(lines).toContain('  bash "$SETUP_REL"');
    expect(SETUP_SCRIPT_STARTER).not.toContain('.config');
    expect(SETUP_SCRIPT_STARTER.endsWith('\nfi\n')).toBe(true);
  });

  it('splits the column between the editor and the log while a test shows', () => {
    const test = {
      status: 'failed' as const,
      phases: setupPhases.failed,
      plugins: setupPlugins.result,
      lines: setupTestTerminal,
      scriptLabel: 'Draft',
      checkout: 'main a91c3e2',
      started: '14:31',
    };
    const editorBox = () => screen.getByRole('textbox', { name: 'Setup script' }).closest('[class*="setupTestEditor"]');
    render(<RunnerSetupScript {...props} test={test} />);
    expect(editorBox()?.className).toMatch(/Fit/);
  });

  it('a test in flight shows phases, the log and End test', async () => {
    const onEndTest = vi.fn();
    render(
      <RunnerSetupScript
        {...props}
        onEndTest={onEndTest}
        test={{
          status: 'failed',
          phases: setupPhases.failed,
          plugins: setupPlugins.result,
          lines: setupTestTerminal,
          scriptLabel: 'Draft',
          checkout: 'main a91c3e2',
          started: '14:31',
        }}
      />,
    );
    expect(screen.getByText('Setup failed')).toBeInTheDocument();
    expect(screen.getByRole('log', { name: 'Test workspace terminal' })).toHaveTextContent(
      'agentdesk: setup failed exit=1',
    );
    expect(
      screen.getByText("Repo token and this runner's variables and secrets. The agent is not started."),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'End test' }));
    expect(onEndTest).toHaveBeenCalled();
  });

  describe('log actions', () => {
    const testView = {
      status: 'failed' as const,
      phases: setupPhases.failed,
      plugins: setupPlugins.result,
      lines: setupTestTerminal,
      scriptLabel: 'Draft',
      checkout: 'main a91c3e2',
      started: '14:31',
    };
    const logText = setupTestTerminal.map((line) => line.map((s) => s.text).join('')).join('\n');

    it('Copy all puts the whole log on the clipboard and says so', async () => {
      const ue = userEvent.setup();
      render(<RunnerSetupScript {...props} test={testView} />);
      await ue.click(screen.getByRole('button', { name: 'Copy all' }));
      expect(await navigator.clipboard.readText()).toBe(logText);
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument();
    });

    it('Copy all says when the clipboard is not available', async () => {
      const ue = userEvent.setup();
      render(<RunnerSetupScript {...props} test={testView} />);
      vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
      await ue.click(screen.getByRole('button', { name: 'Copy all' }));
      expect(await screen.findByRole('button', { name: 'Copy failed' })).toBeInTheDocument();
    });

    it('Find opens a search box that marks every match in the log and steps through them', async () => {
      const ue = userEvent.setup();
      render(<RunnerSetupScript {...props} test={testView} />);
      expect(screen.queryByRole('searchbox', { name: 'Find in log' })).not.toBeInTheDocument();
      await ue.click(screen.getByRole('button', { name: 'Find in scrollback' }));
      const box = screen.getByRole('searchbox', { name: 'Find in log' });
      expect(box).toHaveFocus();
      await ue.type(box, 'setup');
      const log = screen.getByRole('log', { name: 'Test workspace terminal' });
      const count = log.querySelectorAll('mark').length;
      expect(count).toBeGreaterThan(1);
      expect(screen.getByText(`1 of ${count}`)).toBeInTheDocument();
      expect(log.querySelectorAll('mark')[0]).toHaveAttribute('aria-current', 'true');
      await ue.click(screen.getByRole('button', { name: 'Next match' }));
      expect(screen.getByText(`2 of ${count}`)).toBeInTheDocument();
      expect(log.querySelectorAll('mark')[1]).toHaveAttribute('aria-current', 'true');
      await ue.click(screen.getByRole('button', { name: 'Previous match' }));
      expect(screen.getByText(`1 of ${count}`)).toBeInTheDocument();
    });

    it('Find ignores case, says when nothing matches, and closes with the log left unmarked', async () => {
      const ue = userEvent.setup();
      render(<RunnerSetupScript {...props} test={testView} />);
      await ue.click(screen.getByRole('button', { name: 'Find in scrollback' }));
      const box = screen.getByRole('searchbox', { name: 'Find in log' });
      await ue.type(box, 'AGENT-DESK RUNNER');
      const log = screen.getByRole('log', { name: 'Test workspace terminal' });
      expect(log.querySelectorAll('mark')).toHaveLength(1);
      await ue.clear(box);
      await ue.type(box, 'no such text');
      expect(screen.getByText('No matches')).toBeInTheDocument();
      expect(log.querySelectorAll('mark')).toHaveLength(0);
      await ue.click(screen.getByRole('button', { name: 'Close find' }));
      expect(screen.queryByRole('searchbox', { name: 'Find in log' })).not.toBeInTheDocument();
    });
  });

  it('a failed setup shows what failed above the log, and no shell tab or countdown', () => {
    render(
      <RunnerSetupScript
        {...props}
        test={{
          status: 'failed',
          phases: setupPhases.failed,
          plugins: setupPlugins.result,
          lines: setupTestTerminal,
          scriptLabel: 'Draft',
          checkout: 'main a91c3e2',
          started: '14:31',
          failure: {
            title: 'Setup script failed: exit 127 (command not found)',
            detail: 'Line 11 of the script: sudo x.',
          },
        }}
      />,
    );
    expect(screen.getByText('Setup script failed: exit 127 (command not found)')).toBeInTheDocument();
    expect(screen.getByText('Line 11 of the script: sudo x.')).toBeInTheDocument();
    expect(screen.queryByRole('tab', { name: 'Terminal' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Ends in/)).not.toBeInTheDocument();
    expect(screen.queryByText('Shell')).not.toBeInTheDocument();
  });

  it('a test with no plugin result yet does not say the repo enables none while the preview loads or failed', () => {
    const test = {
      status: 'running' as const,
      phases: setupPhases.failed,
      plugins: [],
      lines: setupTestTerminal,
      scriptLabel: 'Draft',
      checkout: 'main a91c3e2',
      started: '14:31',
    };
    const { rerender } = render(<RunnerSetupScript {...props} test={test} plugins={{ plugins: [], loading: true }} />);
    expect(screen.getByText('Loading plugins')).toBeInTheDocument();
    expect(screen.queryByText(/enables no plugins/)).not.toBeInTheDocument();
    rerender(<RunnerSetupScript {...props} test={test} plugins={{ plugins: [], error: 'Could not load.' }} />);
    expect(screen.getByText('Could not load.')).toBeInTheDocument();
    expect(screen.queryByText(/enables no plugins/)).not.toBeInTheDocument();
  });

  it('a test whose plugin step has not ended shows its note instead of saying the repo enables none', () => {
    const test = {
      status: 'running' as const,
      phases: setupPhases.running,
      plugins: [],
      pluginsNote: 'Plugins install after setup.',
      lines: setupTestTerminal,
      scriptLabel: 'Draft',
      checkout: 'main a91c3e2',
      started: '14:31',
    };
    const preview = { plugins: [], settingsPath: '.claude/settings.json' };
    render(<RunnerSetupScript {...props} test={test} plugins={preview} />);
    expect(screen.getByText('Plugins install after setup.')).toBeInTheDocument();
    expect(screen.queryByText(/enables no plugins/)).not.toBeInTheDocument();
  });

  it('has loading and error states', () => {
    const { container, rerender } = render(<RunnerSetupScript {...props} loading />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    rerender(<RunnerSetupScript {...props} loadError="Server down" />);
    expect(screen.getByText('Could not load the setup script')).toBeInTheDocument();
  });
});

describe('SetupWorkspace', () => {
  it('is step 3 of 5 and saves the editor text on continue', async () => {
    const onContinue = vi.fn();
    render(
      <SetupWorkspace
        projectName="invoicer-api"
        repo="harbor-labs/invoicer-api"
        plugins={{ plugins: [] }}
        script="echo hi"
        onContinue={onContinue}
      />,
    );
    expect(screen.getByText('Step 3 of 5, optional')).toBeInTheDocument();
    expect(screen.getByText('Prepare workspace')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Save and continue' }));
    expect(onContinue).toHaveBeenCalledWith('echo hi');
  });
});

// A run from before the upgrade has no runner recorded, so it keeps the Setup fact (BR-37).
describe('RunDetail setup failed', () => {
  it('labels the run Setup failed and links the setup version', () => {
    render(
      <RunDetail
        data={runnerRunDetails.setupFailedPreUpgrade}
        lines={terminalByRun[58]}
        links={{ setup: '/desk/setup' }}
      />,
    );
    expect(screen.getAllByText('Setup failed').length).toBeGreaterThan(0);
    expect(screen.getByRole('link', { name: 'Version 5' })).toHaveAttribute('href', '/desk/setup');
    expect(screen.getByText(/Setup failed after 52s/)).toBeInTheDocument();
  });

  it('shows the setup version as plain text without a setup link (the caller may not open the Desk)', () => {
    render(<RunDetail data={runnerRunDetails.setupFailedPreUpgrade} lines={terminalByRun[58]} />);
    expect(screen.queryByRole('link', { name: 'Version 5' })).not.toBeInTheDocument();
    expect(screen.getByText('Version 5')).toBeInTheDocument();
  });
});

describe('RunnerSetupScript version history paging', () => {
  const versionsPagination: PaginationProps = {
    page: 2,
    pageSize: 20,
    total: 23,
    onPageChange: () => undefined,
    onPageSizeChange: () => undefined,
  };

  it('the header counts versionsTotal, not the rows shown', () => {
    render(
      <RunnerSetupScript
        {...props}
        versions={setupVersions.slice(0, 3)}
        versionsTotal={23}
        versionsPagination={versionsPagination}
      />,
    );
    expect(screen.getByText('23 versions')).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Pagination' })).toBeInTheDocument();
  });

  it('no control while versions load, fail or are empty', () => {
    const { rerender } = render(
      <RunnerSetupScript {...props} versionsLoading versionsPagination={versionsPagination} />,
    );
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
    rerender(
      <RunnerSetupScript
        {...props}
        versions={[]}
        versionsError="Could not load the version history. Reload to try again."
        versionsPagination={versionsPagination}
      />,
    );
    expect(screen.getByText('Could not load the version history. Reload to try again.')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
    rerender(
      <RunnerSetupScript
        {...props}
        versions={[]}
        versionsTotal={0}
        versionsPagination={{ ...versionsPagination, total: 0 }}
      />,
    );
    expect(screen.getByText('0 versions')).toBeInTheDocument();
    expect(screen.getByText('No versions yet. The first save creates version 1.')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
  });
});

describe('RunnerSetupScript on one runner', () => {
  it('a panel fed by the last test says so, not that it is the same for every runner', () => {
    render(<RunnerSetupScript {...props} pluginsFromTest />);
    expect(screen.getByText('From the last test')).toBeInTheDocument();
    expect(screen.queryByText('Same for every runner')).toBeNull();
  });

  it('a running test with no plugin results yet assumes no settings file', () => {
    render(
      <RunnerSetupScript
        {...props}
        plugins={{ plugins: [], emptyNote: 'x' }}
        pluginsFromTest
        test={{
          status: 'running',
          phases: setupPhases.running,
          plugins: [],
          lines: [],
          scriptLabel: 'Draft, not saved',
          checkout: 'a91c3e2',
          started: '14:22',
        }}
      />,
    );
    expect(screen.getByText('No plugin results yet.')).toBeInTheDocument();
    expect(screen.queryByText(/settings\.json/)).toBeNull();
  });

  it('BR-27: the Plugins panel says it is the same for every runner', () => {
    render(<RunnerSetupScript {...props} />);
    expect(screen.getByText('Same for every runner')).toBeInTheDocument();
  });

  it("BR-47: a saved script with a last test says setup tests run at this runner's size", () => {
    render(
      <RunnerSetupScript
        {...props}
        lastTest={{ result: 'passed', matchesSaved: true, summary: 'Today 14:22 by kim-hale.' }}
      />,
    );
    expect(screen.getByText(/Setup tests run at this runner's size\./)).toBeInTheDocument();
  });

  it('BR-47: the not-tested banner says it too, and a test names the runner and the size it runs at', () => {
    const { rerender } = render(<RunnerSetupScript {...props} />);
    expect(screen.getByText('Not tested yet')).toBeInTheDocument();
    expect(screen.getByText(/Setup tests run at this runner's size\./)).toBeInTheDocument();
    rerender(
      <RunnerSetupScript
        {...props}
        runnerName="Large build"
        runnerSize="4 cores · 8 GB"
        test={{
          status: 'running',
          phases: setupPhases.failed,
          plugins: setupPlugins.result,
          lines: setupTestTerminal,
          scriptLabel: 'Draft',
          checkout: 'main a91c3e2',
          started: '14:31',
        }}
      />,
    );
    const facts = screen.getByRole('complementary', { name: 'Test result' });
    expect(within(facts).getByText('Large build')).toBeInTheDocument();
    expect(within(facts).getByText('4 cores · 8 GB')).toBeInTheDocument();
    expect(within(facts).queryByText('Platform default')).not.toBeInTheDocument();
  });

  it('BR-47: a runner with no size of its own shows the platform default in the test facts', () => {
    render(
      <RunnerSetupScript
        {...props}
        test={{
          status: 'running',
          phases: setupPhases.failed,
          plugins: setupPlugins.result,
          lines: setupTestTerminal,
          scriptLabel: 'Draft',
          checkout: 'main a91c3e2',
          started: '14:31',
        }}
      />,
    );
    const facts = screen.getByRole('complementary', { name: 'Test result' });
    expect(within(facts).getByText('Platform default')).toBeInTheDocument();
  });

  it("BR-25: the last-test banner shows the runner's own last test", () => {
    render(
      <RunnerSetupScript
        {...props}
        lastTest={{ result: 'failed', matchesSaved: true, summary: 'Today 09:10 by kim.' }}
      />,
    );
    expect(screen.getByText('Last test failed')).toBeInTheDocument();
    expect(screen.getByText('Today 09:10 by kim.')).toBeInTheDocument();
  });
});

const READ_ONLY = 'You can see these but not change them.';
const environment = (vars: boolean, secrets: boolean, testRunning?: boolean): DeskSetupEnvironmentProps => ({
  variables: { entries: [{ name: 'DB_HOST', value: 'db.internal' }], total: 1, canWrite: vars },
  secrets: {
    entries: [{ name: 'NPM_TOKEN', meta: 'Set 2 days ago by kim-hale', mode: 'exposed' }],
    total: 1,
    canWrite: secrets,
  },
  testRunning,
});
const runningTest = {
  status: 'running' as const,
  phases: setupPhases.failed,
  plugins: setupPlugins.result,
  lines: setupTestTerminal,
  scriptLabel: 'Draft',
  checkout: 'main a91c3e2',
  started: '14:31',
};

// The Runners page around the open runner: the tab strip and the Environment tab live in DeskRunners.
const runnersProps = (over: Partial<DeskRunnersProps> = {}): DeskRunnersProps => {
  const runner = runnerById(runnerIds.default);
  return {
    frame: deskFrame,
    runners: runnerListItems,
    activeId: runner.id,
    tab: 'script',
    permissions: { update: true, duplicate: true, resize: true },
    general: {
      id: runner.id,
      name: runner.name,
      description: runner.description ?? '',
      isDefault: runner.isDefault,
      size: runner.effectiveSize,
      maximum: PROJECT_MAXIMUM,
      usage: runnerUsageText(runner.usage.rules),
    },
    script: { ...props },
    ...over,
  };
};
/** DeskRunners with its tab held in state, as the route holds it in the URL. */
function Tabbed(over: Partial<DeskRunnersProps> & { start?: RunnerPaneTab }) {
  const { start = 'script', ...rest } = over;
  const [tab, setTab] = useState<RunnerPaneTab>(start);
  return <DeskRunners {...runnersProps(rest)} tab={tab} onTabChange={setTab} />;
}

describe('RunnerSetupScript tabs and Environment', () => {
  it('has a tab strip with Setup script selected when the script tab is open', () => {
    render(<DeskRunners {...runnersProps({ environment: environment(true, true) })} />);
    expect(screen.getByRole('tab', { name: 'Setup script' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Environment' })).toHaveAttribute('aria-selected', 'false');
    expect(screen.getByRole('textbox', { name: 'Setup script' })).toBeInTheDocument();
  });

  it('names the variables and secrets pagination landmarks apart when neither caller passes a label', async () => {
    const paged: PaginationProps = {
      page: 1,
      pageSize: 20,
      total: 45,
      onPageChange: () => undefined,
      onPageSizeChange: () => undefined,
    };
    const env = environment(true, true);
    render(
      <DeskRunners
        {...runnersProps({
          tab: 'environment',
          environment: {
            ...env,
            variables: { ...env.variables, total: 45, pagination: paged },
            secrets: { ...env.secrets, total: 45, pagination: paged },
          },
        })}
      />,
    );
    expect(screen.getByRole('navigation', { name: 'Variables pagination' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Secrets pagination' })).toBeInTheDocument();
  });

  it('rewords the save note to point at secrets', () => {
    render(<RunnerSetupScript {...props} />);
    expect(
      screen.getByText(
        "Don't put passwords or tokens here. Add them as secrets on the Environment tab. Runs that start after you save use the new version; running runs keep theirs.",
      ),
    ).toBeInTheDocument();
  });

  it('keeps This test and Plugins in the test sidebar, with no Limits section', () => {
    render(<RunnerSetupScript {...props} test={runningTest} />);
    const panel = within(screen.getByRole('complementary', { name: 'Test result' }));
    expect(panel.getByText('This test', { exact: true })).toBeInTheDocument();
    expect(panel.getByText('Plugins', { exact: true })).toBeInTheDocument();
    expect(panel.queryByText('Limits', { exact: true })).not.toBeInTheDocument();
    expect(panel.queryByText('Private package feeds need a secret')).not.toBeInTheDocument();
    expect(panel.queryByText(/Setup has no private network yet/)).not.toBeInTheDocument();
  });

  it('shows both groups with intro, help texts and the visibility note', () => {
    render(<DeskRunners {...runnersProps({ tab: 'environment', environment: environment(true, true) })} />);
    expect(
      screen.getByText(/^Every run and setup test on this runner gets these as environment variables\./),
    ).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Environment variables' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Secrets' })).toBeInTheDocument();
    expect(
      screen.getByText('Plain values are shown in full and are not hidden in logs. Put anything sensitive in Secrets.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Write-only. After you save, a value is hidden for good: you can replace or remove it, not read it back.',
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "What setup scripts and the agent can read depends on each secret's mode. Run output shows values as ***, but keep each secret to what this project needs.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add variable' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeInTheDocument();
    expect(screen.queryByText(READ_ONLY)).not.toBeInTheDocument();
    expect(screen.queryByText(/A test is running/)).not.toBeInTheDocument();
  });

  it('with no write permission shows one note under the intro and no controls', () => {
    render(<DeskRunners {...runnersProps({ tab: 'environment', environment: environment(false, false) })} />);
    expect(screen.getAllByText(READ_ONLY)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Add variable' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add secret' })).not.toBeInTheDocument();
  });

  it('with only the secrets read-only keeps variable controls and notes the Secrets group', () => {
    render(<DeskRunners {...runnersProps({ tab: 'environment', environment: environment(true, false) })} />);
    expect(screen.getAllByText(READ_ONLY)).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Add variable' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add secret' })).not.toBeInTheDocument();
  });

  it('with only the variables read-only keeps secret controls and no note', () => {
    render(<DeskRunners {...runnersProps({ tab: 'environment', environment: environment(false, true) })} />);
    expect(screen.queryByText(READ_ONLY)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add variable' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add secret' })).toBeInTheDocument();
  });

  it('says a test is running only while one runs', () => {
    const line = 'A test is running. It keeps the values it started with.';
    const { rerender } = render(
      <DeskRunners {...runnersProps({ tab: 'environment', environment: environment(true, true, true) })} />,
    );
    expect(screen.getByText(line)).toBeInTheDocument();
    rerender(<DeskRunners {...runnersProps({ tab: 'environment', environment: environment(true, true, false) })} />);
    expect(screen.queryByText(line)).not.toBeInTheDocument();
  });

  it('shows one tab at a time and the script editor starts from the draft the caller holds', async () => {
    const ue = userEvent.setup();
    render(<Tabbed environment={environment(true, true)} script={{ ...props, draft: `${setupScript}\necho kept` }} />);
    expect(screen.getByRole('textbox', { name: 'Setup script' })).toHaveValue(`${setupScript}\necho kept`);
    await ue.click(screen.getByRole('tab', { name: 'Environment' }));
    expect(screen.getByRole('heading', { name: 'Secrets' })).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Setup script' })).not.toBeInTheDocument();
    await ue.click(screen.getByRole('tab', { name: 'Setup script' }));
    expect(screen.getByRole('textbox', { name: 'Setup script' })).toHaveValue(`${setupScript}\necho kept`);
  });

  it('reports the chosen tab and follows a controlled tab', async () => {
    const onTabChange = vi.fn();
    render(<DeskRunners {...runnersProps({ onTabChange, environment: environment(true, true) })} />);
    await userEvent.click(screen.getByRole('tab', { name: 'Environment' }));
    expect(onTabChange).toHaveBeenCalledWith('environment');
    expect(screen.getByRole('textbox', { name: 'Setup script' })).toBeInTheDocument();
  });
});

describe('RunnerSetupScript in the shell', () => {
  const menu = 'Project menu';
  const inShell = (ui: ReactElement) =>
    render(
      <ProjectShellFrame page="setup" fill>
        {ui}
      </ProjectShellFrame>,
    );

  it('draws one main with the h1 Runners and the pane on the Setup script tab', () => {
    inShell(<DeskRunners {...runnersProps()} />);
    const main = expectShellOwnedPage('Runners', { menu });
    expect(within(headerActions(main)).getByRole('button', { name: 'New runner' })).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Test setup' })).toBeInTheDocument();
    expect(within(main).getByText(/Version 4, saved by kim-hale 2 days ago/)).toBeInTheDocument();
  });

  it('in test mode with a changed script the pane carries Test again, Save, the edit line and the chip', async () => {
    inShell(<DeskRunners {...runnersProps({ script: { ...props, test: runningTest } })} />);
    await userEvent.type(screen.getByRole('textbox', { name: 'Setup script' }), '\necho changed');
    const main = expectShellOwnedPage('Runners', { menu });
    expect(within(main).getByText(/Editing from version 4/)).toBeInTheDocument();
    expect(within(main).getByText('Unsaved changes')).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Test again' })).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Save version 5' })).toBeEnabled();
    expect(within(main).queryByRole('button', { name: 'Test setup' })).toBeNull();
  });

  it('loading keeps one main', () => {
    inShell(<DeskRunners {...runnersProps({ script: { ...props, loading: true } })} />);
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('the Runners page shows no setup warning banner even when the frame has one', () => {
    inShell(
      <DeskRunners
        {...runnersProps({
          frame: {
            ...deskFrame,
            warning: { title: 'Workspace setup needs attention', detail: 'x', href: '#setup' },
          },
        })}
      />,
    );
    expect(screen.queryByText('Workspace setup needs attention')).toBeNull();
  });
});

describe('RunnerSetupScript test agent', () => {
  const testAgents = [
    { id: 'a1', label: 'Claude Code (default)' },
    { id: 'o1', label: 'OpenCode' },
  ];
  const passed = {
    status: 'passed' as const,
    phases: setupPhases.running,
    plugins: [{ id: 'lint@acme', state: 'failed' as const }],
    lines: [],
    scriptLabel: 'Version 4',
    checkout: 'a91c3e2',
    started: '14:22',
  };

  it('preselects the default agent and tests with the one picked', async () => {
    const user = userEvent.setup();
    const onTest = vi.fn();
    render(<RunnerSetupScript {...props} testAgents={testAgents} onTest={onTest} />);
    const picker = screen.getByRole('combobox', { name: 'Test with' });
    expect(picker).toHaveValue('a1');
    await user.selectOptions(picker, 'o1');
    await user.click(screen.getByRole('button', { name: 'Test setup' }));
    expect(onTest).toHaveBeenCalledWith(setupScript, 'o1');
  });

  it('has no picker without agents to pick from', () => {
    render(<RunnerSetupScript {...props} />);
    expect(screen.queryByRole('combobox', { name: 'Test with' })).toBeNull();
  });

  it('a passed test with a failed plugin says so next to passed, and names its agent', () => {
    render(<RunnerSetupScript {...props} test={{ ...passed, agent: 'OpenCode' }} />);
    expect(screen.getByText('Setup passed, 1 plugin failed')).toBeInTheDocument();
    const facts = screen.getByRole('complementary', { name: 'Test result' });
    expect(within(facts).getByText('OpenCode')).toBeInTheDocument();
  });

  it('a test with no recorded agent says so', () => {
    render(<RunnerSetupScript {...props} test={passed} />);
    expect(screen.getByText('Agent not recorded')).toBeInTheDocument();
  });

  it("a test of another agent does not borrow the default agent's settings file", () => {
    render(
      <RunnerSetupScript
        {...props}
        plugins={{ plugins: [], settingsPath: '.claude/settings.json' }}
        test={{ ...passed, plugins: [], agent: 'OpenCode', otherAgent: true }}
      />,
    );
    expect(screen.getByText('The repo enables no plugins.')).toBeInTheDocument();
  });

  it('the last-test banner says a plugin failed next to passed', () => {
    const lastTest = { result: 'passed' as const, summary: 'Today 14:22 by kim-hale.', pluginsFailed: 2 };
    const { rerender } = render(<RunnerSetupScript {...props} lastTest={{ ...lastTest, matchesSaved: true }} />);
    expect(screen.getByText('Last test passed, 2 plugins failed')).toBeInTheDocument();
    rerender(<RunnerSetupScript {...props} lastTest={{ ...lastTest, matchesSaved: false }} />);
    expect(screen.getByText('Last test passed, 2 plugins failed, and the script changed since')).toBeInTheDocument();
  });
});
