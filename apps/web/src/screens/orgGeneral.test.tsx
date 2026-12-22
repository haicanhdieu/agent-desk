import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { composeStories } from '@storybook/react-vite';
import { OrgGeneral, type OrgGeneralProps } from './OrgGeneral';
import * as orgSettingsStories from './orgSettings.stories';
import { expectShellOwnedPage } from '@/test/shellAssert';
import { OrgShellFrame } from './orgShellFrame';

const props = (over: Partial<OrgGeneralProps> = {}): OrgGeneralProps => ({
  state: { kind: 'ready' },
  name: { value: 'Harbor Labs', onChange: vi.fn() },
  slug: { value: 'harbor-labs', onChange: vi.fn() },
  dirty: false,
  saving: false,
  onSave: vi.fn(),
  ...over,
});

describe('OrgGeneral', () => {
  it('BR-15: shows h1 General, the Organization section and the Name and URL fields with the /o/ prefix and help', () => {
    render(<OrgGeneral {...props()} />);
    expect(screen.getByRole('heading', { level: 1, name: 'General' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Organization' })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Harbor Labs');
    const url = screen.getByLabelText('URL');
    expect(url).toHaveValue('harbor-labs');
    expect(screen.getByText('/o/')).toBeInTheDocument();
    expect(url).toHaveAccessibleDescription('/o/ Links that use the old URL will show "not found".');
  });

  it('Save is disabled while nothing changed and enabled when dirty', async () => {
    const onSave = vi.fn();
    const { rerender } = render(<OrgGeneral {...props({ onSave })} />);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    rerender(<OrgGeneral {...props({ onSave, dirty: true })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('saving shows Saving… busy and disabled', () => {
    render(<OrgGeneral {...props({ dirty: true, saving: true })} />);
    const button = screen.getByRole('button', { name: 'Saving…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  it('typing calls onChange of the right field', async () => {
    const name = { value: 'Harbor Labs', onChange: vi.fn() };
    const slug = { value: 'harbor-labs', onChange: vi.fn() };
    render(<OrgGeneral {...props({ name, slug })} />);
    await userEvent.type(screen.getByLabelText('Name'), 'X');
    await userEvent.type(screen.getByLabelText('URL'), 'y');
    expect(name.onChange).toHaveBeenCalledWith('Harbor LabsX');
    expect(slug.onChange).toHaveBeenCalledWith('harbor-labsy');
  });

  it('BR-15 (screen part of TC-15.1): the name error shows under Name, the input is kept and focused', () => {
    render(<OrgGeneral {...props({ name: { value: '', error: 'Enter a name.', onChange: vi.fn() }, dirty: true })} />);
    const name = screen.getByLabelText('Name');
    expect(name).toHaveValue('');
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAccessibleDescription('Enter a name.');
    expect(name).toHaveFocus();
  });

  it('BR-15 (screen part of TC-15.2): the too-long name error keeps the 101 characters', () => {
    const value = 'a'.repeat(101);
    render(
      <OrgGeneral
        {...props({ name: { value, error: 'Use 100 characters or fewer.', onChange: vi.fn() }, dirty: true })}
      />,
    );
    expect(screen.getByLabelText('Name')).toHaveValue(value);
    expect(screen.getByText('Use 100 characters or fewer.')).toBeInTheDocument();
  });

  it('BR-15: the NameTooLong story shows a name over 100 characters next to the length error', () => {
    const { OrgGeneralNameTooLong } = composeStories(orgSettingsStories);
    render(<OrgGeneralNameTooLong />);
    const value = (screen.getByLabelText('Name') as HTMLInputElement).value;
    expect(value.length).toBeGreaterThan(100);
    expect(screen.getByText('Use 100 characters or fewer.')).toBeInTheDocument();
  });

  it('BR-17 (screen part of TC-17.6): the slug error shows under URL, the input is kept and focused when Name is fine', () => {
    render(
      <OrgGeneral
        {...props({
          slug: { value: 'taken', error: 'This URL is taken. Try another.', onChange: vi.fn() },
          dirty: true,
        })}
      />,
    );
    const url = screen.getByLabelText('URL');
    expect(url).toHaveValue('taken');
    expect(url).toHaveAttribute('aria-invalid', 'true');
    expect(url).toHaveAccessibleDescription(/This URL is taken\. Try another\./);
    expect(url).toHaveFocus();
    expect(screen.getByLabelText('Name')).not.toHaveAttribute('aria-invalid');
  });

  it('BR-17: both errors focus the first invalid field, Name', () => {
    render(
      <OrgGeneral
        {...props({
          name: { value: '', error: 'Enter a name.', onChange: vi.fn() },
          slug: {
            value: '-x-',
            error: 'Use lowercase letters, numbers and dashes, with no dash at the start or end.',
            onChange: vi.fn(),
          },
          dirty: true,
        })}
      />,
    );
    expect(screen.getByLabelText('Name')).toHaveFocus();
    expect(
      screen.getByText('Use lowercase letters, numbers and dashes, with no dash at the start or end.'),
    ).toBeInTheDocument();
  });

  it('the form Banner shows the title and request id and keeps the input', () => {
    render(
      <OrgGeneral
        {...props({
          name: { value: 'Harbor Labs Group', onChange: vi.fn() },
          dirty: true,
          formError: { title: 'Internal server error', requestId: 'req_01JD7Q3M8V2K' },
        })}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(within(alert).getByText('Internal server error')).toBeInTheDocument();
    expect(within(alert).getByText('Request ID: req_01JD7Q3M8V2K')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Harbor Labs Group');
  });

  it('BR-16 / TC-16.1: the slug confirm names both URLs, focuses Change URL, and its buttons call back', async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <OrgGeneral
        {...props({
          slug: { value: 'acme', onChange: vi.fn() },
          dirty: true,
          slugConfirm: { from: 'alice', to: 'acme', onConfirm, onCancel },
        })}
      />,
    );
    const dialog = screen.getByRole('dialog', { name: 'Change the organization URL?' });
    expect(dialog).toHaveTextContent(
      '/o/alice becomes /o/acme. Links that use /o/alice will show "not found". Share the new link with your members.',
    );
    const change = within(dialog).getByRole('button', { name: 'Change URL' });
    expect(change).toHaveFocus();
    await userEvent.click(change);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('TC-16.2: Escape in the slug confirm cancels, and focus returns to the opener', async () => {
    const onCancel = vi.fn();
    const slugConfirm = { from: 'alice', to: 'acme', onConfirm: vi.fn(), onCancel };
    const { rerender } = render(<OrgGeneral {...props({ dirty: true })} />);
    const save = screen.getByRole('button', { name: 'Save' });
    save.focus();
    rerender(<OrgGeneral {...props({ dirty: true, slugConfirm })} />);
    await userEvent.keyboard('{Escape}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    rerender(<OrgGeneral {...props({ dirty: true })} />);
    expect(save).toHaveFocus();
  });

  it('the saved notice is a status toast and Dismiss calls back', async () => {
    const onDismiss = vi.fn();
    render(<OrgGeneral {...props({ notice: { tone: 'ok', title: 'Organization updated', onDismiss } })} />);
    expect(within(screen.getByRole('status')).getByText('Organization updated')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /dismiss|close/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('BR-2: forbidden shows the no-access copy and no form', () => {
    render(<OrgGeneral {...props({ state: { kind: 'forbidden' } })} />);
    expect(screen.getByRole('heading', { level: 1, name: "You don't have access" })).toBeInTheDocument();
    expect(screen.getByText('Ask an owner of this organization to give you access.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });

  it('an org name with markup renders as text, not HTML', () => {
    const value = '<img src=x onerror=alert(1)>';
    render(
      <OrgGeneral
        {...props({
          name: { value, onChange: vi.fn() },
          slug: { value: 'a', onChange: vi.fn() },
          slugConfirm: { from: '<b>old</b>', to: 'new', onConfirm: vi.fn(), onCancel: vi.fn() },
        })}
      />,
    );
    expect(screen.getByLabelText('Name')).toHaveValue(value);
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('b')).toBeNull();
    expect(screen.getByRole('dialog')).toHaveTextContent('/o/<b>old</b> becomes /o/new.');
  });
});

describe('OrgGeneral in the shell', () => {
  const inShell = (p: OrgGeneralProps) =>
    render(
      <OrgShellFrame viewer="owner" page="general">
        <OrgGeneral {...p} />
      </OrgShellFrame>,
    );

  it('ready draws one main with the h1 General, the Organization section and Save, no chrome of its own', () => {
    inShell(props({ dirty: true }));
    const main = expectShellOwnedPage('General');
    expect(within(main).getByRole('region', { name: 'Organization' })).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('a form error banner sits under the h1 in the page header', () => {
    inShell(props({ formError: { title: 'Could not save', requestId: 'req_1' } }));
    const main = expectShellOwnedPage('General');
    const banner = within(main).getByText('Could not save');
    expect(
      screen.getByRole('heading', { level: 1 }).compareDocumentPosition(banner) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('forbidden keeps one main with the no-access h1', () => {
    inShell(props({ state: { kind: 'forbidden' } }));
    expectShellOwnedPage("You don't have access", { pageHeader: false });
  });
});

describe('OrgGeneral Runner secrets', () => {
  type Edit = Extract<NonNullable<OrgGeneralProps['runnerSecrets']>, { kind: 'edit' }>;
  const edit = (over: Partial<Edit> = {}): OrgGeneralProps['runnerSecrets'] => ({
    kind: 'edit',
    policy: 'allowed',
    saved: 'allowed',
    saving: false,
    onChange: vi.fn(),
    onSave: vi.fn(),
    ...over,
  });
  const section = () => screen.getByRole('region', { name: 'Runner secrets' });
  const save = () => within(section()).getByRole('button', { name: /^Sav/ });

  it('runner secrets: the owner sees the Exposed secrets fieldset with three cards', () => {
    render(<OrgGeneral {...props({ runnerSecrets: edit() })} />);
    const group = within(section()).getByRole('group', { name: 'Exposed secrets' });
    const radios = within(group).getAllByRole('radio');
    expect(radios).toHaveLength(3);
    expect(within(group).getByRole('radio', { name: /Allowed/ })).toBeChecked();
    expect(within(group).getByRole('radio', { name: /Owner only/ })).not.toBeChecked();
    expect(within(group).getByRole('radio', { name: /Forbidden/ })).not.toBeChecked();
  });

  it('runner secrets: Save is disabled until the picked value differs from the saved one', () => {
    const { rerender } = render(<OrgGeneral {...props({ runnerSecrets: edit() })} />);
    expect(save()).toBeDisabled();
    rerender(<OrgGeneral {...props({ runnerSecrets: edit({ policy: 'owner_only' }) })} />);
    expect(save()).toBeEnabled();
  });

  it('runner secrets: picking a card calls onChange and Save calls onSave', async () => {
    const onChange = vi.fn();
    const onSave = vi.fn();
    render(<OrgGeneral {...props({ runnerSecrets: edit({ policy: 'owner_only', onChange, onSave }) })} />);
    await userEvent.click(within(section()).getByRole('radio', { name: /Forbidden/ }));
    expect(onChange).toHaveBeenCalledWith('forbidden');
    await userEvent.click(save());
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it('runner secrets: Forbidden picked shows its help', () => {
    const { rerender } = render(<OrgGeneral {...props({ runnerSecrets: edit() })} />);
    const help = 'Runs on a runner that still has an exposed secret fail to start, naming the secret.';
    expect(screen.queryByText(help)).toBeNull();
    rerender(<OrgGeneral {...props({ runnerSecrets: edit({ policy: 'forbidden' }) })} />);
    expect(screen.getByText(help)).toBeInTheDocument();
    expect(within(section()).getByRole('group', { name: 'Exposed secrets' })).toHaveAccessibleDescription(help);
  });

  it('runner secrets: saving disables the cards and Save and shows Saving…', () => {
    render(<OrgGeneral {...props({ runnerSecrets: edit({ policy: 'owner_only', saving: true }) })} />);
    for (const radio of within(section()).getAllByRole('radio')) expect(radio).toBeDisabled();
    const button = within(section()).getByRole('button', { name: 'Saving…' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('aria-busy', 'true');
  });

  it('runner secrets: the saved toast is a status the owner can dismiss', async () => {
    const onDismiss = vi.fn();
    render(
      <OrgGeneral
        {...props({
          runnerSecrets: edit(),
          notice: { tone: 'ok', title: 'Exposed secrets setting saved', onDismiss },
        })}
      />,
    );
    expect(within(screen.getByRole('status')).getByText('Exposed secrets setting saved')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /dismiss|close/i }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('runner secrets: a save error shows a Banner with its title and request id', () => {
    render(
      <OrgGeneral
        {...props({
          runnerSecrets: edit({
            policy: 'owner_only',
            formError: { title: 'Could not save the setting', requestId: 'req_9' },
          }),
        })}
      />,
    );
    const alert = within(section()).getByRole('alert');
    expect(within(alert).getByText('Could not save the setting')).toBeInTheDocument();
    expect(within(alert).getByText('Request ID: req_9')).toBeInTheDocument();
  });

  it('runner secrets: the field error from the problem pointer shows under the cards', () => {
    render(
      <OrgGeneral
        {...props({
          runnerSecrets: edit({ policy: 'owner_only', fieldError: 'Pick Allowed, Owner only or Forbidden.' }),
        })}
      />,
    );
    const error = within(section()).getByText('Pick Allowed, Owner only or Forbidden.');
    expect(within(section()).getByRole('group', { name: 'Exposed secrets' })).toHaveAccessibleDescription(
      'Pick Allowed, Owner only or Forbidden.',
    );
    expect(error).toBeInTheDocument();
  });

  it('runner secrets: read-only shows the value as text with the owner-only note and no controls', () => {
    render(<OrgGeneral {...props({ runnerSecrets: { kind: 'read', policy: 'owner_only' } })} />);
    const s = section();
    expect(within(s).getByRole('heading', { level: 3, name: 'Exposed secrets' })).toBeInTheDocument();
    expect(within(s).getByText('Owner only')).toBeInTheDocument();
    expect(
      within(s).getByText(
        'Only organization owners can add one or switch a secret to Exposed. Existing ones keep working.',
      ),
    ).toBeInTheDocument();
    expect(within(s).getByText('Only an organization owner can change this.')).toBeInTheDocument();
    expect(within(s).queryByRole('radio')).toBeNull();
    expect(within(s).queryByRole('button')).toBeNull();
  });

  it('runner secrets: loading shows a busy Skeleton status and no controls', () => {
    render(<OrgGeneral {...props({ runnerSecrets: { kind: 'loading' } })} />);
    const s = section();
    const status = within(s).getByRole('status');
    expect(status).toHaveAttribute('aria-busy', 'true');
    expect(within(status).getByText('Loading the runner secrets setting')).toBeInTheDocument();
    expect(within(s).queryByRole('radio')).toBeNull();
  });

  it('runner secrets: a load error shows the message and Retry calls back', async () => {
    const onRetry = vi.fn();
    render(
      <OrgGeneral
        {...props({
          runnerSecrets: { kind: 'error', message: "Couldn't load the setting.", requestId: 'req_5', onRetry },
        })}
      />,
    );
    const alert = within(section()).getByRole('alert');
    expect(alert).toHaveTextContent("Couldn't load the setting.");
    expect(alert).toHaveTextContent('Request ID: req_5');
    await userEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('runner secrets: hidden when the reader holds no secret-policy:read', () => {
    render(<OrgGeneral {...props()} />);
    expect(screen.queryByRole('region', { name: 'Runner secrets' })).toBeNull();
    expect(screen.queryByText('Exposed secrets')).toBeNull();
  });
});
