import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { connections, deskFrame, pausedRules, rules, scheduledRules, skills } from '@/mocks';
import { useState, type ReactElement } from 'react';
import { DeskSkills } from './DeskSkills';
import { ProjectShellFrame } from './projectShellFrame';
import { expectShellOwnedPage, headerActions } from '@/test/shellAssert';
import { DeskRules, RulePane } from './DeskRules';
import { DeskAgent } from './DeskAgent';
import { vi } from 'vitest';
import { toModelList, type PaginationProps } from '@/components';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { projectResourceFixtures } from '@/mocks/dto/resources';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import type { SidePickerProps } from '@/components/SidePicker';
import type { SectionView } from './DeskAgentPanels';

const skillNames = skills.map((s) => s.name);
const github = [{ term: 'Repository', value: 'harbor-labs/invoicer-api' }];

describe('DeskSkills', () => {
  it('has exactly one main and the editor for the active skill', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 2, name: 'code-build' })).toBeInTheDocument();
    expect(screen.getByLabelText('SKILL.md source')).toHaveValue(skills[0].body);
    expect(screen.getByRole('link', { name: /code-build/ })).toHaveAttribute('aria-current', 'page');
  });

  it('empty skills shows the empty state pointing to starter templates', () => {
    render(<DeskSkills frame={deskFrame} skills={[]} />);
    expect(screen.getByRole('heading', { name: /No skills yet/ })).toBeInTheDocument();
    expect(screen.getByText(/starter templates/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('SKILL.md source')).toBeNull();
  });

  it('the empty state names no folder until the folders are known', () => {
    const { rerender } = render(<DeskSkills frame={deskFrame} skills={[]} />);
    expect(screen.getByText(/under the project's skill folders/)).toBeInTheDocument();
    expect(screen.queryByText(/claude\/skills/)).toBeNull();
    rerender(<DeskSkills frame={deskFrame} skills={[]} folders={['.agents/skills']} />);
    expect(screen.getByText('.agents/skills/')).toBeInTheDocument();
  });

  it('dirty shows Unsaved changes and enables Submit changes; otherwise disabled', () => {
    const { rerender } = render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" dirty />);
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeEnabled();
    rerender(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.queryByText('Unsaved changes')).toBeNull();
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeDisabled();
  });

  const radio = (name: string) =>
    within(screen.getByRole('radiogroup', { name: 'Editor view' })).getByRole('radio', { name });
  const codeBuild = skills[0];

  it('Preview shows the draft as formatted Markdown with no editable source', async () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(radio('Edit')).toBeChecked();
    await userEvent.click(radio('Preview'));
    const region = await screen.findByRole('region', { name: 'Skill preview' });
    expect(within(region).getByRole('heading', { name: 'Build a user story' })).toBeInTheDocument();
    expect(screen.queryByLabelText('SKILL.md source')).toBeNull();
  });

  it("Diff lists the draft's changes against main and is read-only", async () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    await userEvent.type(screen.getByLabelText('SKILL.md source'), 'x');
    await userEvent.click(radio('Diff'));
    const region = screen.getByRole('region', { name: 'Changes against main' });
    expect(region.querySelector('[data-kind="del"]')).not.toBeNull();
    expect(region.querySelector('[data-kind="add"]')).not.toBeNull();
    expect(screen.queryByLabelText('SKILL.md source')).toBeNull();
  });

  it('Diff with no edits shows "No changes. The editor matches main."', async () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    await userEvent.click(radio('Diff'));
    expect(screen.getByText('No changes. The editor matches main.')).toBeInTheDocument();
  });

  it('switching Edit -> Preview -> Diff -> Edit keeps the draft', async () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    await userEvent.type(screen.getByLabelText('SKILL.md source'), 'x');
    await userEvent.click(radio('Preview'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await userEvent.click(radio('Diff'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await userEvent.click(radio('Edit'));
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    expect(screen.getByLabelText('SKILL.md source')).toHaveValue(`${codeBuild.body}x`);
  });

  it('Commit sends the draft from Preview and from Diff', async () => {
    const onCommit = vi.fn();
    render(
      <DeskSkills frame={deskFrame} skills={skills} activeName="code-build" commitMessage="msg" onCommit={onCommit} />,
    );
    await userEvent.type(screen.getByLabelText('SKILL.md source'), 'x');
    await userEvent.click(radio('Preview'));
    await userEvent.click(screen.getByRole('button', { name: 'Submit changes' }));
    expect(onCommit).toHaveBeenLastCalledWith(`${codeBuild.body}x`, 'msg');
    await userEvent.click(radio('Diff'));
    await userEvent.click(screen.getByRole('button', { name: 'Submit changes' }));
    expect(onCommit).toHaveBeenCalledTimes(2);
    expect(onCommit).toHaveBeenLastCalledWith(`${codeBuild.body}x`, 'msg');
  });

  it('a failed preview leaves Diff, Discard and Commit usable', async () => {
    const onCommit = vi.fn();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        commitMessage="msg"
        onCommit={onCommit}
        preview={{ load: () => Promise.reject(new Error('x')) }}
      />,
    );
    await userEvent.type(screen.getByLabelText('SKILL.md source'), 'x');
    await userEvent.click(radio('Preview'));
    expect(await screen.findByText('Could not show the preview')).toBeInTheDocument();
    await userEvent.click(radio('Diff'));
    expect(
      screen.getByRole('region', { name: 'Changes against main' }).querySelector('[data-kind="add"]'),
    ).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Submit changes' }));
    expect(onCommit).toHaveBeenCalledWith(`${codeBuild.body}x`, 'msg');
  });

  it('initialDraft starts the draft from the given text', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" initialDraft="# Changed" />);
    expect(screen.getByLabelText('SKILL.md source')).toHaveValue('# Changed');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
  });

  it('deleting opens a named dialog whose confirm needs the typed name', async () => {
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        deleting="code-e2e"
        rulesUsing={['/code-e2e']}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Delete skill code-e2e?' });
    expect(within(dialog).getByText('/code-e2e')).toBeInTheDocument();
    expect(within(dialog).getByText(/uses this skill/)).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: 'Submit changes' });
    expect(confirm).toBeDisabled();
    await userEvent.type(within(dialog).getByLabelText(/Type code-e2e to confirm/), 'code-e2e');
    expect(confirm).toBeEnabled();
    expect(screen.getAllByRole('main')).toHaveLength(1);
  });

  it('editing marks the skill dirty and commits the edited text with the message', async () => {
    const onCommit = vi.fn();
    render(
      <DeskSkills frame={deskFrame} skills={skills} activeName="code-review" commitMessage="msg" onCommit={onCommit} />,
    );
    const commit = screen.getByRole('button', { name: 'Submit changes' });
    expect(commit).toBeDisabled();
    await userEvent.type(screen.getByLabelText('SKILL.md source'), 'x');
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    await userEvent.click(commit);
    expect(onCommit).toHaveBeenCalledWith(`${skills[1].body}x`, 'msg');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByLabelText('SKILL.md source')).toHaveValue(skills[1].body);
  });

  it('committing shows Submitting… and disables the action even when dirty', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" dirty committing />);
    expect(screen.getByRole('button', { name: 'Submitting…' })).toBeDisabled();
  });

  it('the commit bar targets the configured default branch, not a hardcoded main', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" defaultBranch="trunk" />);
    const bar = screen.getByRole('button', { name: 'Submit changes' }).closest('div')?.parentElement;
    expect(bar).toHaveTextContent('Target');
    expect(bar).toHaveTextContent('trunk');
    expect(bar).not.toHaveTextContent('main');
    expect(screen.getByText(/submitted for review/i)).toBeInTheDocument();
  });

  it('History opens the selected skill file at the given URL', () => {
    const href = 'https://git.example.com/acme/app/blob/trunk/.claude/skills/code-build/SKILL.md';
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" historyHref={href} />);
    const link = screen.getByRole('link', { name: 'History' });
    expect(link).toHaveAttribute('href', href);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('draws no History control when the file URL is unknown', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.queryByRole('link', { name: 'History' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
  });

  const submission = {
    action: 'save',
    sourceBranch: 'agent-desk/skill-update-code-build-x1',
    targetBranch: 'main',
    url: 'https://example.com/pr/7',
  } as const;

  it('a change request shows Changes submitted for review, a View change request link and the branches', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" dirty submission={submission} />);
    const status = screen.getByRole('status');
    expect(within(status).getByText('Changes submitted for review')).toBeInTheDocument();
    const link = within(status).getByRole('link', { name: /View change request/ });
    expect(link).toHaveAttribute('href', 'https://example.com/pr/7');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(status).toHaveTextContent('agent-desk/skill-update-code-build-x1 → main');
    expect(status).toHaveTextContent('not merged');
    // The editor keeps the content and the pending change is not the live version.
    expect(screen.getByLabelText('SKILL.md source')).toHaveValue(skills[0].body);
  });

  it('a deletion change request says Deletion submitted for review and the skill stays listed', () => {
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        submission={{ ...submission, action: 'delete' }}
      />,
    );
    expect(screen.getByText('Deletion submitted for review')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /View change request/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /code-build/ })).toBeInTheDocument();
  });

  it('Dismiss closes the submission notice', async () => {
    const onDismissSubmission = vi.fn();
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        submission={submission}
        onDismissSubmission={onDismissSubmission}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(onDismissSubmission).toHaveBeenCalled();
  });

  it('a link that is not http(s) is not rendered', () => {
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        submission={{ ...submission, url: 'javascript:alert(1)' }}
      />,
    );
    expect(screen.queryByRole('link', { name: /View change request/ })).toBeNull();
  });

  it('deleting shows Submitting… while the request runs', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" deleting="code-e2e" deletePending />);
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Submitting…' })).toBeDisabled();
  });

  it('a plain click on a skill calls onSelect', async () => {
    const onSelect = vi.fn();
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        skillHref={(n) => `/s?skill=${n}`}
        onSelect={onSelect}
      />,
    );
    const link = screen.getByRole('link', { name: /code-e2e/ });
    expect(link).toHaveAttribute('href', '/s?skill=code-e2e');
    await userEvent.click(link);
    expect(onSelect).toHaveBeenCalledWith('code-e2e');
  });

  it('no dialog by default', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('shows no usage warning when no rule uses the skill', () => {
    const { rerender } = render(
      <DeskSkills frame={deskFrame} skills={skills} activeName="code-build" deleting="code-e2e" />,
    );
    expect(screen.getByRole('dialog', { name: 'Delete skill code-e2e?' })).toBeInTheDocument();
    expect(screen.queryByText(/uses this skill/)).toBeNull();
    rerender(
      <DeskSkills frame={deskFrame} skills={skills} activeName="code-build" deleting="code-e2e" rulesUsing={[]} />,
    );
    expect(screen.queryByText(/uses this skill/)).toBeNull();
  });

  it('names a differently named rule command', () => {
    render(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        deleting="code-e2e"
        rulesUsing={['/flaky']}
      />,
    );
    expect(screen.getByText('/flaky')).toBeInTheDocument();
    expect(screen.queryByText('/code-e2e')).toBeNull();
  });
});

describe('DeskRules', () => {
  const base = { skills: skillNames, maxRunsPerTicket: 10 };

  it('lists rules and guards in a single main', () => {
    render(<DeskRules frame={deskFrame} rules={rules} {...base} />);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Spawners' })).toBeInTheDocument();
    expect(screen.getAllByRole('switch', { name: /^Enable spawner \// })).toHaveLength(rules.length);
    expect(screen.getByRole('heading', { name: 'Guards on every rule' })).toBeInTheDocument();
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('the header is pinned outside the list, and the list is a focusable named scroll area (BR-61)', () => {
    render(<DeskRules frame={deskFrame} rules={rules} {...base} />);
    const scroll = screen.getByRole('region', { name: 'Spawners list' });
    expect(scroll).toHaveAttribute('tabindex', '0');
    expect(scroll.contains(screen.getByRole('heading', { level: 1, name: 'Spawners' }))).toBe(false);
    expect(scroll.contains(screen.getAllByRole('button', { name: 'New spawner' })[0])).toBe(false);
    expect(within(scroll).getAllByRole('switch', { name: /^Enable spawner \// })).toHaveLength(rules.length);
  });

  it.each([
    ['all', 'No spawners yet'],
    ['command', 'No command spawners'],
    ['schedule', 'No scheduled spawners'],
  ] as const)('empty %s tab shows its own empty state', (tab, title) => {
    render(<DeskRules frame={deskFrame} rules={[]} tab={tab} {...base} />);
    expect(screen.getByRole('heading', { level: 2, name: title })).toBeInTheDocument();
    expect(screen.queryAllByRole('switch')).toHaveLength(0);
  });

  it('toggling a rule calls onToggle(id, next)', async () => {
    const onToggle = vi.fn();
    render(<DeskRules frame={deskFrame} rules={rules} {...base} onToggle={onToggle} />);
    const sw = screen.getAllByRole('switch', { name: /^Enable spawner \// });
    await userEvent.click(sw[0]);
    expect(onToggle).toHaveBeenLastCalledWith('r1', false);
    await userEvent.click(screen.getByRole('switch', { name: 'Enable spawner /qa-e2e' }));
    expect(onToggle).toHaveBeenLastCalledWith('r5', true);
  });

  it('marks the main while a rule pane is open, so a narrow window shows the pane in place of the list (BR-65)', () => {
    const { rerender } = render(<DeskRules frame={deskFrame} rules={rules} {...base} />);
    expect(screen.getByRole('main')).not.toHaveAttribute('data-pane-open');
    rerender(<DeskRules frame={deskFrame} rules={rules} {...base} editingId="r2" />);
    expect(screen.getByRole('main')).toHaveAttribute('data-pane-open', 'true');
    // The list stays in the page (hidden by the layout), so focus can return to its opener.
    expect(screen.getByRole('button', { name: 'Edit spawner /code-review' })).toBeInTheDocument();
  });

  it('closing the pane returns focus to the control that opened it (TC-65.36)', async () => {
    function Host() {
      const [id, setId] = useState<string>();
      return (
        <DeskRules
          frame={deskFrame}
          rules={rules}
          {...base}
          editingId={id}
          onCreate={() => setId(undefined)}
          onEdit={setId}
          onClose={() => setId(undefined)}
        />
      );
    }
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'Edit spawner /code-review' });
    await userEvent.click(opener);
    expect(screen.getByRole('complementary', { name: 'Edit spawner' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(opener).toHaveFocus();
  });

  it('editingId opens the Edit spawner pane and marks that row selected', () => {
    render(<DeskRules frame={deskFrame} rules={rules} {...base} editingId="r2" />);
    const pane = screen.getByRole('complementary', { name: 'Edit spawner' });
    expect(within(pane).getByLabelText('Command')).toHaveValue('code-review');
    expect(within(pane).getByRole('button', { name: 'Delete spawner' })).toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(within(pane).getByText(/Saving does not touch the repo/)).toBeInTheDocument();
    const selected = document.querySelectorAll('[aria-current="true"]');
    expect(selected).toHaveLength(1);
    expect(
      within(selected[0] as HTMLElement).getByRole('button', { name: 'Edit spawner /code-review' }),
    ).toBeInTheDocument();
  });

  it('BR-43: the edit pane puts Delete spawner, a danger button with a trash icon, left of Cancel', () => {
    render(<DeskRules frame={deskFrame} rules={rules} {...base} editingId="r2" />);
    const pane = screen.getByRole('complementary', { name: 'Edit spawner' });
    const del = within(pane).getByRole('button', { name: 'Delete spawner' });
    expect(del.className).toMatch(/danger/);
    expect(del.querySelector('svg')).not.toBeNull();
    const cancel = within(pane).getByRole('button', { name: 'Cancel' });
    expect(del.compareDocumentPosition(cancel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('BR-18, BR-43: the new pane has Cancel and Save spawner and no Delete spawner', () => {
    const noop = () => undefined;
    const draft = { command: '', target: 'any' as const, labels: [], skill: '', agentId: null, enabled: true };
    render(
      <DeskRules
        frame={deskFrame}
        rules={rules}
        {...base}
        form={
          <RulePane
            title="New spawner"
            value={draft}
            skills={skillNames}
            onChange={noop}
            onClose={noop}
            onSave={noop}
          />
        }
      />,
    );
    const pane = screen.getByRole('complementary', { name: 'New spawner' });
    expect(within(pane).queryByRole('button', { name: 'Delete spawner' })).toBeNull();
    expect(within(pane).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(within(pane).getByRole('button', { name: 'Save spawner' })).toBeInTheDocument();
  });

  it('BR-16: the header switch is part of the draft, saved with the form and dropped by Cancel', async () => {
    const onSave = vi.fn();
    const onClose = vi.fn();
    render(<DeskRules frame={deskFrame} rules={rules} {...base} editingId="r2" onSave={onSave} onClose={onClose} />);
    const pane = screen.getByRole('complementary', { name: 'Edit spawner' });
    const enabled = within(pane).getByRole('switch', { name: 'Enabled' });
    expect(enabled).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(enabled);
    expect(enabled).toHaveAttribute('aria-checked', 'false');
    // The list's own switch has not moved: nothing was saved yet.
    expect(screen.getByRole('switch', { name: 'Enable spawner /code-review' })).toHaveAttribute('aria-checked', 'true');
    await userEvent.click(within(pane).getByRole('button', { name: 'Save changes' }));
    expect(onSave).toHaveBeenCalledWith('r2', expect.objectContaining({ enabled: false }));
    await userEvent.click(within(pane).getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('BR-19: the delete dialog names the spawner, Keep it changes nothing and focus returns to the opener', async () => {
    const onDelete = vi.fn();
    function Host() {
      const [asking, setAsking] = useState(false);
      return (
        <DeskRules
          frame={deskFrame}
          rules={rules}
          {...base}
          editingId="r2"
          onDelete={() => setAsking(true)}
          confirmDelete={
            asking ? { state: 'confirm', name: '/code-review', onKeep: () => setAsking(false), onDelete } : undefined
          }
        />
      );
    }
    render(<Host />);
    const opener = within(screen.getByRole('complementary', { name: 'Edit spawner' })).getByRole('button', {
      name: 'Delete spawner',
    });
    await userEvent.click(opener);
    const dialog = screen.getByRole('dialog', { name: 'Delete the spawner /code-review?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Keep it' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole('complementary', { name: 'Edit spawner' })).toBeInTheDocument();
    expect(opener).toHaveFocus();
  });

  it('Run now is offered on a scheduled spawner and is busy while it is on its way', async () => {
    const onRunNow = vi.fn();
    const { rerender } = render(<DeskRules frame={deskFrame} rules={scheduledRules} {...base} onRunNow={onRunNow} />);
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Weekly wiki update' }));
    await userEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(onRunNow).toHaveBeenCalledWith('s1');
    rerender(<DeskRules frame={deskFrame} rules={scheduledRules} {...base} onRunNow={onRunNow} runNowPendingId="s1" />);
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Weekly wiki update' }));
    const pending = screen.getByRole('button', { name: 'Run now' });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute('aria-busy', 'true');
  });

  it('Run now is disabled with the reason while the spawner is Paused', async () => {
    const onRunNow = vi.fn();
    render(<DeskRules frame={deskFrame} rules={pausedRules.slice(0, 1)} {...base} onRunNow={onRunNow} />);
    expect(screen.getByText('Paused: A connection needs reconnecting')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Weekly wiki update 1' }));
    const runNow = screen.getByRole('button', { name: 'Run now' });
    expect(runNow).toBeDisabled();
    expect(runNow).toHaveAccessibleDescription('A connection needs reconnecting');
    await userEvent.click(runNow);
    expect(onRunNow).not.toHaveBeenCalled();
  });

  it('the pane shows the default model help with a link to Agent & settings', () => {
    const list = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
    render(
      <DeskRules
        frame={deskFrame}
        rules={rules}
        {...base}
        editingId="r2"
        modelField={{ list, defaultModel: 'opus', settingsHref: '/o/acme/p/p1/desk/agent' }}
      />,
    );
    const pane = screen.getByRole('complementary', { name: 'Edit spawner' });
    expect(within(pane).getByRole('combobox', { name: 'Model' })).toBeInTheDocument();
    expect(within(pane).getByText(/Default model is/)).toHaveTextContent(
      'Default model is opus, set on Agent & settings.',
    );
    expect(within(pane).getByRole('link', { name: 'Agent & settings' })).toHaveAttribute(
      'href',
      '/o/acme/p/p1/desk/agent',
    );
  });

  it('the pane edits a draft locally and the sentence follows', async () => {
    render(<DeskRules frame={deskFrame} rules={rules} {...base} editingId="r2" />);
    const pane = screen.getByRole('complementary', { name: 'Edit spawner' });
    const cmd = screen.getByLabelText('Command');
    await userEvent.clear(cmd);
    await userEvent.type(cmd, 'cr');
    expect(cmd).toHaveValue('cr');
    expect(within(pane).getAllByText('/cr').length).toBeGreaterThan(0);
  });

  it('the More menu offers Edit and Delete for that spawner', async () => {
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    render(<DeskRules frame={deskFrame} rules={rules} {...base} onEdit={onEdit} onDelete={onDelete} />);
    const more = screen.getAllByRole('button', { name: /^More actions for \// })[2];
    const menu = () => within(screen.getByRole('dialog', { name: /^Actions for \// }));
    await userEvent.click(more);
    await userEvent.click(menu().getByRole('button', { name: 'Edit' }));
    expect(onEdit).toHaveBeenCalledWith('r3');
    await userEvent.click(more);
    await userEvent.click(menu().getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledWith('r3');
  });
});

const limitsValues = {
  timeoutMinutes: 30,
  pausedKeepMinutes: 10080,
  doneKeepMinutes: 1440,
  idleEndMinutes: 30,
  maxConcurrent: 2,
  maxRunsPerTicket: 10,
  autoResumeMax: 5,
};
const base = { frame: deskFrame, limits: limitsValues, github };

describe('DeskAgent', () => {
  const panels = ['Repository and board', 'Limits', 'Danger zone'];
  const panelOf = () => screen.getByRole('heading', { level: 1 }).closest('header')!.nextElementSibling as HTMLElement;

  it('has one main, the h1 and no tab strip; Repository and board is the panel without a tab', () => {
    render(<DeskAgent {...base} onDeleteProject={vi.fn()} />);
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Repository and board' })).toBeInTheDocument();
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2, name: 'Limits' })).toBeNull();
  });

  // #365: the standard Desk page header (Spawners, Workspace setup): the page title first, the destination's
  // supporting line as one full-width row under it, then the content. No destination draws an intro column any more.
  it('#365: GitHub keeps its description in the page header and draws no section heading', () => {
    render(<DeskAgent {...base} tab="github" />);
    const header = screen.getByRole('heading', { level: 1, name: 'Repository and board' }).closest('header')!;
    expect(header).toContainElement(screen.getByText('Where commands come from and where agents write.'));
    expect(screen.queryByRole('heading', { level: 2, name: 'Repository and board' })).toBeNull();
    // The connection details still follow it, inside the destination's scroll area.
    const area = screen.getByRole('region', { name: 'Repository connection' });
    expect(area).toContainElement(screen.getByText('Repository'));
  });

  it('#365: Limits keeps its description in the page header, without the Project-wide badge or a section heading', () => {
    render(<DeskAgent {...base} tab="limits" />);
    const header = screen.getByRole('heading', { level: 1, name: 'Limits' }).closest('header')!;
    expect(header).toContainElement(screen.getByText('Applies to every agent in this project.'));
    expect(screen.queryByText('Project-wide')).toBeNull();
    expect(screen.queryByRole('heading', { level: 2, name: 'Limits' })).toBeNull();
    expect(screen.getByLabelText('Run time limit')).toBeInTheDocument();
  });

  // #381: the run-lifecycle fields sit in a section with its own subject column, like Runner size, not a bare grid.
  it('#381: the run-lifecycle fields sit in a section with a subject column', () => {
    render(<DeskAgent {...base} tab="limits" />);
    const subject = screen.getByRole('heading', { level: 2, name: 'Run lifecycle' });
    const section = subject.closest('section');
    if (!section) throw new Error('the Run lifecycle heading is not inside a section');
    expect(section).toContainElement(screen.getByText('How long a run and its sessions last.'));
    for (const label of [
      'Run time limit',
      'Keep a paused run for',
      "Keep a finished run's session for",
      'End idle runs after',
      'Runs per ticket',
      'Automatic resumes after a crash',
    ]) {
      expect(section).toContainElement(screen.getByLabelText(label));
    }
  });

  it('#381: the run-lifecycle fields are read-only when the limits are read-only', () => {
    render(<DeskAgent {...base} tab="limits" limitsReadOnly />);
    for (const label of [
      'Run time limit',
      'Keep a paused run for',
      "Keep a finished run's session for",
      'End idle runs after',
      'Runs per ticket',
      'Automatic resumes after a crash',
    ]) {
      expect(screen.getByLabelText(label)).toBeDisabled();
    }
  });

  /** Each destination's one scrolling region; the page header names the destination (#365 dropped the section headings). */
  // The older GitHub panel (no `connectionPanel`) still names its own region "Repository connection".
  const regionOf = (name: string) => (name === 'Repository and board' ? 'Repository connection' : name);

  it.each(panels)('shows only the %s panel when that destination is selected', (name) => {
    const tab = { 'Repository and board': 'github', Limits: 'limits', 'Danger zone': 'danger' }[name];
    render(<DeskAgent {...base} tab={tab as 'github' | 'limits' | 'danger'} onDeleteProject={vi.fn()} />);
    expect(screen.getByRole('heading', { level: 1, name })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: regionOf(name) })).toBeInTheDocument();
    for (const other of panels) {
      if (other !== name) expect(screen.queryByRole('region', { name: regionOf(other) })).toBeNull();
    }
  });

  it('has no Danger zone panel without onDeleteProject, even when asked for', () => {
    render(<DeskAgent {...base} tab="danger" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Repository and board' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: 'Danger zone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete project' })).toBeNull();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('TC-58.4: drops unsaved limit edits when the caller switches away and back', async () => {
    const { rerender } = render(<DeskAgent {...base} tab="limits" />);
    const idle = screen.getByLabelText('End idle runs after');
    await userEvent.clear(idle);
    await userEvent.type(idle, '45');
    rerender(<DeskAgent {...base} tab="github" />);
    rerender(<DeskAgent {...base} tab="limits" />);
    expect(screen.getByLabelText('End idle runs after')).toHaveValue(String(base.limits.idleEndMinutes));
  });

  describe('Repository and board tab', () => {
    const open = (extra: Partial<React.ComponentProps<typeof DeskAgent>> = {}) =>
      render(<DeskAgent {...base} tab="github" {...extra} />);

    it('is a named focusable region', () => {
      open();
      expect(screen.getByRole('region', { name: 'Repository connection' })).toHaveAttribute('tabindex', '0');
    });

    it('adds a Trigger mode row after Repository, webhook by default', () => {
      const { container } = open({ github: [...github, { term: 'Last event', value: 'x' }] });
      const terms = [...container.querySelectorAll('dt')].map((d) => d.textContent);
      expect(terms.slice(0, 3)).toEqual(['Repository', 'Trigger mode', 'Last event']);
      expect(screen.getByRole('radio', { name: 'Webhook' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByRole('radiogroup', { name: 'Check every' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Send test ping' })).toBeNull();
      expect(screen.queryByRole('link', { name: /Manage installation/ })).toBeNull();
    });

    it('switching to polling shows the interval and reports the change', async () => {
      const onTriggerChange = vi.fn();
      open({ onTriggerChange });
      await userEvent.click(screen.getByRole('radio', { name: 'Polling' }));
      expect(onTriggerChange).toHaveBeenLastCalledWith({ mode: 'polling', interval: '5 min' });
      const interval = screen.getByRole('radiogroup', { name: 'Check every' });
      await userEvent.click(within(interval).getByRole('radio', { name: '30 min' }));
      expect(onTriggerChange).toHaveBeenLastCalledWith({ mode: 'polling', interval: '30 min' });
      expect(screen.getByRole('button', { name: 'Check now' })).toBeInTheDocument();
    });

    it('Check now reports the click; while checking it is disabled; a failure shows under it', async () => {
      const onCheckNow = vi.fn();
      const props = { connection: connections.pollingRevoked, onCheckNow };
      const { rerender } = open(props);
      await userEvent.click(screen.getByRole('button', { name: 'Check now' }));
      expect(onCheckNow).toHaveBeenCalledTimes(1);
      rerender(<DeskAgent {...base} tab="github" {...props} checkingNow />);
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
      rerender(
        <DeskAgent {...base} tab="github" {...props} checkNowError="Polling is paused: the token was revoked." />,
      );
      expect(screen.getByRole('alert')).toHaveTextContent('Polling is paused: the token was revoked.');
      expect(screen.getByRole('button', { name: 'Check now' })).toBeEnabled();
    });

    it('a polling project starts in polling mode', () => {
      open({ connection: connections.pollingRevoked });
      expect(screen.getByRole('radio', { name: 'Polling' })).toHaveAttribute('aria-checked', 'true');
    });

    it('a controlled trigger shows the given mode with its error', () => {
      open({ trigger: { mode: 'polling', interval: '15 min' }, triggerError: 'Internal server error' });
      expect(screen.getByRole('radio', { name: 'Polling' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('radio', { name: '15 min' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByText('Internal server error')).toBeInTheDocument();
    });

    it('loading shows a busy status and no rows; an error shows Retry', async () => {
      const onRetry = vi.fn();
      const { rerender } = open({ githubState: 'loading' });
      expect(screen.getByRole('status', { name: 'Loading the connection' })).toHaveAttribute('aria-busy', 'true');
      expect(screen.queryByRole('radio', { name: 'Webhook' })).toBeNull();
      rerender(
        <DeskAgent
          {...base}
          tab="github"
          githubState="error"
          githubError={{ requestId: 'req_1' }}
          onRetryGithub={onRetry}
        />,
      );
      expect(screen.getByRole('alert')).toHaveTextContent('Could not load the connection. Try again.');
      expect(screen.getByRole('alert')).toHaveTextContent('req_1');
      await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(onRetry).toHaveBeenCalledOnce();
    });
  });

  describe('Repository and board sections', () => {
    const { githubBoth, jiraBoardOnly } = projectConnectionItems;
    const pickerOf = (side: 'code' | 'board', over: Partial<SidePickerProps> = {}): SidePickerProps => ({
      side,
      connections: [githubBoth, jiraBoardOnly],
      providers: providerFixtures,
      value: { connectionId: null, path: null },
      items: { state: 'idle', list: [] },
      onConnectionChange: vi.fn(),
      onPathChange: vi.fn(),
      ...over,
    });
    const notSet = (side: 'code' | 'board', over: Partial<SectionView> = {}): SectionView => ({
      state: 'not_set',
      picker: pickerOf(side),
      saving: false,
      mappingCount: 0,
      ...over,
    });
    const set = (side: 'code' | 'board', provider: string, account: string, path: string): SectionView => ({
      state: 'set',
      summary: { provider, account, path, health: 'working' },
      picker: pickerOf(side, { value: { connectionId: githubBoth.id, path } }),
      saving: false,
      mappingCount: 3,
    });
    const panel = (over: Partial<NonNullable<React.ComponentProps<typeof DeskAgent>['connectionPanel']>> = {}) => ({
      repository: notSet('code'),
      board: notSet('board'),
      sameConnection: false,
      connectionsHref: '/o/harbor-labs/p/invoicer-api/desk/connections',
      onSave: vi.fn(),
      onClear: vi.fn(),
      onSwitchToPolling: vi.fn(),
      onRegisterAgain: vi.fn(),
      ...over,
    });
    const open = (connectionPanel = panel()) =>
      render(<DeskAgent {...base} tab="github" connectionPanel={connectionPanel} />);
    const section = (name: string) => screen.getByRole('heading', { level: 2, name }).closest('section')!;

    it.each([
      ['repository only', 'set', 'not_set'],
      ['board only', 'not_set', 'set'],
      ['the same plugin for both', 'set', 'set'],
      ['a different plugin for each', 'set', 'set'],
      ['neither', 'not_set', 'not_set'],
    ] as const)('BR-6: %s shows each section in its own state', (_name, repository, board) => {
      const view = (side: 'code' | 'board', state: 'set' | 'not_set') =>
        state === 'set'
          ? set(
              side,
              side === 'code' ? 'GitHub' : _name === 'a different plugin for each' ? 'Jira' : 'GitHub',
              'harbor-labs',
              'x/y',
            )
          : notSet(side);
      open(panel({ repository: view('code', repository), board: view('board', board) }));
      const repo = within(section('Repository'));
      const brd = within(section('Board'));
      if (repository === 'set') expect(repo.getByRole('button', { name: 'Change' })).toBeInTheDocument();
      else expect(repo.getByText('No repository set. Runs cannot start.')).toBeInTheDocument();
      if (board === 'set') expect(brd.getByRole('button', { name: 'Change' })).toBeInTheDocument();
      else expect(brd.getByText('No board set. No tickets will be picked up.')).toBeInTheDocument();
    });

    it('BR-50: connect first says so with Open Connections and no picker', () => {
      open(panel({ repository: { ...notSet('code'), state: 'connect_first' } }));
      const repo = within(section('Repository'));
      expect(repo.getByText('Connect a repository plugin first.')).toBeInTheDocument();
      expect(repo.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
        'href',
        '/o/harbor-labs/p/invoicer-api/desk/connections',
      );
      expect(repo.queryByLabelText('Connected plugin')).toBeNull();
      expect(repo.queryByRole('button', { name: 'Save repository' })).toBeNull();
    });

    it('BR-48: Clear asks first, then reports the clear', async () => {
      const onClear = vi.fn();
      open(panel({ repository: set('code', 'GitHub', 'harbor-labs', 'harbor-labs/invoicer-api'), onClear }));
      await userEvent.click(within(section('Repository')).getByRole('button', { name: 'Clear' }));
      const dialog = screen.getByRole('dialog', { name: 'Clear the repository?' });
      expect(onClear).not.toHaveBeenCalled();
      await userEvent.click(within(dialog).getByRole('button', { name: 'Clear' }));
      expect(onClear).toHaveBeenCalledWith('code');
    });

    it('BR-20: a refused save keeps the picker open with the choice and says why', () => {
      const chosen = pickerOf('code', {
        value: { connectionId: githubBoth.id, path: 'harbor-labs/invoicer-api' },
        items: { state: 'ready', list: [{ path: 'harbor-labs/invoicer-api', label: 'harbor-labs/invoicer-api' }] },
      });
      open(
        panel({
          repository: {
            ...set('code', 'GitHub', 'harbor-labs', 'harbor-labs/old'),
            picker: chosen,
            refusal: { runsInProgress: 2, runsHref: '/o/harbor-labs/p/invoicer-api/runs' },
          },
        }),
      );
      // The refusal opens the picker again with the choice kept; Save is on.
      const repo = within(section('Repository'));
      expect(repo.getByRole('alert')).toHaveTextContent(
        '2 runs are still in progress. Wait for them to finish or stop them, then try again.',
      );
      expect(repo.getByRole('link', { name: 'View runs in progress' })).toBeInTheDocument();
      expect(repo.getByRole('radio', { name: 'harbor-labs/invoicer-api' })).toBeChecked();
      expect(repo.getByRole('button', { name: 'Save repository' })).toBeEnabled();
    });

    it('BR-53: Save stays off until a repository is picked', () => {
      open(panel());
      expect(within(section('Repository')).getByRole('button', { name: 'Save repository' })).toBeDisabled();
    });

    it('BR-41: a webhook that is not working says so and offers Switch to polling', async () => {
      const onSwitchToPolling = vi.fn();
      open(
        panel({
          board: { ...set('board', 'Jira', 'harbor-labs', 'ACME'), webhook: { reason: 'GitHub refused the hook' } },
          onSwitchToPolling,
        }),
      );
      const brd = within(section('Board'));
      expect(brd.getByText('Jira: hook is not working')).toBeInTheDocument();
      expect(brd.getByText(/Comments on this board do not start runs\./)).toBeInTheDocument();
      expect(brd.getByText(/GitHub refused the hook/)).toBeInTheDocument();
      expect(brd.queryByRole('button', { name: 'Register again' })).toBeNull();
      await userEvent.click(brd.getByRole('button', { name: 'Switch to polling' }));
      expect(onSwitchToPolling).toHaveBeenCalledWith('board');
    });

    it('BR-41: a read-only view of a hook that is not working shows the warning and no action buttons', () => {
      open(
        panel({
          board: {
            ...set('board', 'Jira', 'harbor-labs', 'ACME'),
            webhook: { reason: 'GitHub refused the hook' },
            trigger: {
              mode: 'webhook',
              interval: '5 min',
              modes: ['webhook', 'polling'],
              webhookReady: { ready: false, reason: 'deployment_not_ready' },
              readOnly: true,
            },
          },
        }),
      );
      const brd = within(section('Board'));
      expect(brd.getByText('Jira: hook is not working')).toBeInTheDocument();
      expect(brd.getByText(/GitHub refused the hook/)).toBeInTheDocument();
      expect(brd.queryByRole('button', { name: 'Register again' })).toBeNull();
      expect(brd.queryByRole('button', { name: 'Switch to polling' })).toBeNull();
    });

    it('BR-36: a section with nobody mapped says "No people mapped yet"', () => {
      open(
        panel({
          repository: { ...set('code', 'GitHub', 'harbor-labs', 'harbor-labs/invoicer-api'), mappingCount: 0 },
          board: set('board', 'Jira', 'harbor-labs', 'ACME'),
        }),
      );
      expect(within(section('Repository')).getByText('No people mapped yet')).toBeInTheDocument();
      expect(within(section('Board')).queryByText('No people mapped yet')).toBeNull();
    });

    it('Change opens the picker on a set section; Cancel closes it again', async () => {
      open(panel({ repository: set('code', 'GitHub', 'harbor-labs', 'harbor-labs/invoicer-api') }));
      const repo = within(section('Repository'));
      expect(repo.queryByLabelText('Connected plugin')).toBeNull();
      await userEvent.click(repo.getByRole('button', { name: 'Change' }));
      expect(repo.getByLabelText('Connected plugin')).toBeInTheDocument();
      await userEvent.click(repo.getByRole('button', { name: 'Cancel' }));
      expect(repo.queryByLabelText('Connected plugin')).toBeNull();
    });

    it('Save reports the picked repository', async () => {
      const onSave = vi.fn();
      const picker = pickerOf('code', {
        value: { connectionId: githubBoth.id, path: 'harbor-labs/invoicer-api' },
        items: { state: 'ready', list: [{ path: 'harbor-labs/invoicer-api', label: 'harbor-labs/invoicer-api' }] },
      });
      open(panel({ repository: notSet('code', { picker }), onSave }));
      await userEvent.click(within(section('Repository')).getByRole('button', { name: 'Save repository' }));
      expect(onSave).toHaveBeenCalledWith('code', { connectionId: githubBoth.id, path: 'harbor-labs/invoicer-api' });
    });
  });

  describe('Limits tab', () => {
    const open = (extra: Partial<React.ComponentProps<typeof DeskAgent>> = {}) =>
      render(<DeskAgent {...base} tab="limits" {...extra} />);

    it('has the seven limit fields in its scrolling region', () => {
      open();
      expect(screen.getByRole('region', { name: 'Limits' })).toHaveAttribute('tabindex', '0');
      expect(screen.getByLabelText('Run time limit')).toHaveValue('30');
      expect(screen.getByLabelText('Runs per ticket')).toHaveValue('10');
    });

    it('the Save limits bar sits outside the scrolling panel (BR-61)', () => {
      open();
      const scroll = screen.getByRole('region', { name: 'Limits' });
      const save = screen.getByRole('button', { name: 'Save limits' });
      expect(scroll.contains(save)).toBe(false);
      expect(panelOf()).toContainElement(save);
    });

    it('shows limit field errors on their inputs and disables Save limits while saving', () => {
      open({ savingLimits: true, limitsErrors: { timeoutMinutes: 'Max 55 minutes.' }, limitsError: 'Saving failed.' });
      const timeout = screen.getByLabelText('Run time limit');
      expect(timeout).toHaveAttribute('aria-invalid', 'true');
      expect(timeout).toHaveAccessibleDescription(expect.stringContaining('Max 55 minutes.'));
      expect(screen.getByRole('alert')).toHaveTextContent('Saving failed.');
      expect(screen.getByRole('button', { name: 'Save limits' })).toBeDisabled();
    });

    it('End idle runs after is editable and its value goes to onSaveLimits', async () => {
      const onSaveLimits = vi.fn();
      open({ onSaveLimits });
      const idle = screen.getByLabelText('End idle runs after');
      await userEvent.clear(idle);
      await userEvent.type(idle, '45');
      await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
      expect(onSaveLimits).toHaveBeenCalledWith(expect.objectContaining({ idleEndMinutes: 45 }));
    });

    it('Runs per ticket says 0 or empty means unlimited, and an empty field saves 0', async () => {
      const onSaveLimits = vi.fn();
      open({ onSaveLimits });
      const perTicket = screen.getByLabelText('Runs per ticket');
      expect(perTicket).toHaveAccessibleDescription(expect.stringContaining('0 or empty means unlimited'));
      await userEvent.clear(perTicket);
      await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
      expect(onSaveLimits).toHaveBeenCalledWith(expect.objectContaining({ maxRunsPerTicket: 0 }));
    });

    it('read-only: the fields are disabled and there is no Save limits', () => {
      open({ limitsReadOnly: true });
      expect(screen.getByLabelText('Run time limit')).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
    });

    const HELP =
      'How many times in a row a run resumes by itself after its pod is killed or the agent crashes. Typing in the terminal or pressing Resume starts the count again. 0 turns it off.';

    it('Automatic resumes is the last field, after Runs per ticket, with its help text', () => {
      open();
      const input = screen.getByRole('textbox', { name: 'Automatic resumes after a crash' });
      expect(input).toHaveValue('5');
      expect(input).toHaveAccessibleDescription(HELP);
      const perTicket = screen.getByLabelText('Runs per ticket');
      expect(perTicket.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(
        within(screen.getByRole('region', { name: 'Limits' }))
          .getAllByRole('textbox')
          .at(-1),
      ).toBe(input);
    });

    it('a refused save marks it invalid and shows the message under the help text', () => {
      open({
        limits: { ...limitsValues, autoResumeMax: 12 },
        limitsErrors: { autoResumeMax: 'Automatic resumes must be between 0 and 10' },
      });
      const input = screen.getByRole('textbox', { name: 'Automatic resumes after a crash' });
      expect(input).toHaveAttribute('aria-invalid', 'true');
      const ids = (input.getAttribute('aria-describedby') ?? '').split(' ');
      expect(document.getElementById(ids[0] ?? '')).toHaveTextContent(HELP);
      expect(document.getElementById(ids[1] ?? '')).toHaveTextContent('Automatic resumes must be between 0 and 10');
    });

    it('typing a number and Save limits sends it as autoResumeMax', async () => {
      const onSaveLimits = vi.fn();
      open({ onSaveLimits });
      const input = screen.getByRole('textbox', { name: 'Automatic resumes after a crash' });
      await userEvent.clear(input);
      await userEvent.type(input, '2');
      await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
      expect(onSaveLimits).toHaveBeenCalledWith(expect.objectContaining({ autoResumeMax: 2 }));
    });

    describe('runner size and capacity (#367)', () => {
      const GB = 1024;
      const capacity = (over: Partial<NonNullable<React.ComponentProps<typeof DeskAgent>['capacity']>> = {}) => ({
        summary: { figures: projectResourceFixtures.ready, state: 'ready' as const, onRetry: vi.fn() },
        runner: {
          value: { cpuMillicores: 4000, memoryMiB: 16 * GB },
          maximum: { cpuMillicores: 8000, memoryMiB: 32 * GB },
        },
        ...over,
      });

      it('shows the capacity the organization gave, the runner size and a read-only Runs at once', () => {
        open({ capacity: capacity() });
        const region = screen.getByRole('region', { name: 'Limits' });
        expect(within(region).getByText('Set by your organization')).toBeInTheDocument();
        expect(within(region).getByRole('meter', { name: /CPU/ })).toBeInTheDocument();
        expect(within(region).getByLabelText('CPU (cores)')).toHaveValue('4');
        expect(within(region).getByLabelText('Memory (GB)')).toHaveValue('16');
        const runs = within(region).getByLabelText('Runs at once');
        expect(runs.tagName).toBe('OUTPUT');
        expect(runs).toHaveTextContent('2');
        expect(
          within(region).getByText('Applies to new runs. Running runs keep their reservation.'),
        ).toBeInTheDocument();
      });

      it('has no editable Concurrent runs field any more', () => {
        open({ capacity: capacity() });
        expect(screen.queryByLabelText('Concurrent runs')).toBeNull();
      });

      it('Runs at once follows the typed runner size', async () => {
        open({ capacity: capacity() });
        const cpu = screen.getByLabelText('CPU (cores)');
        await userEvent.clear(cpu);
        await userEvent.type(cpu, '8');
        expect(screen.getByLabelText('Runs at once')).toHaveTextContent('1');
      });

      it('Save limits sends the typed runner size in millicores and MiB', async () => {
        const onSaveLimits = vi.fn();
        open({ capacity: capacity(), onSaveLimits });
        const memory = screen.getByLabelText('Memory (GB)');
        await userEvent.clear(memory);
        await userEvent.type(memory, '8');
        await userEvent.click(screen.getByRole('button', { name: 'Save limits' }));
        expect(onSaveLimits).toHaveBeenCalledWith(expect.objectContaining({ timeoutMinutes: 30 }), {
          cpuMillicores: 4000,
          memoryMiB: 8 * GB,
        });
      });

      it('Save limits is disabled while a runner size box holds text that is not a number', async () => {
        const onSaveLimits = vi.fn();
        open({ capacity: capacity(), onSaveLimits });
        const save = screen.getByRole('button', { name: 'Save limits' });
        expect(save).toBeEnabled();
        const cpu = screen.getByLabelText('CPU (cores)');
        await userEvent.clear(cpu);
        await userEvent.type(cpu, 'abc');
        expect(save).toBeDisabled();
        await userEvent.clear(cpu);
        await userEvent.type(cpu, '2');
        expect(save).toBeEnabled();
      });

      it('warns when the runner size is above the project maximum', () => {
        open({
          capacity: capacity({ runner: { ...capacity().runner, value: { cpuMillicores: 16000, memoryMiB: 16 * GB } } }),
        });
        expect(
          screen.getByText('Runner size is above the project maximum. New runs will fail until you lower it.'),
        ).toBeInTheDocument();
      });

      it('a refused runner size shows its field error and keeps the entry', () => {
        open({
          capacity: capacity({
            runner: {
              ...capacity().runner,
              errors: { cpu: "Runner size is larger than this project's maximum" },
            },
          }),
        });
        const cpu = screen.getByLabelText('CPU (cores)');
        expect(cpu).toHaveAttribute('aria-invalid', 'true');
        expect(cpu).toHaveAccessibleDescription(
          expect.stringContaining("Runner size is larger than this project's maximum"),
        );
      });

      it('no limits set: Runs at once is 0 with the hint and the summary says so', () => {
        open({
          capacity: capacity({
            summary: { figures: null, state: 'empty', onRetry: vi.fn() },
            runner: { ...capacity().runner, maximum: { cpuMillicores: 0, memoryMiB: 0 } },
          }),
        });
        expect(screen.getByLabelText('Runs at once')).toHaveTextContent('0');
        expect(screen.getAllByText(/No limits set yet/).length).toBeGreaterThan(0);
      });

      it('platform total not set: shows the warning banner', () => {
        open({
          capacity: capacity({ platformUnset: true, summary: { figures: null, state: 'unset', onRetry: vi.fn() } }),
        });
        expect(
          screen.getByText('Platform capacity is not set. Runs wait until the operator sets it.'),
        ).toBeInTheDocument();
      });

      it('platform total set: no warning banner', () => {
        open({ capacity: capacity() });
        expect(screen.queryByText(/Platform capacity is not set/)).toBeNull();
      });

      it('usage loading shows a busy card and the runner size stays', () => {
        open({ capacity: capacity({ summary: { figures: null, state: 'loading', onRetry: vi.fn() } }) });
        expect(screen.getByRole('group', { name: 'Loading resources' })).toHaveAttribute('aria-busy', 'true');
        expect(screen.getByLabelText('CPU (cores)')).toHaveValue('4');
      });

      it('usage error shows Retry and the runner size stays', async () => {
        const onRetry = vi.fn();
        open({ capacity: capacity({ summary: { figures: null, state: 'error', onRetry } }) });
        await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
        expect(onRetry).toHaveBeenCalledOnce();
        expect(screen.getByLabelText('CPU (cores)')).toHaveValue('4');
      });

      it('read-only: the runner size is not editable, the usage is shown, there is no Save limits', () => {
        open({ capacity: capacity(), limitsReadOnly: true });
        expect(screen.getByLabelText('CPU (cores)')).toHaveAttribute('readonly');
        expect(screen.getByLabelText('Memory (GB)')).toHaveAttribute('readonly');
        expect(screen.getByRole('meter', { name: /CPU/ })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save limits' })).toBeNull();
      });
    });
  });

  describe('Danger zone destination', () => {
    it('names the region Danger zone once and the card and button Delete project', () => {
      render(<DeskAgent {...base} tab="danger" onDeleteProject={vi.fn()} />);
      expect(screen.getByRole('heading', { level: 1, name: 'Danger zone' })).toBeInTheDocument();
      expect(screen.queryByRole('heading', { level: 2, name: 'Danger zone' })).toBeNull();
      const region = screen.getByRole('region', { name: 'Danger zone' });
      expect(within(region).getByText('Delete project', { selector: 'b' })).toBeInTheDocument();
      expect(within(region).getByRole('button', { name: 'Delete project' })).toBeInTheDocument();
    });

    it('Delete project asks to confirm before calling onDeleteProject', async () => {
      const onDeleteProject = vi.fn();
      render(<DeskAgent {...base} tab="danger" onDeleteProject={onDeleteProject} />);
      await userEvent.click(screen.getByRole('button', { name: 'Delete project' }));
      expect(onDeleteProject).not.toHaveBeenCalled();
      const dialog = screen.getByRole('dialog', { name: 'Delete project' });
      await userEvent.click(within(dialog).getByRole('button', { name: 'Delete project' }));
      expect(onDeleteProject).toHaveBeenCalledOnce();
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('a Danger zone address asked for without the right falls back to Repository and board', () => {
      render(<DeskAgent {...base} tab="danger" />);
      expect(screen.getByRole('heading', { level: 1, name: 'Repository and board' })).toBeInTheDocument();
      expect(screen.getAllByRole('heading', { name: 'Repository and board' })).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Delete project' })).toBeNull();
    });
  });
});

describe('Desk lists with pagination', () => {
  const pagination = (total: number): PaginationProps => ({
    page: 2,
    pageSize: 20,
    total,
    onPageChange: () => undefined,
    onPageSizeChange: () => undefined,
  });

  it('DeskRules pins the control in the scrolling list, between the last rule and the Guards (TC-29.2, BR-61)', () => {
    render(
      <DeskRules
        frame={deskFrame}
        rules={rules}
        skills={skillNames}
        maxRunsPerTicket={10}
        pagination={pagination(24)}
      />,
    );
    const lastRule = screen.getAllByText(rules[rules.length - 1].command)[0];
    const nav = screen.getByRole('navigation', { name: 'Pagination' });
    const guards = screen.getByRole('heading', { name: 'Guards on every rule' });
    const scroll = screen.getByRole('region', { name: 'Spawners list' });
    expect(scroll).toContainElement(lastRule);
    expect(scroll).toContainElement(guards);
    expect(lastRule.compareDocumentPosition(guards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(scroll).toContainElement(nav);
    expect(lastRule.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(nav.compareDocumentPosition(guards) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('DeskRules with no spawners shows No spawners yet and no control', () => {
    render(
      <DeskRules frame={deskFrame} rules={[]} skills={skillNames} maxRunsPerTicket={10} pagination={pagination(0)} />,
    );
    expect(screen.getByRole('heading', { level: 2, name: 'No spawners yet' })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
  });

  it('DeskSkills puts the control under the list and keeps the active skill in the editor when it is not in the list', () => {
    const active = { ...skills[0], name: 'not-on-this-page', path: '.claude/skills/not-on-this-page/SKILL.md' };
    render(<DeskSkills frame={deskFrame} skills={skills.slice(1)} active={active} pagination={pagination(22)} />);
    expect(screen.getByRole('heading', { level: 2, name: 'not-on-this-page' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Pagination' })).toBeInTheDocument();
  });

  it('DeskSkills with no skills shows No skills yet and no control', () => {
    render(<DeskSkills frame={deskFrame} skills={[]} pagination={pagination(0)} />);
    expect(screen.getByRole('heading', { name: /No skills yet/ })).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Pagination' })).toBeNull();
  });
});

describe('DeskSkills in the shell', () => {
  const menu = 'Project menu';
  const inShell = (ui: ReactElement) =>
    render(
      <ProjectShellFrame page="skills" fill>
        {ui}
      </ProjectShellFrame>,
    );
  const warning = { title: 'Workspace setup needs attention', detail: 'The last test failed.', href: '#setup' };

  it('draws one main with the h1 Skills, the folder line and New skill in the header', () => {
    inShell(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" folders={['.claude/skills']} />);
    const main = expectShellOwnedPage('Skills', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('.claude/skills/ on main')).toBeInTheDocument();
    expect(within(headerActions(main)).getByRole('button', { name: 'New skill' })).toBeInTheDocument();
    expect(within(main).getByRole('heading', { level: 2, name: 'code-build' })).toBeInTheDocument();
  });

  it('joins several skill folders with "or" in the header line', () => {
    inShell(
      <DeskSkills
        frame={deskFrame}
        skills={skills}
        activeName="code-build"
        folders={['.claude/skills', '.agent/skills']}
      />,
    );
    expectShellOwnedPage('Skills', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('.claude/skills/ or .agent/skills/ on main')).toBeInTheDocument();
  });

  it('has no History control without a file URL and, empty, no second New skill button', () => {
    const { unmount } = inShell(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.queryByRole('link', { name: 'History' })).toBeNull();
    unmount();
    inShell(<DeskSkills frame={deskFrame} skills={[]} />);
    expect(screen.getAllByRole('button', { name: 'New skill' })).toHaveLength(1);
  });

  it('the setup warning follows the h1', () => {
    inShell(<DeskSkills frame={{ ...deskFrame, warning }} skills={skills} activeName="code-build" />);
    expectShellOwnedPage('Skills', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText('Workspace setup needs attention')).toBeInTheDocument();
  });

  it('outside the shell History is absent until the repository file is known', () => {
    render(<DeskSkills frame={deskFrame} skills={skills} activeName="code-build" />);
    expect(screen.queryByRole('link', { name: 'History' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'History' })).toBeNull();
  });
});

describe('DeskAgent and DeskRules in the shell', () => {
  const warning = { title: 'Workspace setup needs attention', detail: 'The last test failed.', href: '#setup' };
  const warned = { ...deskFrame, warning };
  const agentInShell = (props: Partial<React.ComponentProps<typeof DeskAgent>> = {}) =>
    render(
      <ProjectShellFrame page="agents" fill>
        <DeskAgent {...base} {...props} />
      </ProjectShellFrame>,
    );
  const rulesInShell = (props: Partial<React.ComponentProps<typeof DeskRules>> = {}) =>
    render(
      <ProjectShellFrame page="rules" fill>
        <DeskRules frame={deskFrame} rules={rules} skills={skillNames} maxRunsPerTicket={10} {...props} />
      </ProjectShellFrame>,
    );
  const menu = 'Project menu';
  const column = () => screen.getByRole('heading', { level: 1 }).closest('header')!.parentElement!;
  const actionRow = () =>
    screen.getByRole('region', { name: 'Repository connection' }).querySelector('[class*="deskActions"]');
  const titles = { github: 'Repository and board', limits: 'Limits', danger: 'Danger zone' };

  it.each(['github', 'limits', 'danger'] as const)(
    'the %s destination has one h1, no tab strip, and the setup warning first in the panel',
    (tab) => {
      agentInShell({ tab, frame: warned, onDeleteProject: vi.fn() });
      const main = expectShellOwnedPage(titles[tab], { menu });
      const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
      expect(within(header).queryByText(warning.title)).toBeNull();
      expect(screen.queryByRole('tablist')).toBeNull();
      const panel = header.nextElementSibling as HTMLElement;
      const scroll = within(panel).getAllByRole('region', {
        name: /^(Repository connection|Limits|Danger zone)$/,
      })[0]!;
      expect(scroll.contains(header)).toBe(false);
      expect(scroll.firstElementChild).toContainElement(screen.getByText(warning.title));
      expect(within(main).getAllByText(warning.title)).toHaveLength(1);
    },
  );

  it('a project admin sees no Danger zone panel, and a Danger address falls back to Repository and board', () => {
    agentInShell({ tab: 'danger' });
    expect(screen.getByRole('heading', { level: 1, name: 'Repository and board' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { level: 2, name: 'Danger zone' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete project' })).toBeNull();
    expect(screen.getAllByRole('heading', { name: 'Repository and board' })).toHaveLength(1);
  });

  it('BR-44: the GitHub tab has no Send test ping, Manage installation or empty action row', () => {
    agentInShell({ tab: 'github' });
    expect(screen.getByText('Trigger mode')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send test ping' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Manage installation/ })).toBeNull();
    expect(actionRow()).toBeNull();
  });

  it('BR-44: polling keeps Check now', () => {
    agentInShell({ tab: 'github', connection: connections.pollingRevoked });
    expect(screen.getByRole('button', { name: 'Check now' })).toBeInTheDocument();
  });

  it('BR-44: webhooks have no button and no action row outside the shell either', () => {
    render(<DeskAgent {...base} tab="github" />);
    expect(screen.queryByRole('button', { name: 'Send test ping' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Manage installation/ })).toBeNull();
    expect(actionRow()).toBeNull();
  });

  it('Spawners: one h1 with the help line and New spawner in the header, the warning first in the scroll area', () => {
    rulesInShell({ frame: warned });
    const main = expectShellOwnedPage('Spawners', { menu });
    const header = screen.getByRole('heading', { level: 1 }).closest('header')!;
    expect(within(header).getByText(/A spawner starts runs: when a command is posted on a ticket/)).toBeInTheDocument();
    expect(within(headerActions(main)).getByRole('button', { name: 'New spawner' })).toBeInTheDocument();
    expect(within(header).queryByText(warning.title)).toBeNull();
    const scroll = screen.getByRole('region', { name: 'Spawners list' });
    expect(scroll.firstElementChild).toContainElement(screen.getByText(warning.title));
    expect(within(main).getAllByText(warning.title)).toHaveLength(1);
  });

  it('Spawners: empty has one New spawner button, and an open pane is beside the column', () => {
    const { unmount } = rulesInShell({ rules: [] });
    expect(screen.getAllByRole('button', { name: 'New spawner' })).toHaveLength(1);
    unmount();
    rulesInShell({ editingId: rules[0]!.id });
    const side = within(screen.getByRole('main')).getByRole('complementary');
    expect(column().contains(side)).toBe(false);
  });
});

describe('DeskRules More menu while the page settles', () => {
  it('keeps the open menu and its Delete item when the rows re-render with late data', async () => {
    const onDelete = vi.fn();
    const { rerender } = render(
      <DeskRules
        frame={deskFrame}
        rules={scheduledRules}
        skills={skillNames}
        maxRunsPerTicket={10}
        onDelete={onDelete}
      />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'More actions for Weekly wiki update' }));
    const del = within(screen.getByRole('dialog', { name: 'Actions for Weekly wiki update' })).getByRole('button', {
      name: 'Delete',
    });
    const later = scheduledRules.map((r) => ({ ...r, stats: 'later', warning: 'late warning' }));
    rerender(
      <DeskRules
        frame={deskFrame}
        rules={later}
        skills={skillNames}
        maxRunsPerTicket={10}
        onDelete={onDelete}
        onRunNow={vi.fn()}
        runNowPendingId="s9"
      />,
    );
    const after = within(screen.getByRole('dialog', { name: 'Actions for Weekly wiki update' })).getByRole('button', {
      name: 'Delete',
    });
    expect(after).toBe(del);
    expect(del.isConnected).toBe(true);
  });
});
