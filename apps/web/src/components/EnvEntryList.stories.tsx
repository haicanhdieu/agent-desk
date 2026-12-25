import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn, userEvent, within } from 'storybook/test';
import {
  envLongHostsRow,
  envModeSecretRows,
  envPagedVariableRows,
  envSecretPolicies,
  envSecretRows,
  envVariableRows,
} from '@/mocks';
import { EnvEntryList, type EnvSaveError, type EnvSaveResult } from './EnvEntryList';

const done = (): EnvSaveResult => Promise.resolve(null);

const meta = {
  title: 'Components/EnvEntryList',
  component: EnvEntryList,
  parameters: { layout: 'padded' },
  args: {
    kind: 'variable',
    entries: envVariableRows,
    canWrite: true,
    onCreate: fn(done),
    onUpdate: fn(done),
    onRemove: fn(done),
    onRetry: fn(),
  },
  decorators: [
    (S) => (
      <div style={{ maxWidth: 880 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof EnvEntryList>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Variables: Story = {};
export const Secrets: Story = {
  args: { kind: 'secret', entries: envSecretRows, secretPolicy: envSecretPolicies.allowed },
};
export const Empty: Story = { args: { entries: [] } };
export const EmptySecrets: Story = { args: { kind: 'secret', entries: [] } };
export const Loading: Story = { args: { entries: [], loading: true } };
export const LoadingSecrets: Story = { args: { kind: 'secret', entries: [], loading: true } };
export const Error: Story = {
  args: {
    entries: [],
    loadError: { message: 'Could not load the environment. Reload to try again.', requestId: 'req_7f3a91c2' },
  },
};
export const Adding: Story = { args: { initial: { adding: true } } };
export const AddingSecret: Story = {
  args: { kind: 'secret', entries: envSecretRows, secretPolicy: envSecretPolicies.allowed, initial: { adding: true } },
};
export const Editing: Story = { args: { initial: { editing: 'DB_HOST' } } };
export const ReplacingSecret: Story = {
  args: {
    kind: 'secret',
    entries: envSecretRows,
    secretPolicy: envSecretPolicies.allowed,
    initial: { editing: 'NPM_TOKEN' },
  },
};
export const Saving: Story = { args: { initial: { editing: 'DB_HOST', saving: true } } };
export const Removing: Story = { args: { initial: { removing: 'DB_HOST' } } };

const serverError: EnvSaveError = {
  banner: { title: 'Internal server error', detail: 'Try again in a moment.', requestId: 'req_5b21d0e4' },
};
/** Save fails with a server error: Banner with the Request ID, typed input kept. */
export const RowError: Story = {
  args: {
    initial: { editing: 'DB_HOST' },
    onUpdate: fn(() => Promise.resolve(serverError)),
  },
  play: async ({ canvasElement }) => {
    await userEvent.click(within(canvasElement).getByRole('button', { name: 'Save' }));
  },
};
export const FieldError: Story = {
  args: { initial: { adding: true } },
  play: async ({ canvasElement }) => {
    const form = within(canvasElement).getByRole('group', { name: 'Add variable' });
    await userEvent.type(within(form).getByLabelText('Name'), '9_LIVES');
    await userEvent.click(within(form).getByRole('button', { name: 'Add variable' }));
  },
};
export const ReadOnly: Story = { args: { canWrite: false } };
export const ReadOnlySecrets: Story = {
  args: { kind: 'secret', entries: envSecretRows, secretPolicy: envSecretPolicies.allowed, canWrite: false },
};

const pageSize = 20;
/** Page 2 of 45 variables, with the page control under the list. */
export const Paged: Story = {
  args: {
    entries: envPagedVariableRows(45).slice(pageSize, pageSize * 2),
    total: 45,
    pagination: { page: 2, pageSize, total: 45, onPageChange: fn(), onPageSizeChange: fn() },
  },
};

const longName =
  'A_VERY_LONG_ENVIRONMENT_VARIABLE_NAME_THAT_KEEPS_GOING_AND_GOING_UNTIL_IT_HITS_THE_LIMIT_OF_THE_COLUMN';
const longValue =
  'postgres://user:pa55@db.internal.example.com:5432/invoicer?sslmode=require&application_name=agent-desk'.repeat(3);
/** Name and value truncate with an ellipsis and keep the full text in the title. */
export const LongNameAndValue: Story = {
  args: { entries: [...envVariableRows, { name: longName, value: longValue }] },
};

// Secret modes (credential broker): every story below is a secret list.
const secrets = (args: Story['args'] = {}): Story['args'] => ({
  kind: 'secret',
  entries: envModeSecretRows,
  secretPolicy: envSecretPolicies.allowed,
  ...args,
});
const formOf = (canvasElement: HTMLElement, name: string) => within(within(canvasElement).getByRole('group', { name }));

/** One row per mode: the label, and for Gateway the first host (+N). */
export const SecretModes: Story = { args: secrets() };

/** F1: Gateway picked, two sites, Bearer token, GET and HEAD ticked. */
export const AddingSecretGateway: Story = {
  args: secrets({
    initial: {
      adding: true,
      draft: {
        mode: 'gateway',
        hosts: ['registry.npmjs.org', 'npm.pkg.github.com'],
        methods: ['GET', 'HEAD'],
      },
    },
  }),
};

/** Gateway with no site and the URL parameter choice without its parameter name: field errors on submit, input kept. */
export const AddingSecretGatewayErrors: Story = {
  args: secrets({ initial: { adding: true, draft: { mode: 'gateway', choice: 'query', param: '' } } }),
  play: async ({ canvasElement }) => {
    const form = formOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'MIRROR_TOKEN');
    await userEvent.type(form.getByLabelText('Value'), 'mirror-0f3a91c2');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
};

/** A Gateway name that is not in capitals: the contract message on Name, nothing saved. */
export const AddingSecretGatewayBadName: Story = {
  args: secrets({ initial: { adding: true, draft: { mode: 'gateway', hosts: ['api.abc.com'] } } }),
  play: async ({ canvasElement }) => {
    const form = formOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'abc_token');
    await userEvent.type(form.getByLabelText('Value'), 'abc-0f3a91c2');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
};

/** Submit with no mode picked: "Pick how runs get this secret." */
export const AddingSecretNoMode: Story = {
  args: secrets({ initial: { adding: true } }),
  play: async ({ canvasElement }) => {
    const form = formOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'SENTRY_AUTH_TOKEN');
    await userEvent.type(form.getByLabelText('Value'), 'sntrys_51c2e0');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
};

/** F3, Owner only and the reader is not an org owner: Exposed disabled with its reason. */
export const AddingSecretExposedOwnerOnly: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.ownerOnly, initial: { adding: true } }),
};

/** F3, Forbidden: Exposed disabled with its reason; the Exposed row is marked "Turned off". */
export const AddingSecretExposedForbidden: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.forbidden, initial: { adding: true } }),
};

/** The policy read is still loading: Exposed disabled with no reason yet; Gateway and Setup only usable. */
export const AddingSecretPolicyLoading: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.loading, initial: { adding: true } }),
};

/** The policy read failed: Exposed disabled with its reason; the list still works. */
export const AddingSecretPolicyError: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.error, initial: { adding: true } }),
};

/** The org policy changed while the form was open: the API's 409 shows on the mode, input kept, value cleared. */
export const AddingSecretPolicyRefused: Story = {
  args: secrets({
    initial: { adding: true, draft: { mode: 'exposed' } },
    onCreate: fn(() =>
      Promise.resolve<EnvSaveError>({ field: { mode: 'Exposed secrets are turned off for this organization.' } }),
    ),
  }),
  play: async ({ canvasElement }) => {
    const form = formOf(canvasElement, 'Add secret');
    await userEvent.type(form.getByLabelText('Name'), 'SSH_DEPLOY_KEY');
    await userEvent.type(form.getByLabelText('Value'), 'ssh-ed25519-AAAAC3');
    await userEvent.click(form.getByRole('button', { name: 'Add secret' }));
  },
};

/** F4: a host added to a Gateway secret sends the value somewhere new: Value is required, with its help. */
export const EditingSecretNewDestination: Story = {
  args: secrets({
    initial: {
      editing: 'NPM_TOKEN',
      draft: { mode: 'gateway', hosts: ['registry.npmjs.org', 'registry.yarnpkg.com'], methods: ['GET', 'HEAD'] },
    },
  }),
  play: async ({ canvasElement }) => {
    await userEvent.click(formOf(canvasElement, 'Edit NPM_TOKEN').getByRole('button', { name: 'Save' }));
  },
};

/** A saved name that is not in capitals cannot move to Gateway: the contract message under the fixed Name. */
export const EditingSecretGatewayBadName: Story = {
  args: secrets({
    entries: [{ name: 'npm_token', meta: 'Set 2 days ago by kim-hale', mode: 'setup_only' }],
    initial: { editing: 'npm_token', draft: { mode: 'gateway', hosts: ['api.abc.com'] } },
  }),
  play: async ({ canvasElement }) => {
    const form = formOf(canvasElement, 'Edit npm_token');
    await userEvent.type(form.getByLabelText('New value'), 'abc-0f3a91c2');
    await userEvent.click(form.getByRole('button', { name: 'Save' }));
  },
};

/** F4: Exposed > Gateway needs the value again. */
export const EditingExposedToGatewayNeedsValue: Story = {
  args: secrets({
    initial: { editing: 'DB_PASSWORD', draft: { mode: 'gateway', hosts: ['api.example.com'] } },
  }),
};

/** F4: Exposed > Setup only is a narrowing change: Save works without a value. */
export const EditingExposedToSetupOnly: Story = {
  args: secrets({ initial: { editing: 'DB_PASSWORD', draft: { mode: 'setup_only' } } }),
};

/** F4: a host removed from a Gateway secret saves without a value. */
export const EditingGatewayNarrowing: Story = {
  args: secrets({
    initial: { editing: 'GITHUB_PACKAGES_TOKEN', draft: { hosts: ['npm.pkg.github.com', 'nuget.pkg.github.com'] } },
  }),
};

/** F4, Owner only, not an owner: the saved Exposed card stays picked and enabled for its own row. */
export const EditingExposedOwnerOnly: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.ownerOnly, initial: { editing: 'DB_PASSWORD' } }),
};

/** F4, Forbidden: no mode preselected, Exposed disabled, help to pick Gateway or Setup only. */
export const EditingExposedUnderForbidden: Story = {
  args: secrets({ secretPolicy: envSecretPolicies.forbidden, initial: { editing: 'DB_PASSWORD' } }),
};

/** Saving a mode change. */
export const SavingSecret: Story = {
  args: secrets({ initial: { editing: 'DB_PASSWORD', draft: { mode: 'setup_only' }, saving: true } }),
};

/** `setup:read` without `secret:update`: modes and hosts, no buttons. */
export const ReadOnlySecretsWithModes: Story = { args: secrets({ canWrite: false }) };

/** Forbidden: each Exposed row is marked "Turned off". */
export const ForbiddenRows: Story = { args: secrets({ secretPolicy: envSecretPolicies.forbidden }) };

/** Ten long hosts: the first one and +9, truncated, the full list in the title and sr text. */
export const LongHosts: Story = { args: secrets({ entries: [...envModeSecretRows, envLongHostsRow] }) };
