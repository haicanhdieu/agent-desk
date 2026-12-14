import type { ReactNode } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { userEvent, within } from 'storybook/test';
import { projects, user } from '../mocks';
import { profileSignInMethods } from '../mocks/dto/signInMethods';
import { Profile as ProfileScreen, type ProfileProps } from './Profile';
import { Projects } from '@/screens/Projects';
import { OrgShellFrame } from '@/screens/orgShellFrame';
import { ShellFrame } from '@/screens/shellFrame';
import { viewport } from '@/screens/viewports';

const noop = () => undefined;
const REQUEST_ID = 'req_01JD7Q3M8V2K';

const meta = {
  title: 'Next/login-provider-plugins/Screens/Profile',
  parameters: { layout: 'fullscreen' },
  globals: viewport(1440, 900),
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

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
    methods={profileSignInMethods}
    onRetry={noop}
    onAddMethod={noop}
    onRemoveMethod={noop}
    {...over}
  />
);
const page = (over: Partial<ProfileProps> = {}) => <Frame>{screen(over)}</Frame>;

export const Profile: Story = {
  name: 'Profile: sign-in methods',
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
/** Sign-in methods only: accounts are no longer linked here. */
export const ProfileSignInOnly: Story = {
  name: 'Profile, sign-in methods only',
  render: () => page(),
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
