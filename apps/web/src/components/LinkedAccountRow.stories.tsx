import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { linkedAccountShowcase } from '@/mocks/dto/linkedAccounts';
import { providerFixtures } from '@/mocks/dto/providers';
import { LinkedAccountRow } from './LinkedAccountRow';

const github = providerFixtures.find((p) => p.id === 'github');
if (!github) throw new Error('no provider fixture github');

const meta = {
  title: 'Components/LinkedAccountRow',
  component: LinkedAccountRow,
  args: { account: linkedAccountShowcase.githubPrimary, provider: github, onUnlink: fn() },
  decorators: [
    (S) => (
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, maxWidth: 760 }}>
        <S />
      </ul>
    ),
  ],
} satisfies Meta<typeof LinkedAccountRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};
/** A long account name wraps; markup in it stays text. */
export const LongLogin: Story = {
  args: {
    account: {
      ...linkedAccountShowcase.githubWork,
      login: 'kimberly-alexandria-hale-montgomery-of-harbor-labs-platform',
    },
  },
};
