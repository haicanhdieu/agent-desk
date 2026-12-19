import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { AgentModelsDto } from '@agentdesk/contracts';
import { NO_EFFORT_HELP } from './EffortPicker';
import { toModelList } from './ModelPicker';
import { RuleForm, type RuleFormProps } from './RuleForm';
import { runnerWhereOptions } from '@/mocks/runners';
import { RuleRow } from './RuleRow';
import { RuleSentence, ruleAgentWarning, type RuleAgentOption, type RuleDraft } from './RuleSentence';

const agents: RuleAgentOption[] = [
  {
    id: 'a1',
    label: 'Claude - Personal',
    provider: 'claude',
    needsCredential: true,
    model: 'opus',
    effortLevels: ['low', 'high', 'max'],
  },
  {
    id: 'a2',
    label: 'Codex - Work',
    provider: 'codex',
    needsCredential: true,
    model: 'gpt-5',
    effortLevels: ['low', 'high'],
  },
  { id: 'a3', label: 'OpenCode - Own', provider: 'opencode', needsCredential: false, effortLevels: [] },
];
const draft: RuleDraft = {
  command: 'code-build',
  target: 'issue',
  labels: [],
  skill: 'code-build',
  agentId: null,
  enabled: true,
};
const list = (ids: string[]) => {
  const data: AgentModelsDto = {
    source: 'live',
    models: ids.map((id) => ({ id, label: id })),
  } as AgentModelsDto;
  return toModelList({ status: 'success', data }, null);
};

describe('RuleForm skill folders', () => {
  it('the Skill help names the folders searched, and no folder until they are known', () => {
    const { rerender } = render(<RuleForm skills={['a']} agents={[]} value={draft} onChange={() => {}} />);
    expect(screen.getByText(/the project's skill folders/)).toBeInTheDocument();
    expect(screen.queryByText(/claude\/skills/)).toBeNull();
    rerender(
      <RuleForm
        skills={['a']}
        agents={[]}
        value={draft}
        onChange={() => {}}
        skillFolders={['.opencode/skills', '.agents/skills']}
      />,
    );
    expect(screen.getByText('.opencode/skills/, .agents/skills/')).toBeInTheDocument();
  });
});

function Stateful(props: Partial<RuleFormProps> & { value?: RuleDraft; onValue?: (v: RuleDraft) => void }) {
  const [value, setValue] = useState(props.value ?? draft);
  return (
    <RuleForm
      skills={['code-build']}
      agents={agents}
      defaultAgentName="Claude - Personal"
      modelField={{ list: list(['m1', 'm2']), help: 'Pick a model' }}
      {...props}
      value={value}
      onChange={(v) => {
        setValue(v);
        props.onValue?.(v);
      }}
    />
  );
}

const schedule: RuleDraft = {
  name: 'Nightly docs',
  trigger: 'schedule',
  schedule: { repeats: 'daily', minute: 0, time: '09:00', day: 'mon', timeZone: 'UTC', cron: '0 9 * * *' },
  command: 'code-build',
  target: 'any',
  labels: [],
  skill: 'code-build',
  agentId: null,
  enabled: true,
};

describe('RuleForm spawner sections', () => {
  it('shows When, What and Who as h3 sections in that order (BR-4)', () => {
    render(<Stateful />);
    const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(names).toEqual(['When', 'What', 'Who']);
  });

  it('shows the scheduled Name required error (BR-7)', () => {
    render(<Stateful value={{ ...schedule, name: '' }} errors={{ name: 'Give the spawner a name.' }} />);
    expect(screen.getByText('Give the spawner a name.')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
  });

  it.each([
    ['hourly', ['Minute past the hour', 'Time zone'], ['At', 'On', 'Cron']],
    ['daily', ['At', 'Time zone'], ['Minute past the hour', 'On', 'Cron']],
    ['weekdays', ['At', 'Time zone'], ['Minute past the hour', 'On', 'Cron']],
    ['weekly', ['On', 'At', 'Time zone'], ['Minute past the hour', 'Cron']],
    ['custom', ['Cron', 'Time zone'], ['Minute past the hour', 'At', 'On']],
  ] as const)('shows the fields of the %s preset (BR-10)', (repeats, shown, hidden) => {
    render(<Stateful value={{ ...schedule, schedule: { ...schedule.schedule!, repeats } }} />);
    for (const label of shown) expect(screen.getByLabelText(label)).toBeInTheDocument();
    for (const label of hidden) expect(screen.queryByLabelText(label)).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Command')).not.toBeInTheDocument();
  });

  it('shows Command, Posted on and labels for By command (BR-10)', () => {
    render(<Stateful />);
    expect(screen.getByLabelText('Command')).toBeInTheDocument();
    expect(screen.getByText('Posted on')).toBeInTheDocument();
    expect(screen.getByLabelText('Only if the ticket has all labels')).toBeInTheDocument();
    expect(screen.queryByLabelText('Repeats')).not.toBeInTheDocument();
  });

  it('keeps the other type draft fields when the trigger type changes (BR-15)', async () => {
    const onValue = vi.fn();
    render(<Stateful value={{ ...schedule, command: 'my-cmd' }} onValue={onValue} />);
    await userEvent.click(screen.getByRole('radio', { name: 'By command' }));
    expect(onValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ trigger: 'command', command: 'my-cmd', schedule: schedule.schedule }),
    );
    expect(screen.getByLabelText('Command')).toHaveValue('my-cmd');
    await userEvent.click(screen.getByRole('radio', { name: 'On a schedule' }));
    expect(onValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ trigger: 'schedule', command: 'my-cmd', schedule: schedule.schedule }),
    );
  });

  it('warns in the form when the agent has no working credential (BR-37)', () => {
    const bad = [{ ...agents[0]!, connection: 'no_credential' as const }, ...agents.slice(1)];
    render(<Stateful agents={bad} value={{ ...schedule, agentId: 'a1', agentLabel: 'Claude - Personal' }} />);
    expect(
      screen.getByText('Claude - Personal has no working credential. Runs from this spawner will fail.'),
    ).toBeInTheDocument();
  });
});

describe('RuleForm next runs', () => {
  it('shows the three next times', () => {
    render(
      <Stateful
        value={schedule}
        nextRuns={{ kind: 'valid', times: ['Mon 09:00', 'Tue 09:00', 'Wed 09:00'], timeZone: 'UTC' }}
      />,
    );
    expect(screen.getByRole('heading', { name: /Next runs/ })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((li) => li.textContent)).toEqual(
      expect.arrayContaining(['Mon 09:00', 'Tue 09:00', 'Wed 09:00']),
    );
  });

  it('says to fix the schedule when it is invalid', () => {
    render(<Stateful value={schedule} nextRuns={{ kind: 'invalid' }} />);
    expect(screen.getByText('Fix the schedule to see the next runs.')).toBeInTheDocument();
  });

  it('is busy while computing', () => {
    const { container } = render(<Stateful value={schedule} nextRuns={{ kind: 'computing' }} />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });
});
const agentSelect = () => screen.getByLabelText('With agent');

describe('RuleForm agent selector', () => {
  it('lists Project default first, then the agents (BR-32)', () => {
    render(<Stateful />);
    const names = Array.from(agentSelect().querySelectorAll('option')).map((o) => o.textContent);
    expect(names).toEqual([
      'Project default (Claude - Personal)',
      'Claude - Personal',
      'Codex - Work',
      'OpenCode - Own',
    ]);
    expect(agentSelect()).toHaveAccessibleDescription(
      'Runs use the project default when this stays on Project default.',
    );
  });

  it('saves Project default as agentId null', async () => {
    const onValue = vi.fn();
    render(<Stateful value={{ ...draft, agentId: 'a2', agentLabel: 'Codex - Work' }} onValue={onValue} />);
    await userEvent.selectOptions(agentSelect(), 'Project default (Claude - Personal)');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: null }));
  });

  it('resets Model to Default model when another agent is picked, then keeps a model of its list (BR-41)', async () => {
    const onValue = vi.fn();
    render(
      <Stateful value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', model: 'm1' }} onValue={onValue} />,
    );
    expect(screen.getByLabelText('Model')).toHaveValue('m1');
    await userEvent.selectOptions(agentSelect(), 'Codex - Work');
    expect(onValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentId: 'a2', agentLabel: 'Codex - Work', model: null }),
    );
    expect(screen.getByLabelText('Model')).toHaveDisplayValue('Default model');
    await userEvent.selectOptions(screen.getByLabelText('Model'), 'm2');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'a2', model: 'm2' }));
  });

  it("keeps a rule's own model with its agent", () => {
    render(<Stateful value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', model: 'm2' }} />);
    expect(screen.getByLabelText('Model')).toHaveValue('m2');
  });

  it('names the chosen agent default model in the Model help', () => {
    render(<Stateful value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }} />);
    expect(screen.getByLabelText('Model')).toHaveAccessibleDescription(
      'Default model of Claude - Personal is opus, set on Agent & settings.',
    );
  });

  it('shows the loading state: disabled, with "Loading agents…"', () => {
    render(<Stateful agentsState="loading" value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }} />);
    expect(agentSelect()).toBeDisabled();
    expect(agentSelect()).toHaveDisplayValue('Claude - Personal');
    expect(screen.getByRole('option', { name: 'Loading agents…' })).toBeDisabled();
  });

  it('locks the select without agent:read and says why', () => {
    render(<Stateful agentLocked agents={[]} value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }} />);
    expect(agentSelect()).toBeDisabled();
    expect(agentSelect()).toHaveDisplayValue('Claude - Personal');
    expect(agentSelect()).toHaveAccessibleDescription('You can’t see the agent list. This spawner keeps its agent.');
  });

  it('shows a deleted agent as unavailable with its fixed text', () => {
    render(<Stateful value={{ ...draft, agentId: 'gone', agentLabel: 'Claude - Old', model: null }} />);
    expect(agentSelect()).toHaveDisplayValue('Claude - Old (unavailable)');
    expect(agentSelect()).toHaveAccessibleDescription(
      'This agent no longer exists. Pick another agent or the project default before you save.',
    );
    expect(screen.getByLabelText('Model')).toHaveAccessibleDescription(
      'The model of the deleted agent. Pick an agent to see its models.',
    );
  });
});

describe('rule row agent wording and warning', () => {
  const row = (agentId: string | null, agentLabel?: string) => ({ ...draft, id: 'r1', agentId, agentLabel });
  it('says "with <name>" or "with the project default agent"', () => {
    const { rerender } = render(<RuleSentence rule={row('a1', 'Claude - Personal')} variant="plain" />);
    expect(screen.getByText(/with Claude - Personal/)).toBeInTheDocument();
    rerender(<RuleSentence rule={row(null)} variant="plain" />);
    expect(screen.getByText(/with the project default agent/)).toBeInTheDocument();
  });

  it('warns for no_credential on Claude Code and Codex, and for rejected (BR-37)', () => {
    const w = (a: Partial<RuleAgentOption>) => ruleAgentWarning({ ...agents[0]!, ...a });
    const text = 'Claude - Personal has no working credential. Runs from this spawner will fail.';
    expect(w({ connection: 'no_credential' })).toBe(text);
    expect(w({ connection: 'rejected' })).toBe(text);
    expect(w({ label: 'X', connection: 'no_credential' })).toBe(
      'X has no working credential. Runs from this spawner will fail.',
    );
    expect(w({ connection: 'ok' })).toBeUndefined();
    expect(w({ connection: 'unreachable' })).toBeUndefined();
    expect(w({})).toBeUndefined();
  });

  it('shows no warning for an OpenCode agent with no credential (BR-37, BR-68)', () => {
    expect(ruleAgentWarning({ ...agents[2]!, connection: 'no_credential' })).toBeUndefined();
    expect(ruleAgentWarning({ ...agents[2]!, connection: 'rejected' })).toBeDefined();
  });

  it('puts the warning in the row', () => {
    render(
      <RuleRow
        rule={row('a1', 'Claude - Personal')}
        stats="s"
        warning={ruleAgentWarning({ ...agents[0]!, connection: 'no_credential' })}
        onToggle={() => {}}
      />,
    );
    expect(
      screen.getByText('Claude - Personal has no working credential. Runs from this spawner will fail.'),
    ).toBeInTheDocument();
  });
});

describe('RuleForm effort', () => {
  it('lists Default plus the levels of the chosen agent, and shows the saved value', () => {
    render(<Stateful value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', effort: 'high' }} />);
    const effort = screen.getByLabelText('Effort');
    expect(effort).toHaveValue('high');
    expect(Array.from(effort.querySelectorAll('option')).map((o) => o.textContent)).toEqual([
      'Default',
      'low',
      'high',
      'max',
    ]);
  });

  it('disables the field, with a note, for an agent without effort levels', () => {
    render(<Stateful value={{ ...draft, agentId: 'a3', agentLabel: 'OpenCode - Own' }} />);
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    expect(screen.getByLabelText('Effort')).toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('disables the field without the no-setting claim when the levels are unknown (no default levels, as on setup)', () => {
    render(<Stateful value={draft} />);
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    expect(screen.getByLabelText('Effort')).not.toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('does not claim a missing effort setting for a locked agent that is not in the list', () => {
    render(<Stateful agentLocked agents={[]} value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }} />);
    expect(screen.getByLabelText('Effort')).toBeDisabled();
    expect(screen.getByLabelText('Effort')).not.toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('does not claim a missing effort setting while the agents load', () => {
    render(
      <Stateful
        agents={[]}
        agentsState="loading"
        value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }}
      />,
    );
    expect(screen.getByLabelText('Effort')).not.toHaveAccessibleDescription(NO_EFFORT_HELP);
  });

  it('saves a stale effort as null once the user sets it back to Default', async () => {
    const onValue = vi.fn();
    render(
      <Stateful value={{ ...draft, agentId: 'a3', agentLabel: 'OpenCode - Own', effort: 'high' }} onValue={onValue} />,
    );
    expect(screen.getByLabelText('Effort')).toBeEnabled();
    expect(screen.getByLabelText('Effort')).toHaveValue('high');
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'Default');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ effort: null }));
  });

  it('uses the project default agent levels when no agent is named', () => {
    render(<Stateful defaultEffortLevels={['low', 'medium']} value={draft} />);
    expect(screen.getByLabelText('Effort')).toBeInTheDocument();
  });

  it('clears an effort the newly picked agent does not support (BR-42)', async () => {
    const onValue = vi.fn();
    render(
      <Stateful
        value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', effort: 'max' }}
        onValue={onValue}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('With agent'), 'a2');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'a2', effort: null }));
  });

  it('keeps an effort the newly picked agent supports (BR-42)', async () => {
    const onValue = vi.fn();
    render(
      <Stateful
        value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', effort: 'high' }}
        onValue={onValue}
      />,
    );
    await userEvent.selectOptions(screen.getByLabelText('With agent'), 'a2');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ agentId: 'a2', effort: 'high' }));
  });

  it('reports a picked level', async () => {
    const onValue = vi.fn();
    render(<Stateful value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal' }} onValue={onValue} />);
    await userEvent.selectOptions(screen.getByLabelText('Effort'), 'low');
    expect(onValue).toHaveBeenLastCalledWith(expect.objectContaining({ effort: 'low' }));
  });

  it('shows a field error', () => {
    render(
      <Stateful
        value={{ ...draft, agentId: 'a1', agentLabel: 'Claude - Personal', effort: 'low' }}
        errors={{ effort: 'Claude does not support this level.' }}
      />,
    );
    expect(screen.getByLabelText('Effort')).toHaveAccessibleDescription('Claude does not support this level.');
  });
});

describe('RuleForm Where', () => {
  const where = { runners: runnerWhereOptions };

  it('shows Where after Who as the last h3 section (BR-29)', () => {
    render(<Stateful where={where} value={{ ...draft, runnerId: null }} />);
    const names = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
    expect(names).toEqual(['When', 'What', 'Who', 'Where']);
  });

  it('has no Where without the where prop (BR-34)', () => {
    render(<Stateful />);
    expect(screen.queryByRole('heading', { level: 3, name: 'Where' })).not.toBeInTheDocument();
  });

  it('picking a runner puts its id and name in the draft (BR-29)', async () => {
    const onValue = vi.fn();
    render(<Stateful where={where} value={{ ...draft, runnerId: null }} onValue={onValue} />);
    const large = runnerWhereOptions.find((r) => r.name === 'Large build')!;
    await userEvent.click(screen.getByRole('radio', { name: /Large build/ }));
    expect(onValue).toHaveBeenLastCalledWith(
      expect.objectContaining({ runnerId: large.id, runnerLabel: 'Large build' }),
    );
  });

  it('locked without the runner list keeps the spawner runner and never changes it (BR-35, BR-44)', () => {
    const onValue = vi.fn();
    render(
      <Stateful
        where={{ runners: [], locked: true }}
        value={{ ...draft, runnerId: 'r-large', runnerLabel: 'Large build' }}
        onValue={onValue}
      />,
    );
    const section = screen.getByRole('region', { name: 'Where' });
    expect(within(section).getByText('Large build')).toBeInTheDocument();
    expect(screen.getByText('You can’t see the runner list. This spawner keeps its runner.')).toBeInTheDocument();
    expect(within(section).queryByRole('radio')).not.toBeInTheDocument();
    expect(onValue).not.toHaveBeenCalled();
  });
});
