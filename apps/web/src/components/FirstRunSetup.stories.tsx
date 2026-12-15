import type { Meta, StoryObj } from '@storybook/react-vite';
import { FirstRunSetup } from './FirstRunSetup';

const noop = () => undefined;

const meta = {
  title: 'Components/FirstRunSetup',
  component: FirstRunSetup,
  decorators: [
    (S) => (
      <div style={{ maxWidth: 480, padding: 16 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof FirstRunSetup>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Code: Story = { args: { view: { kind: 'code', onSubmit: noop } } };
export const Checking: Story = { args: { view: { kind: 'code', checking: true, onSubmit: noop } } };
export const WrongCode: Story = { args: { view: { kind: 'code', wrong: true, onSubmit: noop } } };
export const Closed: Story = { args: { view: { kind: 'closed' } } };
export const Done: Story = {
  args: {
    view: {
      kind: 'done',
      method: { id: 'github', name: 'GitHub', pluginId: 'github', logo: 'github' },
      onSignIn: noop,
    },
  },
};
export const DoneLongName: Story = {
  args: {
    view: {
      kind: 'done',
      method: {
        id: 'keycloak-corporate',
        name: 'Corporate engineering and platform teams single sign-on',
        pluginId: 'keycloak',
        logo: 'keycloak',
      },
      onSignIn: noop,
    },
  },
};
