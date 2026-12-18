import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { runnerIds, runnerWhereOptions } from '../mocks';
import { RunnerWhereSection, type RunnerWhereProps } from './RunnerWhere';

type Args = Omit<RunnerWhereProps, 'aria-labelledby'>;

function Stateful(props: Args) {
  const [value, setValue] = useState(props.value);
  return (
    <RunnerWhereSection
      {...props}
      value={value}
      onChange={(next) => {
        setValue(next);
        props.onChange(next);
      }}
    />
  );
}

const meta = {
  title: 'Next/runners/Components/RunnerWhere',
  component: RunnerWhereSection,
  args: { value: null, runners: runnerWhereOptions, onChange: fn() },
  render: (args) => <Stateful {...args} />,
  decorators: [
    (S) => (
      <div style={{ width: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunnerWhereSection>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Project default first, naming the current default runner; the summary shows what a run gets from it. */
export const ProjectDefault: Story = {};
/** A runner picked: its facts and "Open Large build on Runners" (BR-30). */
export const Picked: Story = { args: { value: runnerIds.largeBuild, currentName: 'Large build' } };
/** The picked runner is above the project maximum: a warning in text, Save still works (BR-32). */
export const AboveMaximum: Story = { args: { value: runnerIds.gpu, currentName: 'GPU experiments' } };
/** The runner list is loading: the cards are disabled and the section is busy. */
export const Loading: Story = {
  args: { value: runnerIds.largeBuild, currentName: 'Large build', runners: [], state: 'loading' },
};
/** The runner list could not be read: the pick is kept and saved as it is. */
export const LoadError: Story = {
  args: { value: runnerIds.largeBuild, currentName: 'Large build', runners: [], state: 'error' },
};
/** The picked runner was deleted since the form opened: a Where error; the save is refused (BR-44). */
export const Gone: Story = {
  args: { value: 'a9200000-0000-4000-8000-000000000099', currentName: 'Old build box' },
};
/** The save was refused with a `/runnerId` problem: the message under Where. */
export const SaveRefused: Story = {
  args: {
    value: runnerIds.largeBuild,
    currentName: 'Large build',
    error: 'This runner no longer exists. Pick another runner or the project default before you save.',
  },
};
/** No `setup:read`: no list, the spawner keeps its runner (BR-35). */
export const Locked: Story = {
  args: { value: runnerIds.largeBuild, currentName: 'Large build', runners: [], locked: true },
};
/** Locked on Project default. */
export const LockedProjectDefault: Story = { args: { value: null, runners: [], locked: true } };
