import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, userEvent, within } from 'storybook/test';
import { acmeBoard, providerFixtures, trelloManaged } from '../mocks/dto/providers';
import { ConnectDialog } from '@/components/ConnectDialog';

const [github, , jira] = providerFixtures;
if (!github || !jira) throw new Error('provider fixtures lost GitHub or Jira');
const typed = { siteUrl: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };
const appTyped = { appId: '1234567', slug: 'harbor-labs-desk' };
const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----\n';

const meta = {
  title: 'Next/jira-connector-parity/Components/ConnectDialog',
  component: ConnectDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    provider: jira,
    open: true,
    saving: false,
    fieldErrors: {},
    formError: null,
    onSubmit: fn(),
    onStart: fn(),
    onClose: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ position: 'relative', minHeight: 520 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof ConnectDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

/** One way to connect: straight to its fields. */
export const Fields: Story = {};
/** Two ways: the person picks one, then Continue. GitHub names the App method and the token method. */
export const MethodChoice: Story = { args: { provider: github } };
/** The form method picked on the second step. */
export const MethodChoiceForm: Story = {
  args: { provider: github, initialMethod: 'pat' },
};
export const FieldErrors: Story = {
  args: {
    initialFields: { siteUrl: 'your-team' },
    fieldErrors: {
      siteUrl: 'Enter a full URL, like https://your-team.atlassian.net.',
      email: 'Enter an email address.',
      token: 'Enter the API token.',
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
  args: { provider: trelloManaged, initialMethod: 'api-key', webhookConfigured: true },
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
/** Reconnect: the same dialog on the fields step, non-secret fields empty (display values are never prefilled). */
export const AppReconnect: Story = { args: { provider: github, initialMethod: 'app' } };
