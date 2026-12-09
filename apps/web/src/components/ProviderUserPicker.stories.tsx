import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { ProviderUserPicker, type ProviderUserOption, type ProviderUserPickerProps } from './ProviderUserPicker';

const users: ProviderUserOption[] = [
  { providerUserId: '4120938', login: 'kim-hale', displayName: 'Kim Hale' },
  { providerUserId: '5530121', login: 'jordan-wu', displayName: 'Jordan Wu' },
  { providerUserId: '6671804', login: 'mira-chen', displayName: 'Mira Chen' },
];
const unmappable: ProviderUserOption[] = [
  { providerUserId: '49699333', login: 'dependabot', displayName: 'Dependabot', unmappableReason: 'Bot account' },
  {
    providerUserId: '80211456',
    login: 'agentdesk-bot',
    displayName: 'Agent Desk app',
    unmappableReason: 'App account',
  },
  { providerUserId: '10137', login: 'ghost', displayName: 'Deleted user', unmappableReason: 'Deleted user' },
];

const meta = {
  title: 'Components/ProviderUserPicker',
  component: ProviderUserPicker,
  parameters: { layout: 'padded' },
  args: {
    provider: 'GitHub',
    query: '',
    options: users,
    state: { kind: 'idle' },
    picked: null,
    onQueryChange: fn(),
    onPick: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ width: 420, minHeight: 280 }}>
        <S />
      </div>
    ),
  ],
  render: (args) => <OpenPicker {...args} />,
  // The list opens on focus, so the stories focus the field to show it open.
  play: ({ canvasElement }) => {
    canvasElement.querySelector('input')?.focus();
  },
} satisfies Meta<typeof ProviderUserPicker>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Keeps typing and picking live around the controlled picker. */
function OpenPicker(args: ProviderUserPickerProps) {
  const [query, setQuery] = useState(args.query);
  const [picked, setPicked] = useState<ProviderUserOption | null>(args.picked);
  return (
    <ProviderUserPicker
      {...args}
      id="story-provider-user-picker"
      query={query}
      picked={picked}
      onQueryChange={(q) => {
        setQuery(q);
        setPicked(null);
        args.onQueryChange(q);
      }}
      onPick={(o) => {
        setPicked(o);
        setQuery('');
        args.onPick(o);
      }}
    />
  );
}

export const Results: Story = {};
export const Selected: Story = { args: { picked: users[0] ?? null } };
export const Loading: Story = { args: { options: [], state: { kind: 'loading' } } };
export const Searching: Story = { args: { query: 'ki', state: { kind: 'searching' } } };
export const NoMatch: Story = { args: { query: 'zzq', options: [] } };
export const Unmappable: Story = { args: { options: [...unmappable, ...users] } };
export const Invalid: Story = { args: { invalid: true } };
export const ReadOnly: Story = { args: { picked: users[0] ?? null, readOnly: true } };
