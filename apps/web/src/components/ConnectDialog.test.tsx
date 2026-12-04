import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { ConnectDialog, type ConnectDialogProps } from './ConnectDialog';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = provider('jira');
const github = provider('github');

const props = (over: Partial<ConnectDialogProps> = {}): ConnectDialogProps => ({
  provider: jira,
  open: true,
  saving: false,
  fieldErrors: {},
  formError: null,
  onSubmit: vi.fn(),
  onRedirect: vi.fn(),
  onClose: vi.fn(),
  ...over,
});

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('ConnectDialog', () => {
  it('skips the method choice for one method', () => {
    render(<ConnectDialog {...props()} />);
    expect(screen.getByRole('dialog', { name: 'Connect Jira' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(field('Site URL')).toHaveAttribute('placeholder', 'https://your-team.atlassian.net');
    expect(field('Email')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
  });

  it('asks how to connect when there are two methods and goes on to the fields of a form method', async () => {
    render(<ConnectDialog {...props({ provider: github })} />);
    const group = screen.getByRole('radiogroup', { name: 'How should Agent Desk connect?' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Install the GitHub App' })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'Use a personal access token' }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(field('Personal access token')).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('goes to the provider for a redirect method: Continue calls onRedirect with the method id', async () => {
    const onRedirect = vi.fn();
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ provider: github, onRedirect, onSubmit })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onRedirect).toHaveBeenCalledWith('app');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits the method and what was typed', async () => {
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ onSubmit })} />);
    await userEvent.type(field('Site URL'), 'https://harbor-labs.atlassian.net');
    await userEvent.type(field('Email'), 'kim.hale@harborlabs.dev');
    await userEvent.type(field('API token'), 'tok-1234');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSubmit).toHaveBeenCalledWith('api-token', {
      siteUrl: 'https://harbor-labs.atlassian.net',
      email: 'kim.hale@harborlabs.dev',
      token: 'tok-1234',
    });
  });

  it('secret field is empty on reopen and has type password', async () => {
    const { rerender } = render(<ConnectDialog {...props()} />);
    expect(field('API token')).toHaveAttribute('type', 'password');
    await userEvent.type(field('API token'), 'tok-1234');
    await userEvent.type(field('Email'), 'kim@x.dev');
    expect(field('API token')).toHaveValue('tok-1234');
    rerender(<ConnectDialog {...props({ open: false })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<ConnectDialog {...props({ open: true })} />);
    expect(field('API token')).toHaveValue('');
    expect(field('API token')).toHaveAttribute('type', 'password');
    expect(field('Email')).toHaveValue('');
  });

  it('keeps text fields after a form error and clears the secret', async () => {
    const { rerender } = render(<ConnectDialog {...props()} />);
    await userEvent.type(field('Site URL'), 'https://harbor-labs.atlassian.net');
    await userEvent.type(field('Email'), 'kim.hale@harborlabs.dev');
    await userEvent.type(field('API token'), 'tok-1234');
    rerender(<ConnectDialog {...props({ formError: { requestId: 'req_01JD7Q3M8V2K' } })} />);
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Could not connect to Jira');
    expect(banner).toHaveTextContent('Check the details and try again.');
    expect(banner).toHaveTextContent('Request ID: req_01JD7Q3M8V2K');
    expect(field('Site URL')).toHaveValue('https://harbor-labs.atlassian.net');
    expect(field('Email')).toHaveValue('kim.hale@harborlabs.dev');
    expect(field('API token')).toHaveValue('');
  });

  it('shows the error of each field and marks it invalid', () => {
    render(
      <ConnectDialog
        {...props({
          fieldErrors: {
            siteUrl: 'Enter a full URL, like https://your-team.atlassian.net.',
            token: 'Enter the API token.',
          },
        })}
      />,
    );
    expect(field('Site URL')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Site URL')).toHaveAccessibleDescription('Enter a full URL, like https://your-team.atlassian.net.');
    expect(field('API token')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Email')).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('says the secret is stored encrypted and never shown again', () => {
    render(<ConnectDialog {...props()} />);
    expect(field('API token')).toHaveAccessibleDescription('Stored encrypted. It is never shown again.');
  });

  it('while saving: fields read only, Cancel disabled, Connect busy', () => {
    render(<ConnectDialog {...props({ saving: true })} />);
    expect(field('Site URL')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const busy = screen.getByRole('button', { name: 'Connecting…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('Cancel closes the dialog', async () => {
    const onClose = vi.fn();
    render(<ConnectDialog {...props({ onClose })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
  });
});
