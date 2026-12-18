import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { ScheduleFields, type ScheduleFieldsProps } from './ScheduleFields';
import type { ScheduleDraft } from './RuleSentence';
import { scheduleTimeZones, weeklySchedule } from '../mocks';

function Stateful(props: ScheduleFieldsProps) {
  const [value, setValue] = useState<ScheduleDraft>(props.value);
  return <ScheduleFields {...props} value={value} onChange={setValue} />;
}

const meta = {
  title: 'Next/spawners/Components/ScheduleFields',
  component: ScheduleFields,
  render: (args) => <Stateful {...args} />,
  args: { value: weeklySchedule, timeZones: scheduleTimeZones, onChange: () => {} },
  decorators: [
    (S) => (
      <div style={{ width: 560 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ScheduleFields>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Hourly: Story = { args: { value: { ...weeklySchedule, repeats: 'hourly', minute: 15 } } };
export const Daily: Story = { args: { value: { ...weeklySchedule, repeats: 'daily' } } };
export const Weekdays: Story = { args: { value: { ...weeklySchedule, repeats: 'weekdays' } } };
/** The requirement's example: Mondays at 09:00 in Asia/Saigon. */
export const Weekly: Story = {};
export const Custom: Story = { args: { value: { ...weeklySchedule, repeats: 'custom' } } };
/** BR-11: a custom cron that fires more often than every 15 minutes is refused on save. */
export const CustomCronTooOften: Story = {
  args: {
    value: { ...weeklySchedule, repeats: 'custom', cron: '*/5 * * * *' },
    errors: { cron: 'Runs at least 15 minutes apart. This cron runs every 5 minutes.' },
  },
};
/** BR-11: a malformed cron. */
export const CustomCronMalformed: Story = {
  args: {
    value: { ...weeklySchedule, repeats: 'custom', cron: '0 9 * *' },
    errors: { cron: 'Use five fields: minute hour day month weekday.' },
  },
};
/** A saved zone missing from the browser's list stays selectable. */
export const ZoneNotInList: Story = { args: { value: { ...weeklySchedule, timeZone: 'Asia/Kolkata' } } };
