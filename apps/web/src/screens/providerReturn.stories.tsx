import type { Meta, StoryObj } from '@storybook/react-vite';
import { AppShell } from '@/components';
import { ProviderReturn } from './ProviderReturn';
import { viewport } from './viewports';

const meta = {
  title: 'Screens/Provider return',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
  decorators: [
    (S) => (
      <AppShell height={900} topBar={null}>
        <S />
      </AppShell>
    ),
  ],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const link = { what: 'account link', restartHref: '/profile', restartLabel: 'Back to Profile' };
const connect = {
  what: 'connection',
  restartHref: '/o/harbor-labs/p/invoicer-api/desk/connections',
  restartLabel: 'Back to Connections',
};

export const Working: Story = {
  name: 'Finishing an account link',
  render: () => <ProviderReturn state={{ kind: 'working' }} {...link} />,
};
export const NothingToFinish: Story = {
  name: 'Nothing to finish (opened by hand)',
  render: () => <ProviderReturn state={{ kind: 'missing' }} {...connect} />,
};
export const Failed: Story = {
  name: 'Connection not finished',
  render: () => <ProviderReturn state={{ kind: 'failed', requestId: 'req-8f2c1a' }} {...connect} />,
};
export const LinkFailed: Story = {
  name: 'Account link not finished',
  render: () => <ProviderReturn state={{ kind: 'failed' }} {...link} />,
};
