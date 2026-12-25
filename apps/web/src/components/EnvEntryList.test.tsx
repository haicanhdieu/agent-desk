import { composeStories } from '@storybook/react-vite';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { GatewaySpec } from '@agentdesk/contracts';
import { EnvEntryList, type EnvEntryListProps, type EnvEntryRow, type EnvSaveError } from './EnvEntryList';
import * as storyModule from './EnvEntryList.stories';

const vars = [
  { name: 'ASPNETCORE_ENVIRONMENT', value: 'Development' },
  { name: 'DB_HOST', value: 'db.internal' },
  { name: 'EMPTY_ONE', value: '' },
];
// Every secret the API sends has a mode; the ones saved before the upgrade are Exposed.
const secrets: EnvEntryRow[] = [
  { name: 'NPM_TOKEN', meta: 'Set 2 days ago by kim-hale', mode: 'exposed' },
  { name: 'NUGET_KEY', meta: 'Set just now by kim-hale', mode: 'exposed' },
];

type Save = Promise<EnvSaveError | null>;
const ok = (): Save => Promise.resolve(null);

function setup(over: Partial<EnvEntryListProps> = {}) {
  const props: EnvEntryListProps = {
    kind: 'variable',
    entries: vars,
    canWrite: true,
    onCreate: vi.fn(ok),
    onUpdate: vi.fn(ok),
    onRemove: vi.fn(ok),
    ...over,
  };
  const user = userEvent.setup();
  const view = render(<EnvEntryList {...props} />);
  return { props, user, ...view };
}

const btn = (name: string) => screen.getByRole('button', { name });
const addGroup = (name: string) => screen.getByRole('group', { name });

describe('EnvEntryList rows', () => {
  it('shows each variable with its name and value, and Empty for an empty value', () => {
    setup();
    const list = screen.getByRole('list', { name: 'Environment variables' });
    expect(within(list).getByText('DB_HOST')).toBeInTheDocument();
    expect(within(list).getByText('db.internal')).toBeInTheDocument();
    expect(within(list).getByText('Empty')).toBeInTheDocument();
  });

  it('shows secrets with the mask, hidden text and meta, and never a value', () => {
    setup({ kind: 'secret', entries: secrets });
    const list = screen.getByRole('list', { name: 'Secrets' });
    expect(within(list).getByText('NPM_TOKEN')).toBeInTheDocument();
    expect(within(list).getByText('Set 2 days ago by kim-hale')).toBeInTheDocument();
    expect(within(list).getAllByText('Value hidden')).toHaveLength(2);
    expect(list.querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it('carries the entry name in the button names', () => {
    setup();
    expect(btn('Edit DB_HOST')).toBeInTheDocument();
    expect(btn('Remove DB_HOST')).toBeInTheDocument();
  });

  it('names the secret button Edit', () => {
    setup({ kind: 'secret', entries: secrets });
    expect(btn('Edit NPM_TOKEN')).toBeInTheDocument();
    expect(btn('Remove NPM_TOKEN')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Replace/ })).toBeNull();
  });

  it('shows the total in the header', () => {
    setup({ total: 12 });
    expect(screen.getByText('12 variables')).toBeInTheDocument();
  });

  it('hides Add, Edit, Replace and Remove without write permission', () => {
    const { unmount } = setup({ canWrite: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('db.internal')).toBeInTheDocument();
    unmount();
    setup({ kind: 'secret', entries: secrets, canWrite: false });
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.getByText('NPM_TOKEN')).toBeInTheDocument();
  });
});

describe('EnvEntryList states', () => {
  it.each([
    ['variable', 'Loading variables'],
    ['secret', 'Loading secrets'],
  ] as const)('shows %s loading as a busy status', (kind, text) => {
    setup({ kind, entries: [], loading: true });
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
  });

  it.each([
    ['variable', 'No environment variables yet. Add one to pass a setting to every run.'],
    ['secret', 'No secrets yet. Add one for the tokens and passwords your setup or agent needs.'],
  ] as const)('shows the %s empty text', (kind, text) => {
    setup({ kind, entries: [] });
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('shows a load error with the Request ID and Retry', async () => {
    const onRetry = vi.fn();
    const { user } = setup({
      entries: [],
      loadError: { message: 'Could not load the environment. Reload to try again.', requestId: 'req_123' },
      onRetry,
    });
    expect(screen.getByText('Could not load the environment. Reload to try again.')).toBeInTheDocument();
    expect(screen.getByText(/req_123/)).toBeInTheDocument();
    await user.click(btn('Retry'));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/No environment variables yet/)).toBeNull();
  });

  it('shows the pagination control only with rows and no loading or error', () => {
    const pagination = { page: 1, pageSize: 20 as const, total: 45, onPageChange: vi.fn(), onPageSizeChange: vi.fn() };
    const { unmount } = setup({ pagination });
    expect(screen.getByRole('navigation', { name: 'Pagination' })).toBeInTheDocument();
    unmount();
    const a = setup({ pagination, entries: [] });
    expect(screen.queryByRole('navigation')).toBeNull();
    a.unmount();
    const b = setup({ pagination, loading: true });
    expect(screen.queryByRole('navigation')).toBeNull();
    b.unmount();
    setup({ pagination, loadError: { message: 'x' } });
    expect(screen.queryByRole('navigation')).toBeNull();
  });
});

describe('EnvEntryList add', () => {
  it('submits name and value, closes the form and focuses the Add button', async () => {
    const { user, props } = setup();
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), 'AWS_REGION');
    await user.type(within(form).getByLabelText('Value'), 'eu-west-1');
    await user.click(within(form).getByRole('button', { name: 'Add variable' }));
    expect(props.onCreate).toHaveBeenCalledWith({ name: 'AWS_REGION', value: 'eu-west-1' });
    expect(screen.queryByRole('group', { name: 'Add variable' })).toBeNull();
    expect(btn('Add variable')).toHaveFocus();
  });

  it('shows the contract message on Name for an invalid name and keeps the typed input', async () => {
    const { user, props } = setup();
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), '9bad');
    await user.type(within(form).getByLabelText('Value'), 'keep-me');
    await user.click(within(form).getByRole('button', { name: 'Add variable' }));
    const name = within(form).getByLabelText('Name');
    expect(within(form).getByText('Use letters, digits and _, and do not start with a digit.')).toBeInTheDocument();
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveValue('9bad');
    expect(within(form).getByLabelText('Value')).toHaveValue('keep-me');
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('shows a server field error on Name', async () => {
    const onCreate = vi.fn((): Save =>
      Promise.resolve({
        field: { name: 'DB_HOST already exists. A name can be used once, as a variable or a secret.' },
      }),
    );
    const { user } = setup({ onCreate });
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), 'DB_HOST');
    await user.click(within(form).getByRole('button', { name: 'Add variable' }));
    expect(await within(form).findByText(/DB_HOST already exists/)).toBeInTheDocument();
    expect(within(form).getByLabelText('Name')).toHaveValue('DB_HOST');
  });

  it('shows a banner error with title, detail and Request ID, keeping the input', async () => {
    const onCreate = vi.fn((): Save =>
      Promise.resolve({
        banner: { title: 'Too many entries', detail: 'This project has 500 entries.', requestId: 'req_9' },
      }),
    );
    const { user } = setup({ onCreate });
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), 'NEW_ONE');
    await user.click(within(form).getByRole('button', { name: 'Add variable' }));
    expect(await within(form).findByText('Too many entries')).toBeInTheDocument();
    expect(within(form).getByText('This project has 500 entries.')).toBeInTheDocument();
    expect(within(form).getByText(/req_9/)).toBeInTheDocument();
    expect(within(form).getByLabelText('Name')).toHaveValue('NEW_ONE');
  });

  it('sends one request when the submit button is pressed twice', async () => {
    let release: (v: EnvSaveError | null) => void = () => undefined;
    const onCreate = vi.fn((): Save => new Promise((r) => (release = r)));
    const { user } = setup({ onCreate });
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), 'ONCE');
    const submit = within(form).getByRole('button', { name: 'Add variable' });
    await user.dblClick(submit);
    expect(onCreate).toHaveBeenCalledTimes(1);
    expect(within(form).getByRole('button', { name: 'Saving…' })).toBeDisabled();
    release(null);
  });

  it('closes the form on Cancel and returns focus to Add', async () => {
    const { user } = setup();
    await user.click(btn('Add variable'));
    await user.click(within(addGroup('Add variable')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('group', { name: 'Add variable' })).toBeNull();
    expect(btn('Add variable')).toHaveFocus();
  });
});

describe('EnvEntryList Escape', () => {
  it('cancels the Add form on Escape, drops the typed text and returns focus to Add', async () => {
    const { user, props } = setup();
    await user.click(btn('Add variable'));
    await user.type(within(addGroup('Add variable')).getByLabelText('Name'), 'TYPED');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('group', { name: 'Add variable' })).toBeNull();
    expect(btn('Add variable')).toHaveFocus();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('cancels the secret edit form on Escape and returns focus to the row Edit button', async () => {
    const { user, props } = setup({ kind: 'secret', entries: secrets });
    await user.click(btn('Edit NPM_TOKEN'));
    await user.type(screen.getByLabelText('New value'), 'half-typed');
    await user.keyboard('{Escape}');
    expect(screen.queryByLabelText('New value')).toBeNull();
    expect(btn('Edit NPM_TOKEN')).toHaveFocus();
    expect(props.onUpdate).not.toHaveBeenCalled();
  });

  it('ignores Escape while a save is pending, so the late success cannot close a later form', async () => {
    let resolve: (v: EnvSaveError | null) => void = () => {};
    const onCreate = vi.fn(() => new Promise<EnvSaveError | null>((r) => (resolve = r)));
    const { user } = setup({ onCreate });
    await user.click(btn('Add variable'));
    await user.type(within(addGroup('Add variable')).getByLabelText('Name'), 'FIRST');
    await user.keyboard('{Enter}');
    expect(onCreate).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(addGroup('Add variable')).toBeInTheDocument();
    resolve(null);
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Add variable' })).toBeNull());
    await user.click(btn('Add variable'));
    await user.type(within(addGroup('Add variable')).getByLabelText('Name'), 'SECOND');
    expect(within(addGroup('Add variable')).getByLabelText('Name')).toHaveValue('SECOND');
  });
});

describe('EnvEntryList secret entry', () => {
  it('uses a password input that starts empty, with help and a Show value toggle', async () => {
    const { user, props } = setup({ kind: 'secret', entries: secrets });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    const value = within(form).getByLabelText('Value');
    expect(value).toHaveAttribute('type', 'password');
    expect(value).toHaveAttribute('autocomplete', 'new-password');
    expect(value).toHaveValue('');
    expect(within(form).getByText('At least 6 characters.')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Show value' }));
    expect(value).toHaveAttribute('type', 'text');
    expect(within(form).getByRole('button', { name: 'Hide value' })).toBeInTheDocument();
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(value, 'abc');
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    expect(within(form).getByText('Too short to hide in logs.')).toBeInTheDocument();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('opens Edit with an empty New value, Save disabled while blank, and returns focus to Edit', async () => {
    const { user, props } = setup({ kind: 'secret', entries: secrets });
    await user.click(btn('Edit NPM_TOKEN'));
    const input = screen.getByLabelText('New value');
    expect(input).toHaveValue('');
    expect(input).toHaveAttribute('type', 'password');
    expect(btn('Save')).toBeDisabled();
    await user.type(input, 'brand-new-secret');
    await user.click(btn('Save'));
    expect(props.onUpdate).toHaveBeenCalledWith('NPM_TOKEN', 'brand-new-secret');
    expect(screen.queryByLabelText('New value')).toBeNull();
    expect(btn('Edit NPM_TOKEN')).toHaveFocus();
  });
});

describe('EnvEntryList edit', () => {
  it('shows the name read-only, saves a new value and closes on Cancel', async () => {
    const { user, props } = setup();
    await user.click(btn('Edit DB_HOST'));
    expect(screen.getByText('DB_HOST')).toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).toBeNull();
    const input = screen.getByLabelText('Value');
    expect(input).toHaveValue('db.internal');
    await user.clear(input);
    await user.type(input, 'db.new');
    await user.click(btn('Save'));
    expect(props.onUpdate).toHaveBeenCalledWith('DB_HOST', 'db.new');
    expect(btn('Edit DB_HOST')).toHaveFocus();
    await user.click(btn('Edit DB_HOST'));
    await user.click(btn('Cancel'));
    expect(screen.queryByLabelText('Value')).toBeNull();
    expect(btn('Edit DB_HOST')).toHaveFocus();
  });

  it('shows the gone message when the entry no longer exists', async () => {
    const onUpdate = vi.fn((): Save => Promise.resolve({ gone: true }));
    const { user } = setup({ onUpdate });
    await user.click(btn('Edit DB_HOST'));
    await user.click(btn('Save'));
    expect(await screen.findByText('This entry no longer exists. Reload the list.')).toBeInTheDocument();
  });

  it('keeps the gone message after the refreshed list no longer has the entry (BR-28)', async () => {
    const onUpdate = vi.fn((): Save => Promise.resolve({ gone: true }));
    const { user, props, rerender } = setup({ onUpdate });
    await user.click(btn('Edit DB_HOST'));
    await user.click(btn('Save'));
    await screen.findByText('This entry no longer exists. Reload the list.');
    rerender(<EnvEntryList {...props} entries={vars.filter((e) => e.name !== 'DB_HOST')} />);
    expect(screen.getByText('This entry no longer exists. Reload the list.')).toBeInTheDocument();
    await user.click(btn('Cancel'));
    expect(screen.queryByText('This entry no longer exists. Reload the list.')).toBeNull();
    expect(screen.queryByText('DB_HOST')).toBeNull();
  });

  it('does not keep a ghost form for a re-created entry that is removed again after a cancelled gone save', async () => {
    const onUpdate = vi.fn((): Save => Promise.resolve({ gone: true }));
    const { user, props, rerender } = setup({ onUpdate });
    await user.click(btn('Edit DB_HOST'));
    await user.click(btn('Save'));
    await screen.findByText('This entry no longer exists. Reload the list.');
    rerender(<EnvEntryList {...props} entries={vars.filter((e) => e.name !== 'DB_HOST')} />);
    await user.click(btn('Cancel'));
    rerender(<EnvEntryList {...props} entries={vars} />);
    await user.click(btn('Edit DB_HOST'));
    rerender(<EnvEntryList {...props} entries={vars.filter((e) => e.name !== 'DB_HOST')} />);
    expect(screen.queryByLabelText('Value')).toBeNull();
    expect(screen.queryByText('DB_HOST')).toBeNull();
  });
});

describe('EnvEntryList remove', () => {
  it('confirms in a dialog, removes, and focuses the Add button', async () => {
    const { user, props } = setup();
    await user.click(btn('Remove DB_HOST'));
    const dialog = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    expect(within(dialog).getByText('Runs that start after this do not get it. Running runs keep it.')).toBeVisible();
    await user.click(within(dialog).getByRole('button', { name: 'Remove variable' }));
    expect(props.onRemove).toHaveBeenCalledWith('DB_HOST');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(btn('Add variable')).toHaveFocus();
  });

  it('keeps the entry on Keep and names the secret confirm button', async () => {
    const { user, props } = setup({ kind: 'secret', entries: secrets });
    await user.click(btn('Remove NPM_TOKEN'));
    const dialog = screen.getByRole('dialog', { name: 'Remove NPM_TOKEN?' });
    expect(within(dialog).getByRole('button', { name: 'Remove secret' })).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(props.onRemove).not.toHaveBeenCalled();
  });
});

describe('EnvEntryList failures and initial states', () => {
  it('shows the remove failure in the dialog and keeps it open', async () => {
    const onRemove = vi.fn((): Save =>
      Promise.resolve({ banner: { title: 'Could not remove', detail: 'Try again later.', requestId: 'req_7' } }),
    );
    const { user } = setup({ onRemove });
    await user.click(btn('Remove DB_HOST'));
    const dialog = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove variable' }));
    expect(await within(dialog).findByText('Could not remove')).toBeInTheDocument();
    expect(within(dialog).getByText('Try again later.')).toBeInTheDocument();
    expect(within(dialog).getByText(/req_7/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Remove variable' })).toBeEnabled();
  });

  it('shows the gone text in the dialog when the entry no longer exists', async () => {
    const onRemove = vi.fn((): Save => Promise.resolve({ gone: true }));
    const { user } = setup({ onRemove });
    await user.click(btn('Remove DB_HOST'));
    const dialog = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove variable' }));
    expect(await within(dialog).findByText('This entry no longer exists. Reload the list.')).toBeInTheDocument();
  });

  it('opens with a pending save when initial.saving is set', () => {
    setup({ initial: { editing: 'DB_HOST', saving: true } });
    const form = addGroup('Edit DB_HOST');
    expect(form).toHaveAttribute('aria-busy', 'true');
    expect(within(form).getByRole('button', { name: 'Saving…' })).toBeDisabled();
  });

  it('opens the remove dialog from initial.removing, pending when saving is also set', () => {
    const { unmount } = setup({ initial: { removing: 'DB_HOST' } });
    const open = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    expect(within(open).getByRole('button', { name: 'Remove variable' })).toBeEnabled();
    unmount();
    setup({ initial: { removing: 'DB_HOST', saving: true } });
    const busy = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    expect(within(busy).getByRole('button', { name: 'Remove variable' })).toBeDisabled();
    expect(within(busy).getByRole('button', { name: 'Keep' })).toBeDisabled();
  });

  it('shows the fallback message when onCreate throws', async () => {
    const { user } = setup({ onCreate: vi.fn(() => Promise.reject(new Error('boom'))) });
    await user.click(btn('Add variable'));
    const form = addGroup('Add variable');
    await user.type(within(form).getByLabelText('Name'), 'NEW_ONE');
    await user.click(within(form).getByRole('button', { name: 'Add variable' }));
    expect(await within(form).findByText('Something went wrong. Try again.')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Add variable' })).toBeEnabled();
  });

  it('shows the fallback message when onUpdate throws', async () => {
    const { user } = setup({ onUpdate: vi.fn(() => Promise.reject(new Error('boom'))) });
    await user.click(btn('Edit DB_HOST'));
    const form = addGroup('Edit DB_HOST');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText('Something went wrong. Try again.')).toBeInTheDocument();
    expect(within(form).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('shows the fallback message when onRemove throws', async () => {
    const { user } = setup({ onRemove: vi.fn(() => Promise.reject(new Error('boom'))) });
    await user.click(btn('Remove DB_HOST'));
    const dialog = screen.getByRole('dialog', { name: 'Remove DB_HOST?' });
    await user.click(within(dialog).getByRole('button', { name: 'Remove variable' }));
    expect(await within(dialog).findByText('Something went wrong. Try again.')).toBeInTheDocument();
  });
});

describe('EnvEntryList secret form before the policy read answers', () => {
  it('shows the "How runs get it" group with Exposed disabled when no secretPolicy is passed', async () => {
    const { user } = setup({ kind: 'secret', entries: secrets });
    await user.click(btn('Add secret'));
    expect(screen.getByText('How runs get it')).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /^Exposed/ })).toBeDisabled();
    expect(screen.getByRole('radio', { name: /^Setup only/ })).toBeEnabled();
  });
});

const allowed = { policy: 'allowed', canAddExposed: true } as const;
const npmGateway: GatewaySpec = {
  hosts: ['registry.npmjs.org', 'b.example.com', 'c.example.com'],
  attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
};

describe('EnvEntryList secret modes on the contract types', () => {
  it('needs the value again for a new destination, with the contract message and help', async () => {
    const { user, props } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'setup_only' }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    await user.click(within(form).getByRole('radio', { name: 'Exposed' }));
    expect(within(form).getByText('Enter the value again: it will go somewhere new.')).toBeInTheDocument();
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText('Enter a value.')).toBeInTheDocument();
    expect(props.onUpdate).not.toHaveBeenCalled();
  });

  it('does not need the value again when a Gateway narrows its hosts', async () => {
    const { user, props } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'gateway', gateway: npmGateway }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    await user.click(within(form).getByRole('button', { name: 'Remove label c.example.com' }));
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(props.onUpdate).toHaveBeenCalledWith('NPM_TOKEN', '', {
        mode: 'gateway',
        gateway: {
          hosts: ['registry.npmjs.org', 'b.example.com'],
          attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
        },
      }),
    );
  });

  it('picks Bearer token for every new secret, also after another choice was cancelled', async () => {
    const { user } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    const openOnGateway = async () => {
      await user.click(btn('Add secret'));
      const form = addGroup('Add secret');
      await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
      return { form, list: within(form).getByRole('combobox', { name: 'How the site takes it' }) };
    };
    const first = await openOnGateway();
    expect(first.list).toHaveDisplayValue('Bearer token');
    await user.selectOptions(first.list, 'Custom');
    await user.click(within(first.form).getByRole('button', { name: 'Cancel' }));
    expect((await openOnGateway()).list).toHaveDisplayValue('Bearer token');
  });

  it('sends a Query Gateway to the API with the contract name field', async () => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.example.com{Enter}');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'How the site takes it' }), 'URL parameter');
    await user.clear(within(form).getByLabelText('Parameter name'));
    await user.type(within(form).getByLabelText('Parameter name'), 'access_token');
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    await waitFor(() =>
      expect(props.onCreate).toHaveBeenCalledWith({
        name: 'TOKEN_X',
        value: 'long-enough-secret',
        mode: 'gateway',
        gateway: { hosts: ['api.example.com'], attach: { kind: 'query', name: 'access_token' } },
      }),
    );
  });

  it.each([
    ['Bearer token', {}, { kind: 'header', name: 'Authorization', scheme: 'Bearer' }],
    ['API key header', {}, { kind: 'header', name: 'X-API-Key' }],
    ['Basic auth', {}, { kind: 'basic' }],
    ['Basic auth', { 'User name (optional)': 'deploy-bot' }, { kind: 'basic', username: 'deploy-bot' }],
    ['URL parameter', {}, { kind: 'query', name: 'api_key' }],
    ['Custom', { 'Header name': 'X-Abc-Auth' }, { kind: 'header', name: 'X-Abc-Auth' }],
    [
      'Custom',
      { 'Header name': 'X-Abc-Auth', 'Prefix (optional)': 'Token' },
      { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token' },
    ],
  ])('saves a new secret sent as %s with %o as %o', async (choice, typed, attach) => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.example.com{Enter}');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'How the site takes it' }), choice);
    for (const [label, text] of Object.entries(typed)) await user.type(within(form).getByLabelText(label), text);
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    await waitFor(() =>
      expect(props.onCreate).toHaveBeenCalledWith({
        name: 'TOKEN_X',
        value: 'long-enough-secret',
        mode: 'gateway',
        gateway: { hosts: ['api.example.com'], attach },
      }),
    );
  });

  it('keeps the script line up to date with the name, first site, choice and extra box, without the value', async () => {
    const { user } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    const line = () => within(form).getByText('Your script sends').closest('p')?.textContent;
    expect(line()).toBe('Your script sends Authorization: Bearer $NAME');

    const name = within(form).getByLabelText('Name');
    await user.type(name, 'ABC_TOKEN');
    expect(line()).toBe('Your script sends Authorization: Bearer $ABC_TOKEN');

    await user.selectOptions(within(form).getByRole('combobox', { name: 'How the site takes it' }), 'URL parameter');
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.abc.com{Enter}');
    expect(line()).toBe('Your script sends https://api.abc.com/…?api_key=$ABC_TOKEN');

    await user.clear(within(form).getByLabelText('Parameter name'));
    await user.type(within(form).getByLabelText('Parameter name'), 'token');
    expect(line()).toBe('Your script sends https://api.abc.com/…?token=$ABC_TOKEN');

    await user.clear(name);
    expect(line()).toBe('Your script sends https://api.abc.com/…?token=$NAME');
  });

  it("uses the saved secret's name in the script line while editing it", async () => {
    const { user } = setup({
      kind: 'secret',
      entries: [
        {
          name: 'NPM_TOKEN',
          mode: 'gateway',
          gateway: { hosts: ['registry.npmjs.org'], attach: { kind: 'header', name: 'X-API-Key' } },
        },
      ],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    expect(within(form).getByText('Your script sends').closest('p')?.textContent).toBe(
      'Your script sends X-API-Key: $NPM_TOKEN',
    );
  });

  it.each([
    [{ kind: 'header', name: 'Authorization', scheme: 'Bearer' }, 'Bearer token', {}],
    [{ kind: 'header', name: 'X-API-Key' }, 'API key header', {}],
    [{ kind: 'basic', username: 'ci-bot' }, 'Basic auth', { 'User name (optional)': 'ci-bot' }],
    [{ kind: 'query', name: 'access_token' }, 'URL parameter', { 'Parameter name': 'access_token' }],
    [
      { kind: 'header', name: 'authorization', scheme: 'Bearer' },
      'Custom',
      { 'Header name': 'authorization', 'Prefix (optional)': 'Bearer' },
    ],
    [{ kind: 'header', name: 'X-Api-Key' }, 'Custom', { 'Header name': 'X-Api-Key', 'Prefix (optional)': '' }],
  ] as const)('opens Edit of a saved %o on %s with its boxes %o', async (attach, choice, boxes) => {
    const { user } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'gateway', gateway: { hosts: ['registry.npmjs.org'], attach } }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    expect(within(form).getByRole('combobox', { name: 'How the site takes it' })).toHaveDisplayValue(choice);
    for (const label of ['User name (optional)', 'Parameter name', 'Header name', 'Prefix (optional)']) {
      const text = (boxes as Record<string, string>)[label];
      if (text === undefined) expect(within(form).queryByLabelText(label)).toBeNull();
      else expect(within(form).getByLabelText(label)).toHaveValue(text);
    }
  });

  // The API accepts shapes the form would write differently; none of them is a change the person made.
  it.each<[string, Partial<GatewaySpec>]>([
    ['Bearer token', { attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' } }],
    ['API key header', { attach: { kind: 'header', name: 'X-API-Key' } }],
    ['API key header with an empty prefix', { attach: { kind: 'header', name: 'X-API-Key', scheme: '' } }],
    ['Basic auth', { attach: { kind: 'basic' } }],
    ['Basic auth with a user', { attach: { kind: 'basic', username: 'ci-bot' } }],
    ['Basic auth with an empty user', { attach: { kind: 'basic', username: '' } }],
    ['Basic auth with a padded user', { attach: { kind: 'basic', username: ' ci-bot ' } }],
    ['URL parameter', { attach: { kind: 'query', name: 'access_token' } }],
    ['Custom', { attach: { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token' } }],
    ['Custom without a prefix', { attach: { kind: 'header', name: 'X-Abc-Auth' } }],
    ['Custom with an empty prefix', { attach: { kind: 'header', name: 'X-Abc-Auth', scheme: '' } }],
    ['Custom with a padded prefix', { attach: { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token ' } }],
    ['methods out of list order', { methods: ['POST', 'GET'] }],
    ['an empty method list', { methods: [] }],
  ])('sends no gateway change and asks for no value when a saved %s is left as is', async (_, saved) => {
    const gateway: GatewaySpec = {
      hosts: ['registry.npmjs.org'],
      attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
      ...saved,
    };
    const { user, props } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'gateway', gateway }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    expect(within(form).getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(within(form).queryByText('Enter the value again: it will go somewhere new.')).toBeNull();

    await user.type(within(form).getByLabelText('New value'), 'long-enough-secret');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(props.onUpdate).toHaveBeenCalledWith('NPM_TOKEN', 'long-enough-secret'));
  });

  type Change = (user: ReturnType<typeof setup>['user'], form: HTMLElement) => Promise<void>;
  const pick =
    (choice: string): Change =>
    (user, form) =>
      user.selectOptions(within(form).getByRole('combobox', { name: 'How the site takes it' }), choice);
  const retype =
    (label: string, text: string): Change =>
    async (user, form) => {
      await user.clear(within(form).getByLabelText(label));
      await user.type(within(form).getByLabelText(label), text);
    };
  const addSite: Change = (user, form) =>
    user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'b.example.com{Enter}');
  const bearer = { kind: 'header', name: 'Authorization', scheme: 'Bearer' } as const;
  const custom = { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token' } as const;
  const site = 'registry.npmjs.org';

  it.each<[string, GatewaySpec['attach'], Change[], Partial<GatewaySpec>]>([
    ['another site is added', bearer, [addSite], { hosts: [site, 'b.example.com'] }],
    [
      'the site is swapped for another',
      bearer,
      [(user, form) => user.click(within(form).getByRole('button', { name: `Remove label ${site}` })), addSite],
      { hosts: ['b.example.com'] },
    ],
    ['another choice is picked', bearer, [pick('API key header')], { attach: { kind: 'header', name: 'X-API-Key' } }],
    [
      'another user name is typed',
      { kind: 'basic' },
      [retype('User name (optional)', 'ci-bot')],
      {
        attach: { kind: 'basic', username: 'ci-bot' },
      },
    ],
    [
      'another parameter is typed',
      { kind: 'query', name: 'api_key' },
      [retype('Parameter name', 'token')],
      {
        attach: { kind: 'query', name: 'token' },
      },
    ],
    [
      'another header is typed',
      custom,
      [retype('Header name', 'X-Other')],
      {
        attach: { ...custom, name: 'X-Other' },
      },
    ],
    [
      'another prefix is typed',
      custom,
      [retype('Prefix (optional)', 'Key')],
      {
        attach: { ...custom, scheme: 'Key' },
      },
    ],
  ])('asks for the value again when %s on a saved Gateway secret', async (_, attach, changes, sent) => {
    const { user, props } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'gateway', gateway: { hosts: [site], attach } }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    for (const change of changes) await change(user, form);
    expect(within(form).getByLabelText('New value')).toHaveAccessibleDescription(
      'Enter the value again: it will go somewhere new.',
    );
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText('Enter a value.')).toBeInTheDocument();
    expect(props.onUpdate).not.toHaveBeenCalled();

    await user.type(within(form).getByLabelText('New value'), 'long-enough-secret');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() =>
      expect(props.onUpdate).toHaveBeenCalledWith('NPM_TOKEN', 'long-enough-secret', {
        mode: 'gateway',
        gateway: { hosts: [site], attach, ...sent },
      }),
    );
  });

  it('states the Gateway name rule under Name only while Gateway is picked', async () => {
    const { user } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    const name = within(form).getByLabelText('Name');
    expect(name).toHaveAccessibleDescription('');

    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    expect(name).toHaveAccessibleDescription('Capital letters, digits and _ for Gateway.');

    await user.click(within(form).getByRole('radio', { name: 'Setup only' }));
    expect(name).toHaveAccessibleDescription('');
  });

  it('shows the contract message on Name for a Gateway name that breaks the rule, and saves nothing', async () => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    const name = within(form).getByLabelText('Name');
    await user.type(name, 'abc_token');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.example.com{Enter}');
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));

    expect(name).toHaveAccessibleDescription(
      'Capital letters, digits and _ for Gateway. For Gateway, use capital letters, digits and _, starting with a letter.',
    );
    expect(name).toBeInvalid();
    expect(name).toHaveFocus();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('refuses Gateway for a saved name that breaks the rule, under the fixed Name, before sending', async () => {
    const { user, props } = setup({
      kind: 'secret',
      entries: [{ name: 'npm_token', mode: 'setup_only' }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit npm_token'));
    const form = addGroup('Edit npm_token');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.example.com{Enter}');
    await user.type(within(form).getByLabelText('New value'), 'long-enough-secret');
    await user.click(within(form).getByRole('button', { name: 'Save' }));

    expect(props.onUpdate).not.toHaveBeenCalled();
    const name = within(form).getByRole('group', { name: 'Name' });
    expect(name).toHaveAccessibleDescription('For Gateway, use capital letters, digits and _, starting with a letter.');
    expect(name).toHaveFocus();
  });

  it('shows the contract message when a Gateway has no host', async () => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    expect(await within(form).findByText('Add at least one host.')).toBeInTheDocument();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['no site', [], 'Add at least one host.'],
    ['11 sites', Array.from({ length: 11 }, (_, i) => `s${i}.example.com`), 'Use 10 hosts or fewer.'],
    ['a repeated site', ['api.abc.com', 'https://API.abc.com/v1'], 'This host is already listed.'],
    ['a wildcard', ['https://*.abc.com/v1'], 'Enter each host name in full, without *.'],
    ['a bad name', ['api_abc.com'], 'Enter a host name like api.example.com, with an optional :port.'],
  ])('shows the contract message under the sites and saves nothing for %s', async (_case, entries, message) => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    const sites = within(form).getByRole('textbox', { name: 'Sites that need it' });
    for (const entry of entries) {
      await user.click(sites);
      await user.paste(entry);
      await user.keyboard('{Enter}');
    }
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    expect(sites).toHaveAccessibleDescription(
      `Paste a URL or type a host name, then press Enter. Up to 10. ${message}`,
    );
    expect(sites).toBeInvalid();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['URL parameter', { 'Parameter name': '' }, 'Parameter name', 'Enter a parameter name.'],
    ['URL parameter', { 'Parameter name': 'api key' }, 'Parameter name', 'Use up to 64 letters, digits, _, . or -.'],
    ['Custom', { 'Header name': '' }, 'Header name', 'Enter a header name.'],
    [
      'Custom',
      { 'Header name': 'X-Auth:' },
      'Header name',
      'Use a header name like Authorization, without spaces or a colon.',
    ],
    [
      'Custom',
      { 'Header name': 'X-Auth', 'Prefix (optional)': 'x'.repeat(32) },
      'Prefix (optional)',
      'For example Bearer. Use 31 plain characters or fewer.',
    ],
    [
      'Basic auth',
      { 'User name (optional)': 'a:b' },
      'User name (optional)',
      'Use 256 characters or fewer, without a colon.',
    ],
  ])('shows the contract message of %s with %o under %s and saves nothing', async (choice, typed, box, description) => {
    const { user, props } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    await user.type(within(form).getByLabelText('Name'), 'TOKEN_X');
    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await user.type(within(form).getByRole('textbox', { name: 'Sites that need it' }), 'api.example.com{Enter}');
    await user.selectOptions(within(form).getByRole('combobox', { name: 'How the site takes it' }), choice);
    for (const [label, text] of Object.entries(typed)) {
      await user.clear(within(form).getByLabelText(label));
      if (text) await user.type(within(form).getByLabelText(label), text);
    }
    await user.click(within(form).getByRole('button', { name: 'Add secret' }));
    const invalid = within(form).getByLabelText(box);
    expect(invalid).toHaveAccessibleDescription(description);
    expect(form.querySelectorAll('[aria-invalid="true"]')).toHaveLength(1);
    expect(invalid).toBeInvalid();
    expect(props.onCreate).not.toHaveBeenCalled();
  });

  it('keeps Exposed picked and enabled for a saved Exposed row while the policy loads, fails or is Owner only', async () => {
    for (const secretPolicy of ['loading', 'error', { policy: 'owner_only', canAddExposed: false }] as const) {
      const { user, unmount } = setup({
        kind: 'secret',
        entries: [{ name: 'DB_PASSWORD', mode: 'exposed' }],
        secretPolicy,
      });
      await user.click(btn('Edit DB_PASSWORD'));
      const exposed = within(addGroup('Edit DB_PASSWORD')).getByRole('radio', { name: 'Exposed' });
      expect(exposed).toBeChecked();
      expect(exposed).toBeEnabled();
      unmount();
    }
  });

  it('disables Exposed with no mode preselected for a saved Exposed row under Forbidden', async () => {
    const { user } = setup({
      kind: 'secret',
      entries: [{ name: 'DB_PASSWORD', mode: 'exposed' }],
      secretPolicy: { policy: 'forbidden', canAddExposed: false },
    });
    await user.click(btn('Edit DB_PASSWORD'));
    const form = addGroup('Edit DB_PASSWORD');
    const exposed = within(form).getByRole('radio', { name: 'Exposed' });
    expect(exposed).toBeDisabled();
    expect(exposed).not.toBeChecked();
    expect(exposed).toHaveAccessibleDescription(/Exposed secrets are turned off for this organization\./);
  });

  it('disables Exposed with no reason when Allowed but canAddExposed is false', async () => {
    const { user } = setup({
      kind: 'secret',
      entries: [],
      secretPolicy: { policy: 'allowed', canAddExposed: false },
    });
    await user.click(btn('Add secret'));
    const exposed = within(addGroup('Add secret')).getByRole('radio', { name: 'Exposed' });
    expect(exposed).toBeDisabled();
    expect(exposed).not.toHaveAccessibleDescription(/Only an organization owner/);
  });

  it('clears the value after a failed secret save', async () => {
    const { user } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'exposed' }],
      secretPolicy: allowed,
      onUpdate: vi.fn(() => Promise.resolve({ banner: { title: 'Nope' } })),
    });
    await user.click(btn('Edit NPM_TOKEN'));
    const form = addGroup('Edit NPM_TOKEN');
    await user.type(within(form).getByLabelText('New value'), 'long-enough-secret');
    await user.click(within(form).getByRole('button', { name: 'Save' }));
    expect(await within(form).findByText('Nope')).toBeInTheDocument();
    expect(within(form).getByLabelText('New value')).toHaveValue('');
  });

  it('shows the mode label, the first host with +N and the full list, and Turned off under Forbidden', () => {
    setup({
      kind: 'secret',
      secretPolicy: { policy: 'forbidden', canAddExposed: false },
      entries: [
        { name: 'NPM_TOKEN', mode: 'gateway', gateway: npmGateway },
        { name: 'DB_PASSWORD', mode: 'exposed' },
      ],
    });
    expect(screen.getByText('registry.npmjs.org +2').parentElement).toHaveAttribute(
      'title',
      'registry.npmjs.org, b.example.com, c.example.com',
    );
    expect(screen.getByText('Hosts: registry.npmjs.org, b.example.com, c.example.com')).toBeInTheDocument();
    expect(screen.getAllByText('Turned off')).toHaveLength(1);
  });
});

describe('EnvEntryList focus rules', () => {
  it('focuses Name when the Add form opens', async () => {
    const { user } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    expect(within(addGroup('Add secret')).getByLabelText('Name')).toHaveFocus();
  });

  it('focuses the first field when a secret Edit form opens', async () => {
    const { user } = setup({
      kind: 'secret',
      entries: [{ name: 'NPM_TOKEN', mode: 'setup_only' }],
      secretPolicy: allowed,
    });
    await user.click(btn('Edit NPM_TOKEN'));
    expect(within(addGroup('Edit NPM_TOKEN')).getByLabelText('New value')).toHaveFocus();
  });

  it('moves focus to the first invalid field on a failed submit', async () => {
    const { user } = setup({ kind: 'secret', entries: [], secretPolicy: allowed });
    await user.click(btn('Add secret'));
    const form = addGroup('Add secret');
    const submit = () => user.click(within(form).getByRole('button', { name: 'Add secret' }));

    await submit();
    expect(within(form).getByLabelText('Name')).toHaveFocus();

    await user.type(within(form).getByLabelText('Name'), 'NPM_TOKEN');
    await submit();
    expect(within(form).getByLabelText('Value')).toHaveFocus();

    await user.type(within(form).getByLabelText('Value'), 'long-enough-secret');
    await submit();
    expect(within(form).getAllByRole('radio')[0]).toHaveFocus();

    await user.click(within(form).getByRole('radio', { name: 'Gateway' }));
    await submit();
    expect(within(form).getByLabelText('Sites that need it')).toHaveFocus();
  });
});

describe('EnvEntryList stories', () => {
  it('has a story with the Gateway name error on Name', async () => {
    const { AddingSecretGatewayBadName: Story } = composeStories(storyModule);
    const { container } = render(<Story />);
    await Story.play?.({ canvasElement: container });
    const name = within(addGroup('Add secret')).getByLabelText('Name');
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(
      /For Gateway, use capital letters, digits and _, starting with a letter\./,
    );
  });
});
