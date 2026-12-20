import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Stepper } from './Stepper';
import { SetupLayout } from './SetupLayout';
import { RuleSentence, scheduleWords, type RuleDraft } from './RuleSentence';
import { RuleEnabledSwitch, RuleForm } from './RuleForm';
import { toModelList } from './ModelPicker';
import { agentModelsFixtures } from '@/mocks/dto/agentModels';
import { pausedRules, ruleAgentOptions, scheduledRules } from '@/mocks';
import { RuleRow } from './RuleRow';
import { GuardsCard } from './GuardsCard';
import { SkillList } from './SkillList';
import { CommitBar } from './CommitBar';
import { CommitSummary } from './CommitSummary';
import { CodeBlock } from './CodeBlock';
import { SettingsSection } from './SettingsSection';
import { DangerZone } from './DangerZone';
import { ConfirmDeleteDialog } from './ConfirmDeleteDialog';
import { SidePane } from './SidePane';
import { SurfaceCard } from './SurfaceCard';

const rule: RuleDraft = {
  command: 'code-build',
  target: 'issue',
  labels: ['user-story'],
  skill: 'code-build',
  agentId: 'agent-claude',
  agentLabel: 'Claude',
  enabled: true,
};

describe('Stepper', () => {
  const steps = [
    { label: 'Add skills', detail: 'harbor-labs/invoicer-api' },
    { label: 'Add first rule', optional: true },
    { label: 'Ready' },
  ];
  it('marks exactly one step current and step 0 done without a digit', () => {
    render(<Stepper steps={steps} current={1} />);
    const items = within(screen.getByRole('list')).getAllByRole('listitem');
    expect(items).toHaveLength(3);
    expect(items.filter((i) => i.getAttribute('aria-current') === 'step')).toHaveLength(1);
    expect(items[1]).toHaveAttribute('aria-current', 'step');
    expect(items[0].textContent).not.toMatch(/^\d/);
    expect(items[0].querySelector('svg')).not.toBeNull();
    expect(items[0]).toHaveTextContent('harbor-labs/invoicer-api');
    expect(items[1]).toHaveTextContent('optional');
    expect(items[2]).toHaveTextContent('3');
    expect(items[2]).not.toHaveAttribute('aria-current');
  });
  it('no step is current when current is past the end', () => {
    render(<Stepper steps={steps} current={3} />);
    expect(document.querySelector('[aria-current]')).toBeNull();
  });
});

describe('RuleSentence', () => {
  it('slots variant reads the full sentence', () => {
    const { container } = render(<RuleSentence rule={rule} variant="slots" />);
    expect(container.textContent).toBe(
      'When /code-build is posted on an issue labelled user-story, run skill code-build with agent Claude.',
    );
  });
  it('shows the rule model after the agent name (issue #294)', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, model: 'sonnet_5_5' }} variant="slots" />);
    expect(container.textContent).toContain('with agent Claude(sonnet_5_5).');
  });
  it('plain variant shows the rule model after the agent name (issue #294)', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, model: 'sonnet_5_5' }} variant="plain" />);
    expect(container.textContent).toContain('with Claude(sonnet_5_5)');
  });
  it('shows no model suffix when the rule follows the default model', () => {
    for (const model of [undefined, null, '']) {
      const { container } = render(<RuleSentence rule={{ ...rule, model }} variant="slots" />);
      expect(container.textContent).toContain('with agent Claude.');
    }
  });
  it('pr with no labels omits the label clause', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, target: 'pr', labels: [] }} variant="slots" />);
    expect(container.textContent).toContain('on a pull request, run skill');
    expect(container.textContent).not.toContain('labelled');
  });
  it('any target wording', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, target: 'any', labels: [] }} variant="slots" />);
    expect(container.textContent).toContain('on an issue or pull request, run skill');
  });
  it('multiple labels are joined', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, labels: ['a', 'b'] }} variant="slots" />);
    expect(container.textContent).toContain('labelled a, b,');
  });
  it('plain variant', () => {
    const { container } = render(<RuleSentence rule={rule} variant="plain" />);
    expect(container.textContent).toBe(
      'When /code-build is posted on an issue labelled user-story, run skill code-build with Claude',
    );
    const pr = render(<RuleSentence rule={{ ...rule, target: 'pr', labels: [] }} variant="plain" />);
    expect(pr.container.textContent).toBe(
      'When /code-build is posted on a pull request, run skill code-build with Claude',
    );
  });
  it('slots variant ends with "on runner <name>" when the rule names a runner (BR-31)', () => {
    const { container } = render(
      <RuleSentence rule={{ ...rule, runnerId: 'r1', runnerLabel: 'Large build' }} variant="slots" />,
    );
    expect(container.textContent).toBe(
      'When /code-build is posted on an issue labelled user-story, run skill code-build with agent Claude on runner Large build.',
    );
  });
  it('slots variant ends with "on the project default runner" when runnerId is null (BR-31)', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, runnerId: null }} variant="slots" />);
    expect(container.textContent).toContain('with agent Claude on the project default runner.');
  });
  it('slots variant has no runner clause when the draft has no runnerId (BR-31)', () => {
    const { container } = render(<RuleSentence rule={rule} variant="slots" />);
    expect(container.textContent).not.toContain('runner');
  });
  it('plain variant names the project default agent for a skill spawner (TC-21.2)', () => {
    const { container } = render(<RuleSentence rule={{ ...rule, agentId: null }} variant="plain" />);
    expect(container.textContent).toContain('run skill code-build with the project default agent');
  });
});

describe('RuleForm', () => {
  const props = { value: rule, skills: ['code-build', 'code-review'], agents: ruleAgentOptions };
  it('changing posted-on calls onChange with target pr', async () => {
    const onChange = vi.fn();
    render(<RuleForm {...props} onChange={onChange} />);
    expect(screen.getByRole('radiogroup', { name: 'Posted on' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Pull request' }));
    expect(onChange).toHaveBeenCalledWith({ ...rule, target: 'pr' });
  });
  it('labelled controls, help text and live preview', async () => {
    const onChange = vi.fn();
    render(<RuleForm {...props} onChange={onChange} />);
    expect(screen.getByLabelText('Command')).toHaveValue('code-build');
    expect(screen.getByLabelText('Command')).toHaveAccessibleDescription(/First line of the comment/);
    expect(screen.getByLabelText('Run skill')).toHaveValue('code-build');
    expect(screen.getByLabelText('With agent')).not.toBeDisabled();
    // The On/Off switch lives in the pane header, not in the form (BR-4).
    expect(screen.queryByRole('switch', { name: 'Enabled' })).toBeNull();
    await userEvent.type(screen.getByLabelText('Command'), 'x');
    expect(onChange).toHaveBeenLastCalledWith({ ...rule, command: 'code-buildx' });
  });
  it('the header switch reads On or Off and reports the change (BR-4)', async () => {
    const onChange = vi.fn();
    render(<RuleEnabledSwitch checked onChange={onChange} />);
    expect(screen.getByRole('switch', { name: 'Enabled' })).toBeChecked();
    expect(screen.getByText('On')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('switch', { name: 'Enabled' }));
    expect(onChange).toHaveBeenLastCalledWith(false);
  });
  it('label add and remove, skill and agent select', async () => {
    const onChange = vi.fn();
    render(<RuleForm {...props} onChange={onChange} />);
    await userEvent.type(screen.getByLabelText('Only if the ticket has all labels'), 'bug{Enter}');
    expect(onChange).toHaveBeenLastCalledWith({ ...rule, labels: ['user-story', 'bug'] });
    await userEvent.click(screen.getByRole('button', { name: /Remove label user-story/ }));
    expect(onChange).toHaveBeenLastCalledWith({ ...rule, labels: [] });
    await userEvent.selectOptions(screen.getByLabelText('Run skill'), 'code-review');
    expect(onChange).toHaveBeenLastCalledWith({ ...rule, skill: 'code-review' });
  });
  it('agentLocked disables the agent select', () => {
    render(<RuleForm {...props} agentLocked onChange={() => {}} />);
    expect(screen.getByLabelText('With agent')).toBeDisabled();
  });
});

describe('RuleForm Model field', () => {
  const list = toModelList({ status: 'success', data: agentModelsFixtures.live }, null);
  const props = {
    value: rule,
    skills: ['code-build'],
    agents: ruleAgentOptions,
    modelField: { list, help: 'Default model help' },
    onChange: () => {},
  };
  it('the Model field lists Default model, the models, then Other model…', () => {
    render(<RuleForm {...props} />);
    const select = screen.getByRole('combobox', { name: 'Model' });
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual([
      'Default model',
      'claude-opus-4-5-20251101',
      'claude-sonnet-4-5-20250929',
      'claude-haiku-4-5-20251001',
      'claude-opus-4-1-20250805',
      'Other model…',
    ]);
    expect(select).toHaveDisplayValue('Default model');
    expect(screen.getByText('Default model help')).toBeInTheDocument();
  });
  it('picking a model sets rule.model and Default model sets null', async () => {
    const onChange = vi.fn();
    render(<RuleForm {...props} value={{ ...rule, model: 'claude-haiku-4-5-20251001' }} onChange={onChange} />);
    const select = screen.getByRole('combobox', { name: 'Model' });
    expect(select).toHaveDisplayValue('claude-haiku-4-5-20251001');
    await userEvent.selectOptions(select, 'Default model');
    expect(onChange).toHaveBeenLastCalledWith({ ...rule, model: null });
  });
  it('a rule model outside the list shows under Other model…', () => {
    render(<RuleForm {...props} value={{ ...rule, model: 'sonnet' }} />);
    expect(screen.getByRole('combobox', { name: 'Model' })).toHaveDisplayValue('Other model…');
    expect(screen.getByRole('textbox', { name: 'Model name' })).toHaveValue('sonnet');
  });
  it('a /model error marks the Model field', () => {
    render(<RuleForm {...props} errors={{ model: 'Bad model' }} />);
    expect(screen.getByRole('combobox', { name: 'Model' })).toBeInvalid();
    expect(screen.getByText('Bad model')).toBeInTheDocument();
  });
  it('without modelField there is no Model field', () => {
    render(<RuleForm {...props} modelField={undefined} />);
    expect(screen.queryByRole('combobox', { name: 'Model' })).toBeNull();
  });
});

describe('RuleRow', () => {
  const row = { ...rule, id: 'r1' };
  it('toggle calls onToggle(false) for an enabled rule, true for disabled', async () => {
    const onToggle = vi.fn();
    const { rerender } = render(<RuleRow rule={row} stats="14 runs this week, last 14:15" onToggle={onToggle} />);
    const sw = screen.getByRole('switch', { name: 'Enable spawner /code-build' });
    expect(sw).toBeChecked();
    await userEvent.click(sw);
    expect(onToggle).toHaveBeenLastCalledWith(false);
    rerender(<RuleRow rule={{ ...row, enabled: false }} stats="Turned off 3 Nov" onToggle={onToggle} />);
    await userEvent.click(screen.getByRole('switch', { name: 'Enable spawner /code-build' }));
    expect(onToggle).toHaveBeenLastCalledWith(true);
  });
  it('shows stats, warning text and a More button', () => {
    render(
      <RuleRow
        rule={row}
        stats="Never ran"
        warning="Skill docs-update is not in .claude/skills/ on main."
        onToggle={() => {}}
      />,
    );
    expect(screen.getByText('Never ran')).toBeInTheDocument();
    expect(screen.getByText(/Skill docs-update is not in/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'More actions for /code-build' })).toBeInTheDocument();
  });
  it('More opens a menu with Edit and Delete that call onSelect and onDelete, then closes', async () => {
    const onSelect = vi.fn();
    const onDelete = vi.fn();
    render(<RuleRow rule={row} stats="x" onToggle={() => {}} onSelect={onSelect} onDelete={onDelete} />);
    const more = screen.getByRole('button', { name: 'More actions for /code-build' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(more);
    const menu = screen.getByRole('dialog', { name: 'Actions for /code-build' });
    await userEvent.click(within(menu).getByRole('button', { name: 'Edit' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(more);
    await userEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('the menu closes on Escape and on a press outside it', async () => {
    render(<RuleRow rule={row} stats="x" onToggle={() => {}} onSelect={() => {}} onDelete={() => {}} />);
    const more = screen.getByRole('button', { name: 'More actions for /code-build' });
    await userEvent.click(more);
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(more);
    await userEvent.click(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('names a scheduled spawner in the toggle, the edit button and the kind text (BR-4)', () => {
    const sched = scheduledRules[0]!;
    render(<RuleRow rule={sched} stats={sched.stats} onToggle={() => {}} onSelect={() => {}} />);
    expect(screen.getByRole('switch', { name: `Enable spawner ${sched.name}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Edit spawner ${sched.name}` })).toBeInTheDocument();
    expect(screen.getByText('Scheduled')).toHaveClass('sr-only');
  });

  it('labels an unnamed scheduled spawner with its schedule words, never blank', () => {
    const sched = { ...scheduledRules[0]!, name: '' };
    render(<RuleRow rule={sched} stats={sched.stats} onToggle={() => {}} onSelect={() => {}} />);
    const words = scheduleWords(sched.schedule!);
    expect(screen.getByRole('switch', { name: `Enable spawner ${words}` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Edit spawner ${words}` })).toBeInTheDocument();
  });
  it('says By command for a command spawner', () => {
    render(<RuleRow rule={row} stats="x" onToggle={() => {}} />);
    expect(screen.getByText('By command')).toHaveClass('sr-only');
  });
  it('shows the Paused reason and "Next run: none while paused"', () => {
    const p = pausedRules[0]!;
    render(<RuleRow rule={p} stats={p.stats} paused={p.paused} onToggle={() => {}} />);
    expect(screen.getByText(`Paused: ${p.paused}`)).toBeInTheDocument();
    expect(screen.getByText('Next run: none while paused')).toBeInTheDocument();
  });
  it('disables Run now with the reason while Paused, and runs it otherwise', async () => {
    const onRunNow = vi.fn();
    const p = pausedRules[0]!;
    const { rerender } = render(
      <RuleRow rule={p} stats={p.stats} paused={p.paused} onToggle={() => {}} onRunNow={onRunNow} />,
    );
    await userEvent.click(screen.getByRole('button', { name: `More actions for ${p.name}` }));
    const runNow = screen.getByRole('button', { name: 'Run now' });
    expect(runNow).toBeDisabled();
    expect(runNow).toHaveAccessibleDescription(p.paused);
    await userEvent.click(runNow);
    expect(onRunNow).not.toHaveBeenCalled();
    rerender(<RuleRow rule={p} stats="x" onToggle={() => {}} onRunNow={onRunNow} />);
    await userEvent.click(screen.getByRole('button', { name: 'Run now' }));
    expect(onRunNow).toHaveBeenCalledTimes(1);
  });
  it('More is disabled when the row has no action to offer', () => {
    render(<RuleRow rule={row} stats="x" onToggle={() => {}} />);
    expect(screen.getByRole('button', { name: 'More actions for /code-build' })).toBeDisabled();
  });
  it('selected row marks aria-current and onSelect fires', async () => {
    const onSelect = vi.fn();
    const { container } = render(<RuleRow rule={row} stats="x" selected onSelect={onSelect} onToggle={() => {}} />);
    expect(container.querySelector('[aria-current="true"]')).not.toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Edit spawner /code-build' }));
    expect(onSelect).toHaveBeenCalled();
  });
});

describe('RuleRow runner chip', () => {
  const row = { ...rule, id: 'r1' };
  it('shows the runner name chip whenever runnerId is set, also for the current default (BR-33)', () => {
    render(<RuleRow rule={{ ...row, runnerId: 'r-default', runnerLabel: 'Default' }} stats="x" onToggle={() => {}} />);
    expect(screen.getByText('Runner', { exact: false, selector: '.sr-only' })).toBeInTheDocument();
    expect(screen.getByText('Default')).toBeInTheDocument();
  });
  it('shows no runner chip when the spawner follows the project default (BR-33)', () => {
    render(<RuleRow rule={{ ...row, runnerId: null }} stats="x" onToggle={() => {}} />);
    expect(screen.queryByText('Runner', { exact: false, selector: '.sr-only' })).not.toBeInTheDocument();
  });
  it('shows no runner chip when the draft has no runner (BR-53)', () => {
    render(<RuleRow rule={row} stats="x" onToggle={() => {}} />);
    expect(screen.queryByText('Runner', { exact: false, selector: '.sr-only' })).not.toBeInTheDocument();
  });
});

describe('GuardsCard', () => {
  it('shows the max runs and links', () => {
    render(<GuardsCard maxRunsPerTicket={10} changeHref="/agent" ignoredHref="/ignored" />);
    expect(screen.getByRole('heading', { name: 'Guards on every rule' })).toBeInTheDocument();
    expect(screen.getByText('10')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Change' })).toHaveAttribute('href', '/agent');
    expect(screen.getByRole('link', { name: 'Runs, Ignored' })).toHaveAttribute('href', '/ignored');
    expect(screen.getAllByRole('listitem')).toHaveLength(4);
  });

  it('TC-72.3: without a change link there is no Change link and Runs, Ignored stays a link', () => {
    render(<GuardsCard maxRunsPerTicket={10} ignoredHref="/runs?filter=ignored" />);
    expect(screen.queryByRole('link', { name: 'Change' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Runs, Ignored' })).toHaveAttribute('href', '/runs?filter=ignored');
  });

  it('says unlimited, not "at most 0", when the limit is 0', () => {
    render(<GuardsCard maxRunsPerTicket={0} changeHref="/agent" />);
    expect(screen.getByText('unlimited')).toBeInTheDocument();
    expect(screen.queryByText(/at most/)).not.toBeInTheDocument();
  });
});

describe('SkillList', () => {
  const skills = [
    { name: 'code-build', description: 'Implement.', ruleSummary: '2 rules' },
    { name: 'qa-e2e', description: 'QA.', ruleSummary: '1 rule, off' },
  ];
  it('active item has aria-current page, others none', () => {
    render(<SkillList skills={skills} activeName="code-build" branch="main" />);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(2);
    expect(links[0]).toHaveAttribute('aria-current', 'page');
    expect(links[1]).not.toHaveAttribute('aria-current');
    expect(screen.getByText('Skill folders on main')).toBeInTheDocument();
    expect(screen.queryByText(/claude\/skills/)).toBeNull();
    expect(screen.getByText('1 rule, off')).toBeInTheDocument();
  });
  it('names every folder searched, in order', () => {
    render(<SkillList skills={skills} branch="main" folders={['.opencode/skills', '.agents/skills']} />);
    expect(screen.getByText('.opencode/skills/, .agents/skills/ on main')).toBeInTheDocument();
  });
  it('New skill calls onNew; empty list renders no list items', async () => {
    const onNew = vi.fn();
    render(<SkillList skills={[]} branch="main" onNew={onNew} />);
    await userEvent.click(screen.getByRole('button', { name: 'New skill' }));
    expect(onNew).toHaveBeenCalled();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });
  it('hideHeader draws neither the Skills heading, the New skill button nor the folder line', () => {
    render(<SkillList skills={skills} branch="main" hideHeader />);
    expect(screen.queryByRole('heading', { name: 'Skills' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'New skill' })).toBeNull();
    expect(screen.queryByText(/on main/)).toBeNull();
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });
  it('draws the footer under the list, outside the Skills navigation landmark', () => {
    render(<SkillList skills={skills} branch="main" footer={<p>Footer text</p>} />);
    const footer = screen.getByText('Footer text');
    const nav = screen.getByRole('navigation', { name: 'Skills' });
    expect(nav).not.toContainElement(footer);
    expect(screen.getByRole('list').compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('SkillList header stays in view', () => {
  // jsdom does no layout, so read the stylesheet: the "Skills" header and the path line must sit outside the scrolling
  // area, and only the list of skills scrolls under them. Layout is proven by e2e/mock/skills-layout.spec.ts.
  const css = readFileSync(resolve(__dirname, 'Composites.module.css'), 'utf8');
  const rule = (name: string) => {
    const body = new RegExp(`^\\.${name} \\{([^}]*)\\}`, 'm').exec(css)?.[1];
    if (body === undefined) throw new Error(`no .${name} rule`);
    return body;
  };
  it('the column does not scroll as a whole, so its header cannot scroll away', () => {
    expect(rule('skills')).not.toMatch(/overflow-y:\s*(auto|scroll)/);
  });
  it('the skill list scrolls inside the column', () => {
    const items = rule('skillItems');
    expect(items).toMatch(/overflow-y:\s*auto/);
    expect(items).toMatch(/min-height:\s*0/);
  });
});

describe('CommitBar', () => {
  const base = { message: 'msg', branch: 'main', note: 'Commits as agent-desk[bot].' };
  it('disables Commit when not dirty and enables when dirty', async () => {
    const onCommit = vi.fn();
    const { rerender } = render(<CommitBar {...base} dirty={false} onCommit={onCommit} />);
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeDisabled();
    rerender(<CommitBar {...base} dirty onCommit={onCommit} />);
    await userEvent.click(screen.getByRole('button', { name: 'Submit changes' }));
    expect(onCommit).toHaveBeenCalled();
  });
  it('message edit, discard, branch and note', async () => {
    const onMessageChange = vi.fn();
    const onDiscard = vi.fn();
    render(<CommitBar {...base} dirty onMessageChange={onMessageChange} onDiscard={onDiscard} />);
    await userEvent.type(screen.getByLabelText('Commit message'), '!');
    expect(onMessageChange).toHaveBeenLastCalledWith('msg!');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onDiscard).toHaveBeenCalled();
    expect(screen.getByText('default branch')).toBeInTheDocument();
    expect(screen.getByText(base.note)).toBeInTheDocument();
  });
  it('names the target branch and the neutral Submit changes action', () => {
    render(<CommitBar {...base} branch="develop" dirty />);
    expect(screen.getByText('Target')).toBeInTheDocument();
    expect(screen.getByText('develop')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeEnabled();
    expect(screen.queryByText(/pull request|merge request/i)).toBeNull();
  });
  it('pending shows Submitting…, disables the action and ignores clicks', async () => {
    const onCommit = vi.fn();
    render(<CommitBar {...base} dirty pending onCommit={onCommit} />);
    const btn = screen.getByRole('button', { name: 'Submitting…' });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute('aria-busy', 'true');
    await userEvent.click(btn);
    expect(onCommit).not.toHaveBeenCalled();
  });
  it('without a known branch it says Default branch', () => {
    render(<CommitBar {...base} branch={null} dirty />);
    expect(screen.getByText('Default branch')).toBeInTheDocument();
  });
});

describe('ConfirmDeleteDialog pending', () => {
  it('shows Submitting… and disables the confirm while the request runs', async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDeleteDialog
        open
        pending
        name="code-e2e"
        path="p"
        branch="main"
        defaultMessage="m"
        onClose={() => {}}
        onConfirm={onConfirm}
      />,
    );
    await userEvent.type(screen.getByLabelText(/Type code-e2e to confirm/), 'code-e2e');
    const btn = screen.getByRole('button', { name: 'Submitting…' });
    expect(btn).toBeDisabled();
    await userEvent.click(btn);
    expect(onConfirm).not.toHaveBeenCalled();
  });
});

describe('CommitSummary', () => {
  it('lists the files and message', () => {
    render(
      <CommitSummary
        branch="main"
        author="agent-desk[bot]"
        message="Add skills"
        files={['.claude/skills/a/SKILL.md', '.claude/skills/b/SKILL.md']}
      />,
    );
    expect(screen.getByText(/One commit to/)).toHaveTextContent('One commit to main as agent-desk[bot]');
    expect(screen.getByLabelText('Commit message')).toHaveValue('Add skills');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });
});

describe('CodeBlock', () => {
  it('Copy calls onCopy and the code is shown', async () => {
    const onCopy = vi.fn();
    render(<CodeBlock caption="Comment on an issue" code="/code-build" onCopy={onCopy} />);
    expect(screen.getByText('/code-build').tagName).toBe('PRE');
    await userEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(onCopy).toHaveBeenCalled();
  });
});

describe('SettingsSection / DangerZone / SidePane / SurfaceCard / SetupLayout', () => {
  it('SettingsSection renders heading, description and content', () => {
    render(
      <SettingsSection title="Limits" description="Guards.">
        <p>body</p>
      </SettingsSection>,
    );
    expect(screen.getByRole('heading', { name: 'Limits' })).toBeInTheDocument();
    expect(screen.getByText('Guards.')).toBeInTheDocument();
    expect(screen.getByText('body')).toBeInTheDocument();
  });
  it('DangerZone action fires', async () => {
    const onAction = vi.fn();
    render(
      <DangerZone title="Delete project" body="Removes rules." actionLabel="Delete project" onAction={onAction} />,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Delete project' }));
    expect(onAction).toHaveBeenCalled();
  });
  it('SidePane is a labelled complementary region and Close fires', async () => {
    const onClose = vi.fn();
    render(
      <SidePane title="Edit rule" onClose={onClose} footer={<span>foot</span>}>
        <p>x</p>
      </SidePane>,
    );
    const pane = screen.getByRole('complementary', { name: 'Edit rule' });
    expect(within(pane).getByText('foot')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });
  it('SurfaceCard shows children and caption', () => {
    render(
      <SurfaceCard caption="Browser tab: title prefix.">
        <span>mock</span>
      </SurfaceCard>,
    );
    expect(screen.getByText('mock')).toBeInTheDocument();
    expect(screen.getByText('Browser tab: title prefix.')).toBeInTheDocument();
  });
  it('SurfaceCard without a caption renders the children and no figcaption', () => {
    const { container } = render(
      <SurfaceCard>
        <span>mock</span>
      </SurfaceCard>,
    );
    expect(screen.getByText('mock')).toBeInTheDocument();
    expect(container.querySelector('figcaption')).toBeNull();
  });
  it('SetupLayout composes the stepper, heading and footer', () => {
    render(
      <SetupLayout
        projectName="invoicer-api"
        steps={[{ label: 'One' }, { label: 'Add agent' }, { label: 'Three' }, { label: 'Four' }]}
        current={1}
        stepLabel="Step 2 of 4"
        title="Add your agent"
        intro={<>Intro text</>}
        aside={<p>aside</p>}
        footer={{ back: '/s1', skip: '/s3', next: { label: 'Continue', href: '/s3' } }}
      >
        <p>content</p>
      </SetupLayout>,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Add your agent' })).toBeInTheDocument();
    expect(screen.getByText('Step 2 of 4')).toBeInTheDocument();
    expect(screen.getByText('invoicer-api')).toBeInTheDocument();
    expect(screen.getByText(/Progress is saved/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/s1');
    expect(screen.getByRole('link', { name: 'Skip' })).toHaveAttribute('href', '/s3');
    expect(screen.getByRole('link', { name: 'Continue' })).toHaveAttribute('href', '/s3');
    expect(screen.getByText('aside')).toBeInTheDocument();
    expect(document.querySelector('[aria-current="step"]')).toHaveTextContent('Add agent');
  });
  it('SetupLayout offers a second button before next and a note under the footer', async () => {
    const also = vi.fn();
    render(
      <SetupLayout
        projectName="invoicer-api"
        steps={[{ label: 'One' }, { label: 'Two' }]}
        current={1}
        title="T"
        footer={{
          back: '/s1',
          also: { label: 'Continue anyway', onClick: also },
          note: 'Not ready yet? You can leave setup and come back; the project keeps your progress.',
          next: { label: 'Continue', onClick: () => undefined },
        }}
      >
        <p>content</p>
      </SetupLayout>,
    );
    const buttons = screen.getAllByRole('button').map((b) => b.textContent);
    expect(buttons.indexOf('Continue anyway')).toBeLessThan(buttons.indexOf('Continue'));
    await userEvent.click(screen.getByRole('button', { name: 'Continue anyway' }));
    expect(also).toHaveBeenCalledOnce();
    expect(screen.getByText(/Not ready yet\?/)).toBeInTheDocument();
  });
  it('SetupLayout without back/skip renders only next', () => {
    render(
      <SetupLayout
        projectName="p"
        steps={[{ label: 'One' }]}
        current={0}
        stepLabel="Step 1 of 1"
        title="T"
        intro="i"
        footer={{ next: { label: 'Go', href: '/g' } }}
      >
        <p>c</p>
      </SetupLayout>,
    );
    expect(screen.queryByRole('link', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Skip' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Go' })).toBeInTheDocument();
  });
});

describe('ConfirmDeleteDialog', () => {
  const setup = (extra: Partial<Parameters<typeof ConfirmDeleteDialog>[0]> = {}) => {
    const onConfirm = vi.fn();
    const onClose = vi.fn();
    render(
      <ConfirmDeleteDialog
        open
        name="code-e2e"
        path=".claude/skills/code-e2e/"
        branch="main"
        defaultMessage="Remove code-e2e skill"
        onClose={onClose}
        onConfirm={onConfirm}
        {...extra}
      />,
    );
    return {
      onConfirm,
      onClose,
      btn: () => screen.getByRole('button', { name: 'Submit changes' }),
      typed: () => screen.getByLabelText(/Type code-e2e to confirm/),
    };
  };
  it('is named and renders nothing when closed', () => {
    setup();
    expect(screen.getByRole('dialog', { name: 'Delete skill code-e2e?' })).toBeInTheDocument();
  });
  it('closed renders no dialog', () => {
    render(
      <ConfirmDeleteDialog
        open={false}
        name="code-e2e"
        path="p"
        branch="main"
        defaultMessage="m"
        onClose={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('stays disabled for empty, near-miss, wrong case and whitespace; enables on exact match', async () => {
    const { btn, typed, onConfirm } = setup();
    expect(btn()).toBeDisabled();
    for (const t of ['code-e2', 'Code-E2E', 'code-e2e ', ' code-e2e', 'code-e2ee']) {
      await userEvent.clear(typed());
      await userEvent.type(typed(), t);
      expect(btn()).toBeDisabled();
    }
    await userEvent.clear(typed());
    await userEvent.type(typed(), 'code-e2e');
    expect(btn()).toBeEnabled();
    await userEvent.click(btn());
    expect(onConfirm).toHaveBeenCalledWith('Remove code-e2e skill');
  });
  it('confirms with an edited commit message and never fires while disabled', async () => {
    const { btn, onConfirm } = setup();
    await userEvent.click(btn());
    expect(onConfirm).not.toHaveBeenCalled();
    await userEvent.clear(screen.getByLabelText('Commit message'));
    await userEvent.type(screen.getByLabelText('Commit message'), 'bye');
    await userEvent.type(screen.getByLabelText(/Type code-e2e to confirm/), 'code-e2e');
    await userEvent.click(btn());
    expect(onConfirm).toHaveBeenCalledWith('bye');
  });
  it('resets typed text when the name changes while open', async () => {
    const props = { path: 'p', branch: 'main', defaultMessage: 'm', onClose: () => {}, onConfirm: () => {} };
    const { rerender } = render(<ConfirmDeleteDialog open name="code-e2e" {...props} />);
    await userEvent.type(screen.getByLabelText(/Type code-e2e to confirm/), 'code-e2e');
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeEnabled();
    rerender(<ConfirmDeleteDialog open name="qa-e2e" {...props} />);
    expect(screen.getByLabelText(/Type qa-e2e to confirm/)).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Submit changes' })).toBeDisabled();
  });
  it('shows the warning banner and Keep skill closes', async () => {
    const { onClose } = setup({ warning: <>Rule uses this skill.</> });
    expect(screen.getByText('Rule uses this skill.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Keep skill' }));
    expect(onClose).toHaveBeenCalled();
  });
});
