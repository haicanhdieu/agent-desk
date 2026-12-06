import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { SignInMethodRow } from './SignInMethodRow';

const meta = {
  title: 'Components/SignInMethodRow',
  component: SignInMethodRow,
  args: { name: 'GitHub', added: true, isLast: false, adding: false, onAdd: fn(), onRemove: fn() },
  decorators: [
    (S) => (
      <ul style={{ listStyle: 'none', margin: 0, padding: 0, maxWidth: 760 }}>
        <S />
      </ul>
    ),
  ],
} satisfies Meta<typeof SignInMethodRow>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Added: Story = {};
export const NotAdded: Story = { args: { name: 'Acme SSO', added: false } };
/** The only added method: Remove is off and says why. */
export const LastMethod: Story = { args: { isLast: true } };
export const Adding: Story = { args: { name: 'Acme SSO', added: false, adding: true } };
