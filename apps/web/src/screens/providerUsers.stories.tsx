import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import type { UserMappingDto } from '@agentdesk/contracts';
import { AddMappingDialog, type AddMappingDialogProps } from '@/components/AddMappingDialog';
import type { ProviderUserMappingRowView } from '@/components/ProviderUserMappingRow';
import type { ProviderUserOption } from '@/components/ProviderUserPicker';
import type { SubNavProps } from '@/components/SubNav';
import { orgMenuFixtures, user } from '@/mocks';
import {
  pagedUserMappingFixtures,
  providerUserFixtures,
  unmappableProviderUsers,
  userMappingFixtures,
} from '@/mocks/dto/userMappings';
import type { MemberPickerOption } from '@/mocks/types';
import { harborOrg } from './orgShellFrame';
import { ProviderUsers as ProviderUsersScreen, type ProviderUsersProps } from './ProviderUsers';
import { ShellFrame } from './shellFrame';
import { viewport } from './viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';
const CONNECTIONS = '/o/harbor-labs/settings/connections';

const meta = {
  title: 'Screens/Provider users',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const github = { kind: 'github', name: 'GitHub' };

/** A mapping as the page's row shows it: the name, and under it the person's handle (the contract has no email). */
const rowOf = (m: UserMappingDto): ProviderUserMappingRowView => ({
  id: m.id,
  providerUserId: m.providerUserId,
  login: m.label,
  userName: m.user.name,
  userEmail: m.user.handle,
});
const rows = userMappingFixtures.map(rowOf);
const lastPage = pagedUserMappingFixtures.slice(20).map(rowOf);

/** The org menu with Connections active, as the page's route draws it. A member has Projects only. */
function menuOf(viewer: 'owner' | 'member'): SubNavProps {
  const base = orgMenuFixtures[viewer];
  if (viewer === 'member') return base;
  const connections = { label: 'Connections', href: CONNECTIONS, icon: 'key' as const, active: true };
  return {
    ...base,
    groups: base.groups.map((g) => {
      if (g.heading !== 'Settings' || !g.items) return g;
      const at = g.items.findIndex((it) => it.href.endsWith('/invitations')) + 1;
      return { ...g, items: [...g.items.slice(0, at), connections, ...g.items.slice(at)] };
    }),
  };
}

function Frame({
  viewer = 'owner',
  height = 900,
  children,
}: {
  viewer?: 'owner' | 'member';
  height?: number;
  children: ReactNode;
}) {
  return (
    <ShellFrame
      height={height}
      menuModel={menuOf(viewer)}
      topBar={{
        user,
        crumbs: [{ label: 'Connections', href: CONNECTIONS }, { label: 'GitHub' }, { label: 'Provider users' }],
        org: harborOrg,
      }}
    >
      {children}
    </ShellFrame>
  );
}

const page = (over: Partial<ProviderUsersProps> = {}, layer?: ReactNode, viewer: 'owner' | 'member' = 'owner') => (
  <Frame viewer={viewer}>
    <ProviderUsersScreen
      state="ready"
      provider={github}
      org="harbor-labs"
      mappings={rows}
      canCreate
      canDelete
      onAdd={noop}
      onRemove={noop}
      onRetry={noop}
      {...over}
    >
      {layer}
    </ProviderUsersScreen>
  </Frame>
);

// The Agent Desk people the second picker offers.
const people: MemberPickerOption[] = [
  { userId: 'user-kim', name: 'Kim Hale', handle: 'kim-hale' },
  { userId: 'user-priya', name: 'Priya Natarajan', handle: 'priya-n' },
  { userId: 'user-dana', name: 'Dana Lee', handle: 'dana-lee' },
  { userId: 'user-ben', name: 'Ben Okafor', handle: 'ben' },
];
const dana = people[2] ?? null;
const priya = people[1] ?? null;

const listed = (ids: string[]): ProviderUserOption[] =>
  providerUserFixtures
    .filter((u) => ids.includes(u.login))
    .map((u) => {
      const reason = unmappableProviderUsers[u.providerUserId];
      return { ...u, ...(reason ? { unmappableReason: reason } : {}) };
    });
const people4 = listed(['kim-hale', 'jordan-wu', 'mira-chen', 'priya-n']);
const priyaNatarajan = people4[3] ?? null;
const kim = people4[0] ?? null;

const dialogProps = (over: Partial<AddMappingDialogProps> = {}): AddMappingDialogProps => ({
  provider: 'GitHub',
  orgName: 'harbor-labs',
  providerUsers: {
    query: '',
    onQueryChange: noop,
    options: people4,
    state: { kind: 'idle' },
    picked: null,
    onPick: noop,
  },
  members: {
    query: '',
    onQueryChange: noop,
    options: people,
    total: people.length,
    hasMore: false,
    state: { kind: 'idle' },
    picked: null,
    onPick: noop,
    onLoadMore: noop,
  },
  typed: {
    allowed: true,
    active: false,
    value: '',
    lookingUp: false,
    onChange: noop,
    onActiveChange: noop,
    onLookUp: noop,
  },
  reauthorization: null,
  errors: {},
  saving: false,
  onSubmit: noop,
  onCancel: noop,
  ...over,
});
const dialog = (over: Partial<AddMappingDialogProps> = {}) => <AddMappingDialog {...dialogProps(over)} />;
const withPicked = (providerUser: ProviderUserOption | null, member: MemberPickerOption | null) => {
  const base = dialogProps();
  return {
    providerUsers: { ...base.providerUsers, picked: providerUser },
    members: { ...base.members, picked: member },
  };
};

export const ProviderUsers: Story = {
  name: 'Provider users, owner or admin: the mappings of a connection',
  render: () => page(),
};
export const ProviderUsersLoading: Story = {
  name: 'Provider users, loading',
  render: () => page({ state: 'loading', mappings: [] }),
};
export const ProviderUsersEmpty: Story = {
  name: 'Provider users, none mapped yet',
  render: () => page({ mappings: [] }),
};
export const ProviderUsersError: Story = {
  name: 'Provider users, failed to load',
  render: () => page({ state: 'error', mappings: [], requestId: REQUEST_ID }),
};
export const ProviderUsersForbidden: Story = {
  name: 'Provider users, no access',
  render: () =>
    page({ state: 'forbidden', mappings: [], projectsHref: '/o/harbor-labs/projects' }, undefined, 'member'),
};
export const ProviderUsersPaged: Story = {
  name: 'Provider users, second page of 26',
  render: () =>
    page({
      mappings: lastPage,
      page: { page: 2, pageSize: 20, total: 26, onPageChange: noop, onPageSizeChange: noop },
    }),
};
export const ProviderUsersReadOnly: Story = {
  name: 'Provider users, read only: no Add mapping, no Remove',
  render: () => page({ canCreate: false, canDelete: false }),
};
export const ProviderUsersNotWorking: Story = {
  name: 'Provider users, the connection no longer works',
  render: () => page({ state: 'notWorking', mappings: [], connectionsHref: CONNECTIONS }),
};
export const ProviderUsersMapped: Story = {
  name: 'Provider users, a mapping was added',
  render: () =>
    page({
      notice: { tone: 'ok', title: 'Mapped @kim-hale to Kim Hale.', onDismiss: noop },
    }),
};
export const ProviderUsersPhone: Story = {
  name: 'Phone: mappings as cards',
  globals: viewport(390, 844),
  render: () => (
    <div style={{ width: 390, height: 844 }}>
      <Frame height={844}>
        <ProviderUsersScreen
          state="ready"
          provider={github}
          org="harbor-labs"
          mappings={rows}
          canCreate
          canDelete
          onAdd={noop}
          onRemove={noop}
          onRetry={noop}
        />
      </Frame>
    </div>
  ),
};
export const ProviderUsersRemoveConfirm: Story = {
  name: 'Remove a mapping, confirm',
  render: () => page({ removeConfirm: { login: 'kim-hale', onConfirm: noop, onCancel: noop } }),
};
export const ProviderUsersRemoving: Story = {
  name: 'Remove a mapping, removing: the row is busy',
  render: () =>
    page({
      busyMappingId: rows[0]?.id ?? null,
      removeConfirm: { login: 'kim-hale', busy: true, onConfirm: noop, onCancel: noop },
    }),
};
export const ProviderUsersRemoveError: Story = {
  name: 'Remove a mapping, failed: the dialog stays',
  render: () =>
    page({
      removeConfirm: { login: 'kim-hale', error: { requestId: REQUEST_ID }, onConfirm: noop, onCancel: noop },
    }),
};

// The open list is part of these boards: the field is focused so its list shows.
const focusProviderField = ({ canvasElement }: { canvasElement: HTMLElement }) => {
  canvasElement.querySelector<HTMLInputElement>('input[role="combobox"]')?.focus();
};

export const ProviderUsersAdd: Story = {
  name: 'Map a GitHub user, the list',
  render: () => page({}, dialog()),
};
export const ProviderUsersAddLoading: Story = {
  name: 'Map a GitHub user, loading the list',
  render: () =>
    page({}, dialog({ providerUsers: { ...dialogProps().providerUsers, options: [], state: { kind: 'loading' } } })),
};
export const ProviderUsersAddSearch: Story = {
  name: 'Map a GitHub user, searching',
  play: focusProviderField,
  render: () =>
    page(
      {},
      dialog({
        providerUsers: {
          ...dialogProps().providerUsers,
          query: 'a',
          options: people4.slice(0, 3),
          state: { kind: 'searching' },
        },
      }),
    ),
};
export const ProviderUsersAddMember: Story = {
  name: 'Map a GitHub user, a GitHub user chosen, choosing the person',
  render: () => page({}, dialog(withPicked(kim, dana))),
};
export const ProviderUsersAddNoMatch: Story = {
  name: 'Map a GitHub user, no match',
  play: focusProviderField,
  render: () => page({}, dialog({ providerUsers: { ...dialogProps().providerUsers, query: 'zzq', options: [] } })),
};
export const ProviderUsersAddUnmappable: Story = {
  name: 'Map a GitHub user, bots and deleted users listed but disabled',
  play: focusProviderField,
  render: () =>
    page(
      {},
      dialog({
        providerUsers: {
          ...dialogProps().providerUsers,
          options: [...listed(['dependabot', 'agentdesk-bot', 'ghost']), ...listed(['kim-hale'])],
        },
      }),
    ),
};
export const ProviderUsersAddListError: Story = {
  name: 'Map a GitHub user, the list could not be loaded',
  render: () =>
    page(
      {},
      dialog({
        providerUsers: { ...dialogProps().providerUsers, options: [], state: { kind: 'error', onRetry: noop } },
      }),
    ),
};
export const ProviderUsersAddReauth: Story = {
  name: 'Map a GitHub user, GitHub no longer accepts the connection',
  render: () => page({}, dialog({ reauthorization: { connectionsHref: CONNECTIONS } })),
};
export const ProviderUsersAddTyped: Story = {
  name: 'Map a GitHub user, typed login, looking up',
  render: () =>
    page({}, dialog({ typed: { ...dialogProps().typed, active: true, value: 'mira-chen', lookingUp: true } })),
};
export const ProviderUsersAddNotFound: Story = {
  name: 'Map a GitHub user, typed login not found',
  render: () =>
    page(
      {},
      dialog({
        typed: { ...dialogProps().typed, active: true, value: 'no-such-login' },
        errors: { providerUser: 'No GitHub user with that login or id.' },
      }),
    ),
};
export const ProviderUsersAddFieldErrors: Story = {
  name: 'Map a GitHub user, field errors',
  render: () =>
    page(
      {},
      dialog({
        ...withPicked(listed(['dependabot'])[0] ?? null, dana),
        errors: {
          providerUser: 'This account cannot be mapped. Bots, app accounts and deleted users have no usable id.',
          user: 'That person is not a member of this organization.',
        },
      }),
    ),
};
export const ProviderUsersAddAlreadyMapped: Story = {
  name: 'Map a GitHub user, already mapped',
  render: () =>
    page(
      {},
      dialog({
        ...withPicked(kim, dana),
        errors: { providerUser: 'That GitHub user is already mapped to Kim Hale.' },
      }),
    ),
};
export const ProviderUsersAddSaving: Story = {
  name: 'Map a GitHub user, saving',
  render: () => page({}, dialog({ ...withPicked(priyaNatarajan, priya), saving: true })),
};
export const ProviderUsersAddFormError: Story = {
  name: 'Map a GitHub user, save failed: the choices stay',
  render: () => page({}, dialog({ ...withPicked(priyaNatarajan, priya), formError: { requestId: REQUEST_ID } })),
};
