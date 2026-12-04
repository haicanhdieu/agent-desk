import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { providerFixtures } from '@/mocks/dto/providers';
import { ConnectDialog } from './ConnectDialog';

const [github, , jira] = providerFixtures;
if (!github || !jira) throw new Error('provider fixtures lost GitHub or Jira');
const typed = { siteUrl: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev' };

const meta = {
  title: 'Components/ConnectDialog',
  component: ConnectDialog,
  parameters: { layout: 'fullscreen' },
  args: {
    provider: jira,
    open: true,
    saving: false,
    fieldErrors: {},
    formError: null,
    onSubmit: fn(),
    onRedirect: fn(),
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
/** Two ways: the person picks one, then Continue. */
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
export const FormError: Story = { args: { formError: { requestId: 'req_01JD7Q3M8V2K' }, initialFields: typed } };
export const FormErrorWithoutRequestId: Story = { args: { formError: { requestId: null }, initialFields: typed } };
