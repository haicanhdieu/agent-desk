import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { GuideLink } from './GuideLink';

const meta = {
  title: 'Next/plugin-user-guides/Components/GuideLink',
  component: GuideLink,
  args: { name: 'GitHub', onOpen: fn() },
} satisfies Meta<typeof GuideLink>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
export const LongName: Story = {
  args: { name: 'Acme Engineering Self-Hosted Issue Tracker and Source Control' },
  decorators: [
    (S) => (
      <div style={{ width: 320 }}>
        <S />
      </div>
    ),
  ],
};
