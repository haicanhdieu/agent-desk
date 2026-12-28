import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { NetworkProfile } from '@agentdesk/contracts';
import { NETWORK_PROFILE_TEXTS, NETWORK_PROFILES, type NetworkProfileTexts } from './networkProfiles';
import { RunnerNetworkFields, type NetworkDraft, type NetworkLevel } from './RunnerNetworkFields';

const draft = (level: NetworkLevel): NetworkDraft => ({ level, rules: '', packageManagers: true });

function Controlled({
  level = 'limited',
  profile = 'setup',
  onPick,
  ...props
}: {
  level?: NetworkLevel;
  profile?: NetworkProfile;
  onPick?: (level: NetworkLevel) => void;
  readOnly?: boolean;
  disabled?: boolean;
}) {
  const [value, setValue] = useState(draft(level));
  return (
    <RunnerNetworkFields
      {...props}
      profile={profile}
      value={value}
      onViewList={() => undefined}
      onChange={(next) => {
        onPick?.(next.level);
        setValue(next);
      }}
    />
  );
}

const trigger = () => screen.getByRole('button', { name: /^Network access/ });
const radio = (name: string) => screen.getByRole('radio', { name: new RegExp(`^${name}`) });
const list = () => screen.queryByRole('radiogroup');
const openList = async () => {
  await userEvent.click(trigger());
};

describe('RunnerNetworkFields: the level dropdown', () => {
  it('closed it shows only the picked level with its text', () => {
    render(<Controlled />);
    expect(trigger()).toHaveTextContent('LimitedSessions reach only what you allow below.');
    expect(screen.queryByText("Sessions can't reach the internet.")).toBeNull();
    expect(screen.queryByText('Sessions can reach any domain.')).toBeNull();
  });

  it('open it shows all three levels with their texts and focus on the picked one', async () => {
    render(<Controlled />);
    await openList();
    const group = screen.getByRole('radiogroup');
    expect(within(group).getAllByRole('radio')).toHaveLength(3);
    expect(group).toHaveTextContent("Sessions can't reach the internet.");
    expect(group).toHaveTextContent('Sessions reach only what you allow below.');
    expect(group).toHaveTextContent('Sessions can reach any domain.');
    expect(radio('Limited')).toHaveFocus();
  });

  it('a press on a level picks it and closes the list', async () => {
    const onPick = vi.fn();
    render(<Controlled onPick={onPick} />);
    await openList();
    await userEvent.click(radio('Full'));
    expect(onPick).toHaveBeenCalledWith('full');
    expect(list()).toBeNull();
    expect(trigger()).toHaveTextContent('Full');
  });

  it('a press on the picked level only closes the list', async () => {
    const onPick = vi.fn();
    render(<Controlled onPick={onPick} />);
    await openList();
    await userEvent.click(radio('Limited'));
    expect(onPick).not.toHaveBeenCalled();
    expect(list()).toBeNull();
  });

  it('arrow keys move and pick while the list stays open', async () => {
    const onPick = vi.fn();
    render(<Controlled onPick={onPick} />);
    await openList();
    await userEvent.keyboard('{ArrowDown}');
    expect(onPick).toHaveBeenLastCalledWith('full');
    expect(radio('Full')).toHaveFocus();
    expect(list()).not.toBeNull();
  });

  it.each(['{Enter}', ' '])('%s closes the list', async (key) => {
    render(<Controlled />);
    await openList();
    await userEvent.keyboard(key);
    expect(list()).toBeNull();
  });

  it('Escape closes the list and returns focus to the button', async () => {
    render(<Controlled />);
    await openList();
    await userEvent.keyboard('{Escape}');
    expect(list()).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('a press outside closes the list', async () => {
    render(<Controlled />);
    await openList();
    await userEvent.click(screen.getByText(/At every level/));
    expect(list()).toBeNull();
  });

  it('the button is named with the picked level and says whether the list is open', async () => {
    render(<Controlled level="none" />);
    expect(trigger()).toHaveAccessibleName(/^Network access None ?Sessions can.t reach the internet\.$/);
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    await openList();
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
  });

  it.each([{ disabled: true }, { readOnly: true }])('does not open with %o', async (props) => {
    render(<Controlled {...props} />);
    expect(trigger()).toBeDisabled();
    await openList();
    expect(list()).toBeNull();
  });
});

const GRAPHQL = /GraphQL API/;
const HTTPS = /Every request is checked, so Agent Desk reads HTTPS traffic/;
const MEMORY = "The gateway that checks requests shares this runner's memory.";
const ADD_UP = /Rules only add up/;
const WHEN =
  'Runs and setup tests that start after you save use the new setting for their setup phase (clone, plugins and setup script). A resumed run does not run the setup phase again: it uses only the Agent run setting.';

describe('RunnerNetworkFields: the notes of each level', () => {
  it.each(['none', 'limited'] as const)('%s shows the GraphQL, HTTPS and memory notes', (level) => {
    render(<Controlled level={level} />);
    expect(screen.getByText(GRAPHQL)).toBeInTheDocument();
    expect(screen.getByText(HTTPS)).toBeInTheDocument();
    expect(screen.getByText(MEMORY)).toBeInTheDocument();
  });

  it('full shows none of them', () => {
    render(<Controlled level="full" />);
    expect(screen.queryByText(GRAPHQL)).toBeNull();
    expect(screen.queryByText(HTTPS)).toBeNull();
    expect(screen.queryByText(MEMORY)).toBeNull();
  });

  it.each([
    ['none', false],
    ['limited', true],
    ['full', false],
  ] as const)('%s shows the rules fields and "Rules only add up": %s', (level, shown) => {
    render(<Controlled level={level} />);
    expect(screen.queryByText(ADD_UP) !== null).toBe(shown);
    expect(screen.queryByRole('textbox', { name: 'Allowed sites' }) !== null).toBe(shown);
    expect(screen.queryByRole('checkbox', { name: 'Allow package managers' }) !== null).toBe(shown);
  });

  it.each(['none', 'limited', 'full'] as const)(
    '%s says when a change applies and what is always reachable',
    (level) => {
      render(<Controlled level={level} />);
      expect(screen.getByText(WHEN)).toBeInTheDocument();
      expect(screen.getByText('At every level, the setup phase can reach:')).toBeInTheDocument();
      expect(screen.getAllByRole('listitem')).toHaveLength(4);
    },
  );
});

const reachList = () => screen.getAllByRole('listitem').map((item) => item.textContent);
const TESTS_NOTE = "Setup tests use this profile too, but do not get the Gateway secrets or the agent's credential.";

describe('RunnerNetworkFields: the texts of each profile', () => {
  it('Setup says when a change applies, what it reaches and what tests do not get', () => {
    render(<Controlled profile="setup" />);
    expect(screen.getByText(WHEN)).toBeInTheDocument();
    expect(screen.getByText('At every level, the setup phase can reach:')).toBeInTheDocument();
    expect(reachList()).toEqual([
      "The agent's model API",
      'Its repository on the code host',
      "The run's ticket on the ticket source (a setup test has none)",
      "The sites of this runner's Gateway secrets",
    ]);
    expect(screen.getByText(TESTS_NOTE)).toBeInTheDocument();
  });

  it('Agent run says a resumed run uses only this profile and has no setup test paragraph', () => {
    render(<Controlled profile="agent" />);
    expect(
      screen.getByText(
        'Runs that start after you save use the new setting. So do runs that come back from a pause, a stop or the queue. A running run keeps its old one: stop its session to cut it off, and resume it to pick up the change. A resumed run does not run setup again, so only this profile applies to it.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('At every level, the agent can reach:')).toBeInTheDocument();
    expect(reachList()).toEqual([
      "The agent's model API",
      'Its repository on the code host',
      "The run's ticket on the ticket source",
      "The sites of this runner's Gateway secrets",
    ]);
    expect(screen.queryByText(TESTS_NOTE)).toBeNull();
  });

  it('every profile has its texts', () => {
    expect(Object.keys(NETWORK_PROFILE_TEXTS)).toEqual(NetworkProfile.options);
    expect(NETWORK_PROFILES).toEqual(NetworkProfile.options);
    // @ts-expect-error a profile without an entry does not compile
    const partial = { setup: NETWORK_PROFILE_TEXTS.setup } satisfies Record<NetworkProfile, NetworkProfileTexts>;
    expect(Object.keys(partial)).toEqual(['setup']);
  });
});
