import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { acmeBoard, trelloManaged } from '../mocks/dto/providers';
import { guidedProviderFixtures } from '@/mocks/guides';
import { ConnectPane } from './ConnectPane';

const [github, gitlab, jira] = guidedProviderFixtures;
if (!github || !gitlab || !jira) throw new Error('provider fixtures lost GitHub, GitLab or Jira');
const typed = { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };
const appTyped = { appId: '1234567', slug: 'harbor-labs-desk' };
const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

const meta = {
  title: 'Components/ConnectPane',
  component: ConnectPane,
  parameters: { layout: 'fullscreen' },
  args: {
    mode: 'add',
    providers: guidedProviderFixtures.slice(0, 4),
    provider: jira,
    onPick: fn(),
    onBack: fn(),
    saving: false,
    fieldErrors: {},
    formError: null,
    onSubmit: fn(),
    onStart: fn(),
    onClose: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ display: 'flex', justifyContent: 'flex-end', height: 640 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectPane>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Add, first step: the plugin choices with logo, name and what each is used for. */
export const PluginStep: Story = { args: { provider: null } };
/** The header names the plugin on the method step: logo and name beside "Add connection" (GitHub has a logo). */
export const HeaderMethodStepLogo: Story = { args: { provider: github } };
/** The same header on a fields step. */
export const HeaderFieldsStepLogo: Story = { args: { provider: github, initialMethod: 'pat' } };
/** A plugin with no logo: initials in the same tile, then the name, on the method step. */
export const HeaderMethodStepInitials: Story = { args: { provider: { ...github, logo: null } } };
/** And on a fields step. */
export const HeaderFieldsStepInitials: Story = {
  args: { provider: { ...github, logo: null, displayName: 'Fake Board' }, initialMethod: 'pat' },
};
/** Add, no plugin installed on this deployment. */
export const NoPluginsInstalled: Story = { args: { provider: null, providers: [] } };
/** Reconnect: the saved method's fields, titled "Reconnect <name>", no Back and no plugin choices. */
export const Reconnect: Story = { args: { mode: 'reconnect', onBack: undefined } };
/** One way to connect: straight to its fields, with Back to the plugin choices. */
export const Fields: Story = {};
/** Two ways: the person picks one, then Continue. GitHub names the App method and the token method. */
export const MethodChoice: Story = { args: { provider: github } };
/** The form method picked on the second step. */
export const MethodChoiceForm: Story = {
  args: { provider: github, initialMethod: 'pat' },
};
export const FieldErrors: Story = {
  args: {
    initialFields: { site: 'https://your-team.atlassian.net/jira' },
    fieldErrors: {
      site: 'Enter your Atlassian Cloud address, like https://your-team.atlassian.net, with no path or port.',
      email: 'Enter the account email.',
      apiToken: 'Enter the API token.',
    },
  },
};
export const Saving: Story = { args: { saving: true, initialFields: typed } };

/** The Trello-shaped manager: allowed origin and field help, from the provider DTO. */
export const OriginAndHelp: Story = { args: { provider: trelloManaged, initialMethod: 'api-key' } };
/** No API key yet: the Create token link is absent and a hint says why. */
export const LinkAbsentWithHint: Story = { args: { provider: trelloManaged, initialMethod: 'api-key' } };
/** The key is typed: the Create token link shows, with the key in its address. */
export const LinkAfterKey: Story = {
  args: { provider: trelloManaged, initialMethod: 'api-key', initialFields: { key: 'a1b2c3d4e5f60718' } },
};
/** The provider named the field it refused: the message sits on that field. */
export const RefusedField: Story = {
  args: {
    provider: trelloManaged,
    initialMethod: 'api-key',
    initialFields: { key: 'a1b2c3d4e5f60718' },
    refusedField: 'token',
    fieldErrors: {
      token: 'Trello refused this token. Create it with Create token on Trello; the Secret is not the token.',
    },
  },
};
/** The provider refused and named no field: the provider's own title and body show in the banner. */
export const RefusedBanner: Story = {
  args: {
    provider: trelloManaged,
    initialMethod: 'api-key',
    initialFields: { key: 'a1b2c3d4e5f60718' },
    error: 'refused',
    formError: { requestId: null },
  },
};
/** The provider could not be reached. */
export const Unreachable: Story = {
  args: {
    provider: trelloManaged,
    initialMethod: 'api-key',
    initialFields: { key: 'a1b2c3d4e5f60718' },
    error: 'unavailable',
    formError: { requestId: 'req_01JD7Q3M8V2K' },
  },
};
/** Reconnecting a connection that has a webhook: a note says the webhook stays. */
export const ReconnectNote: Story = {
  args: {
    mode: 'reconnect',
    onBack: undefined,
    provider: trelloManaged,
    initialMethod: 'api-key',
    webhookConfigured: true,
  },
};
export const ManagedSaving: Story = {
  args: {
    provider: trelloManaged,
    initialMethod: 'api-key',
    initialFields: { key: 'a1b2c3d4e5f60718' },
    saving: true,
  },
};
/** A made-up provider with no help, link or refusal text: nothing of Trello shows. */
export const MadeUpWithoutHelp: Story = {
  args: { provider: acmeBoard, initialMethod: 'api-key', error: 'other', formError: { requestId: null } },
};
export const FormError: Story = { args: { formError: { requestId: 'req_01JD7Q3M8V2K' }, initialFields: typed } };
export const FormErrorWithoutRequestId: Story = { args: { formError: { requestId: null }, initialFields: typed } };

/** The GitHub App method: the setup fields the plugin declares, with a private key file pick and "Continue to GitHub". */
export const AppFields: Story = { args: { provider: github, initialMethod: 'app' } };
/** The private key picked: only the file name shows. */
export const AppFilePicked: Story = {
  args: { provider: github, initialMethod: 'app', initialFields: appTyped },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.upload(
      canvas.getByLabelText('Private key'),
      new File([pem], 'harbor-labs-desk.private-key.pem', { type: 'text/plain' }),
    );
    await expect(await canvas.findByText('harbor-labs-desk.private-key.pem')).toBeInTheDocument();
  },
};
/** Continue with nothing filled in: each field says what is missing, in the plugin's words. */
export const AppFieldErrors: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    fieldErrors: {
      appId: 'Enter the numeric App ID.',
      slug: 'Enter the App slug.',
      privateKey: 'Choose the private key file (.pem) for this App.',
    },
  },
};
/** The server refused the key for this App: the file is cleared, the App ID and slug stay. */
export const AppKeyMismatch: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    initialFields: appTyped,
    fieldErrors: { slug: 'This slug does not match the App ID.' },
  },
};
/** On the way to GitHub: fields read only, the button says "Continuing to GitHub…". */
export const AppRedirecting: Story = {
  args: { provider: github, initialMethod: 'app', initialFields: appTyped, saving: true },
};
export const AppFormError: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    initialFields: appTyped,
    formError: { requestId: 'req_01JD7Q3M8V2K' },
  },
};
/** Reconnect: the same pane on the fields step, non-secret fields empty (display values are never prefilled). */
export const AppReconnect: Story = {
  args: { mode: 'reconnect', onBack: undefined, provider: github, initialMethod: 'app' },
};

/** Jira: each field has a help line and the API token field has the Create an API token link; the help names the scopes a scoped token needs. */
export const JiraHelpAndLink: Story = { args: { provider: jira } };
/** Jira refused the email or token (401): the message sits on the API token field, the secret is cleared. */
export const JiraRefusedApiToken: Story = {
  args: {
    provider: jira,
    initialFields: typed,
    refusedField: 'apiToken',
    fieldErrors: { apiToken: 'Jira refused the email or token. Check both; Jira does not say which one is wrong.' },
  },
};
/** Jira answered 403 or a CAPTCHA lockout: a banner for the whole form, no field message. */
export const JiraRefusedBanner: Story = {
  args: { provider: jira, initialFields: typed, error: 'refused', formError: { requestId: null } },
};
/** Jira did not answer: the "did not answer" banner, not "refused". */
export const JiraUnreachable: Story = {
  args: { provider: jira, initialFields: typed, error: 'unavailable', formError: { requestId: 'req_01JD7Q3M8V2K' } },
};
/** Jira is connected by hand: reconnecting shows no "removes the webhook" note, even with a webhook saved. */
export const JiraReconnectNoNote: Story = {
  args: { provider: jira, initialFields: typed, webhookConfigured: true },
};

const installPage = 'https://github.com/apps/harbor-labs-desk/installations/new';
/** Started: the provider is open in another tab and this pane connects by itself once the person is done there. */
export const WaitingForProvider: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    waiting: { step: 'waiting', url: installPage, opened: true, silent: false },
  },
};
/** The browser blocked the new tab: the button here is the way there. */
export const WaitingTabBlocked: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    waiting: { step: 'waiting', url: installPage, opened: false, silent: false },
  },
};
/** The provider did not answer the last read. */
export const WaitingProviderSilent: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    waiting: { step: 'waiting', url: installPage, opened: true, silent: true },
  },
};
/** The first read or the completion got no answer and is sent again: nothing for the person to open. */
export const WaitingTryingAgain: Story = {
  args: { provider: github, initialMethod: 'app', waiting: { step: 'retrying' } },
};
/** A member asked for the install: an owner of the account has to approve it. */
export const WaitingForApproval: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    waiting: { step: 'approval', url: installPage, opened: true, silent: false },
  },
};
/** The optional client id and secret are filled in, so the person confirms at the provider first. */
export const WaitingForConfirmation: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    initialFields: { ...appTyped, clientId: 'Iv1.8a61f9b3a7aba766' },
    waiting: { step: 'confirm', url: 'https://github.com/login/oauth/authorize', opened: true, silent: false },
  },
};
/** The App is on several accounts: the person picks one. */
export const ChooseAccount: Story = {
  args: {
    provider: github,
    initialMethod: 'app',
    waiting: {
      step: 'choose',
      url: installPage,
      accounts: [
        { id: '1001', name: 'harbor-labs' },
        { id: '1002', name: 'kim-hale' },
      ],
    },
  },
};

/** The guide open over the pane: Close or Escape returns to the form as it was. */
export const GuideOpen: Story = {
  args: { initialFields: typed },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Read the setup guide' }));
    await expect(await canvas.findByRole('dialog', { name: 'Jira setup guide' })).toBeInTheDocument();
  },
};
/** A plugin with no guide: no line and no button. */
export const NoGuide: Story = {
  args: { provider: { ...jira, connect: jira.connect.map((m) => ({ ...m, guide: undefined })) } },
};

const openGuide = async (canvasElement: HTMLElement, title: string) => {
  const canvas = within(canvasElement.ownerDocument.body);
  await userEvent.click(canvas.getByRole('button', { name: 'Read the setup guide' }));
  await canvas.findByRole('dialog', { name: title });
};
const pickMethod = (canvasElement: HTMLElement, name: RegExp) =>
  userEvent.click(within(canvasElement.ownerDocument.body).getByRole('radio', { name }));

/** GitHub App selected: the button opens the App guide. */
export const GitHubAppGuide: Story = {
  args: { provider: github },
  play: async ({ canvasElement }) => {
    await openGuide(canvasElement, 'GitHub setup guide: GitHub App');
  },
};
/** Personal access token selected: the button opens the token guide, with no App steps. */
export const GitHubTokenGuide: Story = {
  args: { provider: github },
  play: async ({ canvasElement }) => {
    await pickMethod(canvasElement, /Personal access token/);
    await openGuide(canvasElement, 'GitHub setup guide: Personal access token');
  },
};
export const GitLabBotGuide: Story = {
  args: { provider: gitlab },
  play: async ({ canvasElement }) => {
    await openGuide(canvasElement, 'GitLab setup guide: Bot account');
  },
};
export const GitLabTokenGuide: Story = {
  args: { provider: gitlab },
  play: async ({ canvasElement }) => {
    await pickMethod(canvasElement, /Personal access token/);
    await openGuide(canvasElement, 'GitLab setup guide: Personal access token');
  },
};
