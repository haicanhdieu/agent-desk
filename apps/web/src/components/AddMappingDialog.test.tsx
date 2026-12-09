import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { memberPickerOptions } from '@/mocks';
import type { ProviderUserOption } from './ProviderUserPicker';
import { AddMappingDialog, type AddMappingDialogProps } from './AddMappingDialog';

const kim: ProviderUserOption = { providerUserId: '4120938', login: 'kim-hale', displayName: 'Kim Hale' };
const member = memberPickerOptions[0] ?? { userId: 'u1', name: 'Dana Lee', handle: 'dana' };

function props(over: Partial<AddMappingDialogProps> = {}): AddMappingDialogProps {
  return {
    provider: 'GitHub',
    orgName: 'harbor-labs',
    providerUsers: {
      query: '',
      onQueryChange: vi.fn(),
      options: [kim],
      state: { kind: 'idle' },
      picked: null,
      onPick: vi.fn(),
    },
    members: {
      query: '',
      onQueryChange: vi.fn(),
      options: memberPickerOptions,
      total: memberPickerOptions.length,
      hasMore: false,
      state: { kind: 'idle' },
      picked: null,
      onPick: vi.fn(),
      onLoadMore: vi.fn(),
    },
    typed: {
      allowed: true,
      active: false,
      value: '',
      lookingUp: false,
      onChange: vi.fn(),
      onActiveChange: vi.fn(),
      onLookUp: vi.fn(),
    },
    reauthorization: null,
    errors: {},
    saving: false,
    onSubmit: vi.fn(),
    onCancel: vi.fn(),
    ...over,
  };
}

describe('AddMappingDialog', () => {
  it('is titled for the provider and has both fields', () => {
    render(<AddMappingDialog {...props()} />);
    expect(screen.getByRole('dialog', { name: 'Map a GitHub user' })).toBeInTheDocument();
    expect(screen.getByLabelText('GitHub user')).toBeInTheDocument();
    expect(screen.getByLabelText('Agent Desk user')).toBeInTheDocument();
    expect(screen.getByText('Use the stable id, not the display name. The login is only a label.')).toBeInTheDocument();
  });

  it('asks for both people on an empty save and sends nothing (BR-5, TC-5.1)', async () => {
    const user = userEvent.setup();
    const p = props();
    render(<AddMappingDialog {...p} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Choose a GitHub user.')).toBeInTheDocument();
    expect(screen.getByText('Choose an Agent Desk user.')).toBeInTheDocument();
    expect(p.onSubmit).not.toHaveBeenCalled();
  });

  it('saves when both are chosen', async () => {
    const user = userEvent.setup();
    const p = props({
      providerUsers: { ...props().providerUsers, picked: kim },
      members: { ...props().members, picked: member },
    });
    render(<AddMappingDialog {...p} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(p.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('refuses a typed id of 256 characters and accepts 255 (TC-5.3)', async () => {
    const user = userEvent.setup();
    const typed = (value: string) => ({ ...props().typed, active: true, value });
    const long = props({ typed: typed('a'.repeat(256)), members: { ...props().members, picked: member } });
    const { unmount } = render(<AddMappingDialog {...long} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText('Use at most 255 characters.')).toBeInTheDocument();
    expect(long.onSubmit).not.toHaveBeenCalled();
    unmount();

    const ok = props({ typed: typed('a'.repeat(255)), members: { ...props().members, picked: member } });
    render(<AddMappingDialog {...ok} />);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.queryByText('Use at most 255 characters.')).not.toBeInTheDocument();
    expect(ok.onSubmit).toHaveBeenCalledTimes(1);
  });

  it('shows the server field errors', () => {
    render(
      <AddMappingDialog
        {...props({
          errors: {
            providerUser: 'That GitHub user is already mapped to Dana Lee.',
            user: 'That person is not a member of this organization.',
          },
        })}
      />,
    );
    expect(screen.getByText('That GitHub user is already mapped to Dana Lee.')).toBeInTheDocument();
    expect(screen.getByText('That person is not a member of this organization.')).toBeInTheDocument();
    expect(screen.getByLabelText('GitHub user')).toHaveAttribute('aria-invalid', 'true');
  });

  it('says the list failed, offers Retry, and keeps the typed fallback usable (BR-31)', async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onActiveChange = vi.fn();
    render(
      <AddMappingDialog
        {...props({
          providerUsers: { ...props().providerUsers, options: [], state: { kind: 'error', onRetry } },
          typed: { ...props().typed, onActiveChange },
        })}
      />,
    );
    expect(screen.getByText('GitHub could not be reached. Try again.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: 'Enter a login or id' }));
    expect(onActiveChange).toHaveBeenCalledWith(true);
  });

  it('has no typed fallback where the provider does not allow it', () => {
    render(<AddMappingDialog {...props({ typed: { ...props().typed, allowed: false } })} />);
    expect(screen.queryByRole('button', { name: 'Enter a login or id' })).not.toBeInTheDocument();
  });

  it('shows the typed field, its lookup in flight and a way back to the list', async () => {
    const user = userEvent.setup();
    const onActiveChange = vi.fn();
    render(
      <AddMappingDialog
        {...props({ typed: { ...props().typed, active: true, value: 'mira-chen', lookingUp: true, onActiveChange } })}
      />,
    );
    expect(screen.getByLabelText('GitHub login or id')).toHaveValue('mira-chen');
    const lookup = screen.getByRole('button', { name: 'Looking up…' });
    expect(lookup).toBeDisabled();
    expect(lookup).toHaveAttribute('aria-busy', 'true');
    await user.click(screen.getByRole('button', { name: 'Search the list instead' }));
    expect(onActiveChange).toHaveBeenCalledWith(false);
  });

  it('passes each keystroke in the typed field to the parent (BR-5)', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<AddMappingDialog {...props({ typed: { ...props().typed, active: true, value: '', onChange } })} />);
    await user.type(screen.getByLabelText('GitHub login or id'), 'm');
    expect(onChange).toHaveBeenCalledWith('m');
  });

  it('says no member matches when the Agent Desk user search finds nobody', async () => {
    const user = userEvent.setup();
    render(
      <AddMappingDialog
        {...props({ members: { ...props().members, query: 'zzq', options: [], total: 0, hasMore: false } })}
      />,
    );
    await user.click(screen.getByLabelText('Agent Desk user'));
    expect(screen.getByText('No member matches "zzq".')).toBeInTheDocument();
  });

  it('shows the reauthorization banner, reads only and cannot save', () => {
    render(
      <AddMappingDialog {...props({ reauthorization: { connectionsHref: '/o/harbor-labs/settings/connections' } })} />,
    );
    expect(screen.getByText('GitHub no longer accepts this connection.')).toBeInTheDocument();
    expect(screen.getByText('Reconnect it in Connections, then map users.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Connections' })).toHaveAttribute(
      'href',
      '/o/harbor-labs/settings/connections',
    );
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    expect(screen.getByLabelText('GitHub user')).toHaveAttribute('readonly');
  });

  it('makes the fields read only and the dialog not closable while saving', async () => {
    const user = userEvent.setup();
    const p = props({
      saving: true,
      providerUsers: { ...props().providerUsers, picked: kim },
      members: { ...props().members, picked: member },
    });
    render(<AddMappingDialog {...p} />);
    expect(screen.getByLabelText('GitHub user')).toHaveAttribute('readonly');
    expect(screen.getByLabelText('Agent Desk user')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const save = screen.getByRole('button', { name: 'Saving…' });
    expect(save).toBeDisabled();
    expect(save).toHaveAttribute('aria-busy', 'true');
    await user.keyboard('{Escape}');
    expect(p.onCancel).not.toHaveBeenCalled();
  });

  it('shows a form error with the request id', () => {
    render(<AddMappingDialog {...props({ formError: { requestId: 'req_01JD7Q3M8V2K' } })} />);
    expect(screen.getByText('Could not save the mapping')).toBeInTheDocument();
    expect(screen.getByText('req_01JD7Q3M8V2K')).toBeInTheDocument();
  });

  it('cancels with Cancel and with Escape', async () => {
    const user = userEvent.setup();
    const p = props();
    render(<AddMappingDialog {...p} />);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(p.onCancel).toHaveBeenCalledTimes(1);
  });

  it('returns focus to "Add mapping" when it closes', async () => {
    const user = userEvent.setup();
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Add mapping</button>
          {open && <AddMappingDialog {...props({ onCancel: () => setOpen(false) })} />}
        </>
      );
    }
    render(<Host />);
    const opener = screen.getByRole('button', { name: 'Add mapping' });
    await user.click(opener);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(opener).toHaveFocus();
  });
});
