import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { memberPickerOptions } from '@/mocks';
import { AddMappingDialog, type AddMappingDialogProps } from './AddMappingDialog';
import type { ProviderUserOption } from './ProviderUserPicker';

const users: ProviderUserOption[] = [
  { providerUserId: '4120938', login: 'kim-hale', displayName: 'Kim Hale' },
  { providerUserId: '5530121', login: 'jordan-wu', displayName: 'Jordan Wu' },
  { providerUserId: '6671804', login: 'mira-chen', displayName: 'Mira Chen' },
];
const kim = users[0] ?? null;
const member = memberPickerOptions[0] ?? null;

const args: AddMappingDialogProps = {
  provider: 'GitHub',
  orgName: 'Acme',
  providerUsers: {
    query: '',
    onQueryChange: fn(),
    options: users,
    state: { kind: 'idle' },
    picked: null,
    onPick: fn(),
  },
  members: {
    query: '',
    onQueryChange: fn(),
    options: memberPickerOptions,
    total: memberPickerOptions.length,
    hasMore: false,
    state: { kind: 'idle' },
    picked: null,
    onPick: fn(),
    onLoadMore: fn(),
  },
  typed: {
    allowed: true,
    active: false,
    value: '',
    lookingUp: false,
    onChange: fn(),
    onActiveChange: fn(),
    onLookUp: fn(),
  },
  reauthorization: null,
  errors: {},
  saving: false,
  onSubmit: fn(),
  onCancel: fn(),
};

const meta = {
  title: 'Components/AddMappingDialog',
  component: AddMappingDialog,
  parameters: { layout: 'fullscreen' },
  args,
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 680 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof AddMappingDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

const chosen = { providerUsers: { ...args.providerUsers, picked: kim }, members: { ...args.members, picked: member } };

export const Idle: Story = {};
export const ListLoading: Story = {
  args: { providerUsers: { ...args.providerUsers, options: [], state: { kind: 'loading' } } },
};
export const Searching: Story = {
  args: { providerUsers: { ...args.providerUsers, query: 'ki', state: { kind: 'searching' } } },
};
export const NoMatches: Story = {
  args: { providerUsers: { ...args.providerUsers, query: 'zzq', options: [] } },
};
export const ListError: Story = {
  args: { providerUsers: { ...args.providerUsers, options: [], state: { kind: 'error', onRetry: fn() } } },
};
export const Unmappable: Story = {
  args: {
    providerUsers: {
      ...args.providerUsers,
      options: [
        { providerUserId: '49699333', login: 'dependabot', displayName: 'Dependabot', unmappableReason: 'Bot account' },
        ...users,
      ],
    },
  },
};
export const TypedLookup: Story = {
  args: { typed: { ...args.typed, active: true, value: 'mira-chen', lookingUp: true } },
};
export const TypedNotFound: Story = {
  args: {
    typed: { ...args.typed, active: true, value: 'no-such-login' },
    errors: { providerUser: 'No GitHub user with that login or id.' },
  },
};
export const NoTypedFallback: Story = { args: { typed: { ...args.typed, allowed: false } } };
export const Reauthorization: Story = {
  args: { reauthorization: { connectionsHref: '/o/acme/settings/connections' } },
};
export const FieldErrors: Story = {
  args: {
    ...chosen,
    errors: {
      providerUser: 'That GitHub user is already mapped to Kim Hale.',
      user: 'That person is not a member of this organization.',
    },
  },
};
export const Saving: Story = { args: { ...chosen, saving: true } };
export const FormError: Story = { args: { ...chosen, formError: { requestId: 'req_01JD7Q3M8V2K' } } };
