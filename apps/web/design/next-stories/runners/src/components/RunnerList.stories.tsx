import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { runnerIds, runnerListItems, runnerListItemsLongName } from '../mocks';
import { RunnerList } from './RunnerList';

const meta = {
  title: 'Next/runners/Components/RunnerList',
  component: RunnerList,
  args: { runners: runnerListItems, activeId: runnerIds.default, onSelect: fn() },
  decorators: [
    (S) => (
      <div style={{ height: 560, display: 'flex' }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof RunnerList>;
export default meta;
type Story = StoryObj<typeof meta>;

/** The default runner first with its Default badge, then by name; the default is open. */
export const Default: Story = {};
/** Another runner open. */
export const Selected: Story = { args: { activeId: runnerIds.largeBuild } };
/** GPU experiments is above the project maximum (the maximum was lowered): "Above maximum" (BR-12). */
export const AboveMaximum: Story = { args: { activeId: runnerIds.gpu } };
/** Triage and Nightly are used by no spawner: "Not used yet". */
export const NotUsed: Story = { args: { activeId: runnerIds.nightly } };
/** Triage has no setup script: "no setup script" in its contents line. */
export const NoSetupScript: Story = { args: { activeId: runnerIds.triage } };
/** A name too long for the column ends in an ellipsis; the full name is its title. */
export const LongName: Story = { args: { runners: runnerListItemsLongName } };
