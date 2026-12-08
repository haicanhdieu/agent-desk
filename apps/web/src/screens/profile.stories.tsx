import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { projects, user } from '@/mocks';
import { linkedAccountFixtures, linkedAccountShowcase } from '@/mocks/dto/linkedAccounts';
import { providerFixtures } from '@/mocks/dto/providers';
import { profileSignInMethods } from '@/mocks/dto/signInMethods';
import { Profile as ProfileScreen, type ProfileProps } from './Profile';
import { Projects } from './Projects';
import { OrgShellFrame } from './orgShellFrame';
import { ShellFrame } from './shellFrame';
import { viewport } from './viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';

const meta = {
  title: 'Screens/Profile',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

const { githubWork } = linkedAccountShowcase;

/** The page in the shell without an organization: no switcher crumb and no side menu, breadcrumb "Profile". */
function Frame({ height = 900, children }: { height?: number; children: ReactNode }) {
  return (
    <ShellFrame height={height} topBar={{ user, crumbs: [{ label: 'Profile' }] }}>
      {children}
    </ShellFrame>
  );
}

const screen = (over: Partial<ProfileProps> = {}) => (
  <ProfileScreen
    state="ready"
    providers={providerFixtures}
    groups={linkedAccountFixtures}
    methods={profileSignInMethods}
    onRetry={noop}
    onLink={noop}
    onUnlink={noop}
    onAddMethod={noop}
    onRemoveMethod={noop}
    onConfirmUnlink={noop}
    onCancelUnlink={noop}
    unlink={null}
    {...over}
  />
);
const page = (over: Partial<ProfileProps> = {}) => <Frame>{screen(over)}</Frame>;

const confirming = { account: githubWork, providerId: 'github' } as const;

export const Profile: Story = {
  name: 'Profile: sign-in methods and linked accounts',
  render: () => page(),
};
export const ProfileLoading: Story = {
  name: 'Profile, loading',
  render: () => page({ state: 'loading' }),
};
export const ProfileError: Story = {
  name: 'Profile, failed to load',
  render: () => page({ state: 'error', requestId: REQUEST_ID }),
};
export const ProfileEmpty: Story = {
  name: 'Profile, nothing to link',
  render: () => page({ groups: [] }),
};
/** Sign-in methods only: accounts are no longer linked here. */
export const ProfileSignInOnly: Story = {
  name: 'Profile, sign-in methods only',
  render: () => page({ groups: [] }),
};
export const ProfileLinking: Story = {
  name: 'Profile, linking the first account',
  render: () => page({ linkingProviderId: 'gitlab' }),
};
export const ProfileLinkAnother: Story = {
  name: 'Profile, linking another account',
  render: () => page({ linkingProviderId: 'github' }),
};
export const ProfileLinkRefused: Story = {
  name: 'Profile, link refused: the account belongs to another user',
  render: () => page({ banner: { kind: 'linked_to_other', providerId: 'gitlab' } }),
};
export const ProfileLinkRefusedOwn: Story = {
  name: 'Profile, link refused: already linked to you',
  render: () => page({ banner: { kind: 'already_yours', login: githubWork.login } }),
};
export const ProfileUnavailable: Story = {
  name: 'Profile, a provider is unavailable',
  render: () => page({ unavailableProviderIds: ['jira'] }),
};
export const ProfileUnlinkConfirm: Story = {
  name: 'Profile, unlink asks first',
  render: () => page({ unlink: { ...confirming, phase: 'confirm' } }),
};
export const ProfileUnlinking: Story = {
  name: 'Profile, unlinking',
  render: () => page({ unlink: { ...confirming, phase: 'unlinking' } }),
};
export const ProfileUnlinkFailed: Story = {
  name: 'Profile, unlink failed',
  render: () => page({ unlink: { ...confirming, phase: 'failed', requestId: REQUEST_ID } }),
};
export const ProfileLastMethod: Story = {
  name: 'Profile, the last sign-in method cannot be removed',
  render: () => page({ methods: profileSignInMethods.map((m) => (m.added ? { ...m, last: true } : m)) }),
};
export const ProfileMethodAdding: Story = {
  name: 'Profile, adding a sign-in method',
  render: () => page({ addingMethodId: 'acme-sso' }),
};
export const ProfileMethodRemoveFailed: Story = {
  name: 'Profile, removing a sign-in method failed',
  render: () =>
    page({
      methods: profileSignInMethods.map((m) => ({ ...m, added: true })),
      banner: { kind: 'removeFailed', method: 'Acme SSO', requestId: REQUEST_ID },
    }),
};

/** The account menu on the projects page: name and email, then Profile, My invitations and Logout. */
export const ProfileAccountMenu: Story = {
  name: 'Account menu with Profile',
  render: () => (
    <OrgShellFrame viewer="owner" page="projects" crumbs={[{ label: 'Projects' }]}>
      <Projects
        projects={projects}
        newHref="#"
        canCreate
        settingsHref={() => '#settings'}
        switchToPollingHref={() => '#polling'}
      />
    </OrgShellFrame>
  ),
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: /^Account menu for/ }));
  },
};

export const ProfilePhone: Story = {
  name: 'Phone: profile, one column',
  globals: viewport(390, 844),
  render: () => (
    <div style={{ width: 390, height: 844 }}>
      <Frame height={844}>{screen()}</Frame>
    </div>
  ),
};
