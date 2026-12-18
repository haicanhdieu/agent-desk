import type { Meta, StoryObj } from '@storybook/react-vite';
import { NextRuns } from './NextRuns';
import { weeklyNextRuns } from '../mocks';

const meta = {
  title: 'Next/spawners/Components/NextRuns',
  component: NextRuns,
  decorators: [
    (S) => (
      <div style={{ width: 560 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof NextRuns>;
export default meta;
type Story = StoryObj<typeof meta>;

/** A valid schedule: the next three fire times in the chosen zone. */
export const Valid: Story = { args: { state: { kind: 'valid', times: weeklyNextRuns, timeZone: 'Asia/Saigon' } } };
/** The schedule cannot be read yet (a malformed cron, or too often): a hint instead of times. */
export const Invalid: Story = { args: { state: { kind: 'invalid' } } };
/** Worked out while the fields change. */
export const Computing: Story = { args: { state: { kind: 'computing' } } };
