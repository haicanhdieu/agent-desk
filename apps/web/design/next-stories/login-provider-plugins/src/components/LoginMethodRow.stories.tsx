import type { Meta, StoryObj } from '@storybook/react-vite';
import { loginMethods } from '../mocks/dto/loginMethods';
import { DataTable } from '@/components/DataTable';
import { LoginMethodRow, loginMethodColumns, type LoginMethodRowProps } from './LoginMethodRow';

const noop = () => undefined;
const table = (props: Partial<LoginMethodRowProps>) => (
  <DataTable columns={loginMethodColumns}>
    <LoginMethodRow
      row={loginMethods[0]}
      pluginName="GitHub"
      onEdit={noop}
      onToggle={noop}
      onRemove={noop}
      {...props}
    />
  </DataTable>
);

const meta = {
  title: 'Next/login-provider-plugins/Components/LoginMethodRow',
  decorators: [(S) => <div style={{ padding: 16 }}><S /></div>],
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Enabled: Story = { render: () => table({}) };
export const Disabled: Story = {
  render: () => table({ row: loginMethods[2], pluginName: 'Google' }),
};
export const Busy: Story = { render: () => table({ busy: true }) };
export const LongName: Story = {
  render: () =>
    table({
      row: { ...loginMethods[1], name: 'Acme Corporation Engineering and Platform Teams Single Sign-On' },
      pluginName: 'OpenID Connect',
    }),
};
export const FirstRunSetup: Story = {
  name: 'Created by first-run setup',
  render: () => table({ row: { ...loginMethods[0], updatedBy: null } }),
};
