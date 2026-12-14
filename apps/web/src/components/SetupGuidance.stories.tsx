import type { Meta, StoryObj } from '@storybook/react-vite';
import { callbackUrlFor, loginPlugins } from '@/mocks/dto/loginMethods';
import { SetupGuidance } from './SetupGuidance';

const meta = {
  title: 'Components/SetupGuidance',
  component: SetupGuidance,
  decorators: [
    (S) => (
      <div style={{ maxWidth: 480, padding: 16 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof SetupGuidance>;
export default meta;
type Story = StoryObj<typeof meta>;

const github = loginPlugins[0];
export const Default: Story = {
  args: { ...github.guidance, callbackUrl: callbackUrlFor('github') },
};
export const LongCallbackUrl: Story = {
  args: {
    ...loginPlugins[3].guidance,
    callbackUrl: callbackUrlFor('keycloak-corporate-engineering-and-platform-teams'),
  },
};
