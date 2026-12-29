import type { Meta, StoryObj } from '@storybook/react-vite';
import { loginMethods, loginPlugins } from '@/mocks/dto/loginMethods';
import { guidedLoginPlugins } from '@/mocks/guides';
import { expect, userEvent, within } from 'storybook/test';
import { LoginMethodDialog, type LoginMethodDialogProps } from './LoginMethodDialog';

const noop = () => undefined;
const unguidedPlugins = loginPlugins.map((plugin) => ({ ...plugin, guide: undefined }));
const base: LoginMethodDialogProps = {
  plugins: { kind: 'ready', plugins: guidedLoginPlugins },
  mode: 'add',
  saving: false,
  fieldErrors: {},
  formError: null,
  onSubmit: noop,
  onClose: noop,
};
const dialog = (over: Partial<LoginMethodDialogProps> = {}) => <LoginMethodDialog {...base} {...over} />;

const meta = {
  title: 'Components/LoginMethodDialog',
  parameters: { layout: 'fullscreen' },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const PickPlugin: Story = { name: 'Step 1, pick a plugin', render: () => dialog() };
export const PickLoading: Story = {
  name: 'Step 1, plugins loading',
  render: () => dialog({ plugins: { kind: 'loading' } }),
};
export const PickEmpty: Story = {
  name: 'Step 1, no plugins',
  render: () => dialog({ plugins: { kind: 'ready', plugins: [] } }),
};
export const PickError: Story = {
  name: 'Step 1, plugins failed to load',
  render: () => dialog({ plugins: { kind: 'error', onRetry: noop, requestId: 'req_01JDQ2M4X8TR' } }),
};
export const FieldsGithub: Story = {
  name: 'Step 2, guidance and fields',
  render: () => dialog({ initialPluginId: 'github', initialStep: 'fields' }),
};
export const FieldsKeycloak: Story = {
  name: 'Step 2, plugin with more fields (scrolls)',
  render: () => dialog({ initialPluginId: 'keycloak', initialStep: 'fields' }),
};
export const FieldsGitlabOptional: Story = {
  name: 'Step 2, optional field with help',
  render: () => dialog({ initialPluginId: 'gitlab', initialStep: 'fields' }),
};
export const Saving: Story = {
  name: 'Step 2, saving (read only, not closable)',
  render: () =>
    dialog({
      initialPluginId: 'oidc',
      initialStep: 'fields',
      saving: true,
      initialValues: {
        name: 'Acme SSO',
        slug: 'oidc-acme',
        fields: { issuer: 'https://login.acme.example', clientId: 'agent-desk' },
      },
    }),
};
export const FieldErrors: Story = {
  name: 'Step 2, field errors',
  render: () =>
    dialog({
      initialPluginId: 'oidc',
      initialStep: 'fields',
      initialValues: { name: 'Acme SSO', slug: 'oidc-acme', fields: { issuer: 'http://login.acme.example' } },
      fieldErrors: { issuer: 'Issuer URL must start with https://.', clientId: 'Client ID is required.' },
    }),
};
export const NameTaken: Story = {
  name: 'Step 2, name already taken (409)',
  render: () =>
    dialog({
      initialPluginId: 'github',
      initialStep: 'fields',
      initialValues: { name: 'GitHub', slug: 'github-2' },
      fieldErrors: { name: 'A login method with this name already exists.' },
    }),
};
export const FormError: Story = {
  name: 'Step 2, server error banner',
  render: () =>
    dialog({
      initialPluginId: 'github',
      initialStep: 'fields',
      initialValues: { name: 'GitHub', slug: 'github', fields: { clientId: 'Iv1.8a61f9b3a7aba766' } },
      formError: { title: 'Internal server error', requestId: 'req_01JDQ2P7C5WN' },
    }),
};
export const EditStoredSecret: Story = {
  name: 'Edit, secret stored (Replace), slug read only',
  render: () => dialog({ mode: 'edit', method: loginMethods[1] }),
};
export const Embedded: Story = {
  name: 'Embedded in first-run setup, fields',
  render: () =>
    dialog({
      variant: 'embedded',
      initialPluginId: 'github',
      initialStep: 'fields',
      submitLabel: 'Set up login method',
    }),
};
/** The guide takes the slug typed in the form. */
export const GuideOpen: Story = {
  name: 'Step 2, guide open with the typed slug',
  render: () => dialog({ initialPluginId: 'github', initialStep: 'fields', initialValues: { slug: 'github-acme' } }),
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement.ownerDocument.body);
    await userEvent.click(canvas.getByRole('button', { name: 'Read the setup guide' }));
    await expect(await canvas.findByRole('dialog', { name: 'GitHub setup guide' })).toBeInTheDocument();
  },
};
export const NoGuide: Story = {
  name: 'Step 2, plugin with no guide',
  render: () =>
    dialog({ plugins: { kind: 'ready', plugins: unguidedPlugins }, initialPluginId: 'github', initialStep: 'fields' }),
};
