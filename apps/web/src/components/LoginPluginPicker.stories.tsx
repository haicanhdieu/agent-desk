import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { LoginPluginPicker, type LoginPluginPickerProps } from './LoginPluginPicker';

const options = [
  { id: 'github', label: 'GitHub', logo: 'github' },
  { id: 'google', label: 'Google', logo: 'google' },
  { id: 'keycloak', label: 'Keycloak', logo: 'keycloak' },
  { id: 'oidc', label: 'OpenID Connect', logo: 'oidc' },
];

function Controlled(props: Omit<LoginPluginPickerProps, 'onChange'>) {
  const [value, setValue] = useState<string | null>(props.value);
  return <LoginPluginPicker {...props} value={value} onChange={setValue} />;
}

const meta = {
  title: 'Components/LoginPluginPicker',
  component: LoginPluginPicker,
  decorators: [
    (S) => (
      <div style={{ maxWidth: 480, padding: 16 }}>
        <S />
      </div>
    ),
  ],
  render: (args) => <Controlled {...args} />,
} satisfies Meta<typeof LoginPluginPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = { args: { options, value: null, onChange: () => undefined } };
export const Selected: Story = { args: { options, value: 'google', onChange: () => undefined } };
export const WithError: Story = {
  args: { options, value: null, error: 'Choose a login plugin.', onChange: () => undefined },
};
export const LongLabel: Story = {
  args: {
    options: [
      ...options,
      {
        id: 'oidc-corporate',
        label: 'Corporate engineering and platform teams OpenID Connect provider',
        logo: 'oidc',
      },
    ],
    value: 'oidc-corporate',
    onChange: () => undefined,
  },
};
