import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { managedProviderFixtures, MOCK_PUBLIC_ORIGIN, providerFixtures } from '@/mocks/dto/providers';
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
  onStart: vi.fn(),
  onClose: vi.fn(),
  ...over,
});

const pem = '-----BEGIN RSA PRIVATE KEY-----\r\nabc\r\n-----END RSA PRIVATE KEY-----\r\n';
const pemFile = (name = 'harbor-desk.private-key.pem', text = pem) => new File([text], name, { type: 'text/plain' });
const appDialog = (over: Partial<ConnectDialogProps> = {}) =>
  props({ provider: github, initialMethod: 'app', ...over });

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('ConnectDialog', () => {
  it('skips the method choice for one method', () => {
    render(<ConnectDialog {...props()} />);
    expect(screen.getByRole('dialog', { name: 'Connect Jira' })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(field('Jira site')).toHaveAttribute('placeholder', 'https://your-team.atlassian.net');
    expect(field('Account email')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
  });

  it('asks how to connect when there are two methods and goes on to the fields of a form method', async () => {
    render(<ConnectDialog {...props({ provider: github })} />);
    const group = screen.getByRole('radiogroup', { name: 'How should Agent Desk connect?' });
    expect(group).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'GitHub App' })).toBeChecked();
    await userEvent.click(screen.getByRole('radio', { name: 'Personal access token' }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(field('Personal access token')).toHaveAttribute('type', 'password');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('BR-15: a redirect method with no setup has no fields step: Continue starts it at once', async () => {
    const onStart = vi.fn();
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ provider: provider('fake'), onStart, onSubmit })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onStart).toHaveBeenCalledWith({ provider: 'fake', method: 'install', setup: {} });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('BR-1: a setup method shows the fields step, the file name after picking, and calls onStart with the setup', async () => {
    const onStart = vi.fn();
    render(<ConnectDialog {...props({ provider: github, onStart })} />);
    expect(screen.getByRole('radio', { name: 'GitHub App' })).toBeChecked();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onStart).not.toHaveBeenCalled();
    await userEvent.type(field('App ID'), '123456');
    await userEvent.type(field('App slug'), 'harbor-desk');
    await userEvent.upload(field('Private key'), pemFile());
    expect(await screen.findByText('harbor-desk.private-key.pem')).toBeInTheDocument();
    expect(field('Private key')).toHaveAccessibleDescription(/harbor-desk\.private-key\.pem/);
    expect(screen.getByRole('button', { name: 'Continue to GitHub' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(onStart).toHaveBeenCalledWith({
      provider: 'github',
      method: 'app',
      setup: {
        appId: '123456',
        slug: 'harbor-desk',
        privateKey: pem,
        clientId: '',
        clientSecret: '',
      },
    });
    // BR-1: the connect form asks for identity and credentials only, never a webhook secret.
    expect(screen.queryByLabelText(/webhook secret/i)).toBeNull();
  });

  it('says the key is stored encrypted and never shown again', () => {
    render(<ConnectDialog {...appDialog()} />);
    expect(field('Private key')).toHaveAccessibleDescription(/Stored encrypted\. It is never shown again\./);
  });

  it('BR-2: a missing file, a non-numeric App ID, a non-PEM file and an oversized file give the declared messages', async () => {
    const onStart = vi.fn();
    render(<ConnectDialog {...appDialog({ onStart })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(screen.getByText('Enter the numeric App ID.')).toBeInTheDocument();
    expect(screen.getByText('Enter the App slug.')).toBeInTheDocument();
    expect(screen.getByText('Choose the private key file (.pem) for this App.')).toBeInTheDocument();

    await userEvent.type(field('App ID'), '12ab');
    await userEvent.type(field('App slug'), 'harbor-desk');
    await userEvent.upload(field('Private key'), pemFile('notes.pem', 'hello'));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(screen.getByText('Enter the numeric App ID.')).toBeInTheDocument();
    expect(
      screen.getByText('This file is not a PEM private key. Choose the .pem file GitHub gave you.'),
    ).toBeInTheDocument();
    // The file is cleared; App ID and slug stay.
    expect(screen.queryByText('notes.pem')).toBeNull();
    expect(field('App ID')).toHaveValue('12ab');
    expect(field('App slug')).toHaveValue('harbor-desk');

    await userEvent.clear(field('App ID'));
    await userEvent.type(field('App ID'), '123456');
    await userEvent.upload(field('Private key'), pemFile('big.pem', `${pem}${' '.repeat(16384)}`));
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(
      screen.getByText('This file is not a PEM private key. Choose the .pem file GitHub gave you.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('big.pem')).toBeNull();
    expect(onStart).not.toHaveBeenCalled();
  });

  it('accepts a PEM with CRLF line ends', async () => {
    const onStart = vi.fn();
    render(<ConnectDialog {...appDialog({ onStart })} />);
    await userEvent.type(field('App ID'), '1');
    await userEvent.type(field('App slug'), 's');
    await userEvent.upload(field('Private key'), pemFile());
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(onStart).toHaveBeenCalledOnce();
  });

  it('clears the file but keeps the text fields when the server refuses the key', async () => {
    const { rerender } = render(<ConnectDialog {...appDialog()} />);
    await userEvent.type(field('App ID'), '123456');
    await userEvent.type(field('App slug'), 'harbor-desk');
    await userEvent.upload(field('Private key'), pemFile());
    expect(await screen.findByText('harbor-desk.private-key.pem')).toBeInTheDocument();
    rerender(<ConnectDialog {...appDialog({ fieldErrors: { slug: 'This slug does not match the App ID.' } })} />);
    expect(screen.getByText('This slug does not match the App ID.')).toBeInTheDocument();
    expect(screen.queryByText('harbor-desk.private-key.pem')).toBeNull();
    expect(field('App ID')).toHaveValue('123456');
    expect(field('App slug')).toHaveValue('harbor-desk');
  });

  it('BR-7: a reconnect opens on the fields with every non-secret field empty', () => {
    render(<ConnectDialog {...appDialog()} />);
    expect(field('App ID')).toHaveValue('');
    expect(field('App slug')).toHaveValue('');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('while redirecting: fields read only, the button says Continuing to GitHub…', () => {
    render(<ConnectDialog {...appDialog({ saving: true })} />);
    expect(field('App ID')).toHaveAttribute('readonly');
    const busy = screen.getByRole('button', { name: 'Continuing to GitHub…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('submits the method and what was typed', async () => {
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ onSubmit })} />);
    await userEvent.type(field('Jira site'), 'https://harbor-labs.atlassian.net');
    await userEvent.type(field('Account email'), 'kim.hale@harborlabs.dev');
    await userEvent.type(field('API token'), 'tok-1234');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSubmit).toHaveBeenCalledWith('api-token', {
      site: 'https://harbor-labs.atlassian.net',
      email: 'kim.hale@harborlabs.dev',
      apiToken: 'tok-1234',
    });
  });

  it('secret field is empty on reopen and has type password', async () => {
    const { rerender } = render(<ConnectDialog {...props()} />);
    expect(field('API token')).toHaveAttribute('type', 'password');
    await userEvent.type(field('API token'), 'tok-1234');
    await userEvent.type(field('Account email'), 'kim@x.dev');
    expect(field('API token')).toHaveValue('tok-1234');
    rerender(<ConnectDialog {...props({ open: false })} />);
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<ConnectDialog {...props({ open: true })} />);
    expect(field('API token')).toHaveValue('');
    expect(field('API token')).toHaveAttribute('type', 'password');
    expect(field('Account email')).toHaveValue('');
  });

  it('keeps text fields after a form error and clears the secret', async () => {
    const { rerender } = render(<ConnectDialog {...props()} />);
    await userEvent.type(field('Jira site'), 'https://harbor-labs.atlassian.net');
    await userEvent.type(field('Account email'), 'kim.hale@harborlabs.dev');
    await userEvent.type(field('API token'), 'tok-1234');
    rerender(<ConnectDialog {...props({ formError: { requestId: 'req_01JD7Q3M8V2K' } })} />);
    const banner = screen.getByRole('alert');
    expect(banner).toHaveTextContent('Could not connect to Jira');
    expect(banner).toHaveTextContent('Check the details and try again.');
    expect(banner).toHaveTextContent('Request ID: req_01JD7Q3M8V2K');
    expect(field('Jira site')).toHaveValue('https://harbor-labs.atlassian.net');
    expect(field('Account email')).toHaveValue('kim.hale@harborlabs.dev');
    expect(field('API token')).toHaveValue('');
  });

  it('shows the error of each field and marks it invalid', () => {
    render(
      <ConnectDialog
        {...props({
          fieldErrors: {
            site: 'Enter a full URL, like https://your-team.atlassian.net.',
            apiToken: 'Enter the API token.',
          },
        })}
      />,
    );
    expect(field('Jira site')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Jira site')).toHaveAccessibleDescription(
      /Enter your Atlassian Cloud address, like https:\/\/your-team\.atlassian\.net, with no path or port\./,
    );
    expect(field('API token')).toHaveAttribute('aria-invalid', 'true');
    expect(field('Account email')).not.toHaveAttribute('aria-invalid', 'true');
  });

  it('says the secret is stored encrypted and never shown again', () => {
    render(<ConnectDialog {...props()} />);
    expect(field('API token')).toHaveAccessibleDescription(/Stored encrypted\. It is never shown again\./);
  });

  it('while saving: fields read only, Cancel disabled, Connect busy', () => {
    render(<ConnectDialog {...props({ saving: true })} />);
    expect(field('Jira site')).toHaveAttribute('readonly');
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

const managed = (id: string) => {
  const found = managedProviderFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const trelloLike = managed('trello-managed');
const acme = managed('acme-board');
const linkNamed = (name: string) => screen.queryByRole('link', { name });

describe('ConnectDialog data-driven help', () => {
  it('shows each field help through aria-describedby, and the origin with a copy button', () => {
    render(<ConnectDialog {...props({ provider: trelloLike })} />);
    expect(field('API key')).toHaveAccessibleDescription(/open Trello Auth and copy the API key/);
    expect(field('API token')).toHaveAccessibleDescription(/Not the Secret/);
    expect(field('API token')).toHaveAccessibleDescription(/Stored encrypted/);
    expect(screen.getByText('Allowed origin')).toBeInTheDocument();
    expect(screen.getByText(MOCK_PUBLIC_ORIGIN)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Allowed origin' })).toBeInTheDocument();
    expect(screen.getByText(/Add it to the app's allowed origins/)).toBeInTheDocument();
  });

  it('a provider with no help and no origin shows none', () => {
    render(<ConnectDialog {...props({ provider: acme })} />);
    expect(screen.queryByRole('button', { name: /^Copy / })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(field('API key')).not.toHaveAccessibleDescription();
  });

  it('a link built from the key is a hint until the key is typed, then encodes it, and never holds a secret', async () => {
    render(<ConnectDialog {...props({ provider: trelloLike })} />);
    expect(linkNamed("Open Trello's app page")).toHaveAttribute('href', 'https://trello.com/apps/admin');
    expect(linkNamed('Create token on Trello')).toBeNull();
    expect(field('API token')).toHaveAccessibleDescription(/Enter the API key to get the link\./);

    await userEvent.type(field('API token'), 'T0KEN');
    await userEvent.type(field('API secret'), 'S3CRET');
    await userEvent.type(field('API key'), 'a&b c');
    const link = linkNamed('Create token on Trello');
    expect(link).toHaveAttribute('href', expect.stringContaining('key=a%26b%20c&name='));
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(link?.getAttribute('href')).not.toMatch(/T0KEN|S3CRET/);
    expect(field('API token')).not.toHaveAccessibleDescription(/get this link/);

    await userEvent.clear(field('API key'));
    expect(linkNamed('Create token on Trello')).toBeNull();
    expect(field('API token')).toHaveAccessibleDescription(/Enter the API key to get the link\./);
  });

  it('empty and spaces-only fields give field errors and nothing is submitted', async () => {
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ provider: trelloLike, onSubmit })} />);
    await userEvent.type(field('API key'), '   ');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Enter the API key.')).toBeInTheDocument();
    expect(screen.getByText('Enter the API token.')).toBeInTheDocument();
    expect(field('API key')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(field('API key'), 'k');
    expect(screen.queryByText('Enter the API key.')).toBeNull();
  });

  it('a typed value that is not a full URL gets the URL error beside the empty fields, and nothing is submitted', async () => {
    const onSubmit = vi.fn();
    render(<ConnectDialog {...props({ onSubmit })} />);
    await userEvent.type(field('Jira site'), 'your-team');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a full URL, like https://your-team.atlassian.net.')).toBeInTheDocument();
    expect(field('Jira site')).toHaveAttribute('aria-invalid', 'true');
    expect(field('API token')).toHaveAttribute('aria-invalid', 'true');
  });

  it('a server field error shows the manifest invalid message for that field', () => {
    render(<ConnectDialog {...props({ provider: trelloLike, fieldErrors: { token: 'Bad value from the server' } })} />);
    expect(screen.getByText(/Trello refused this token\. Create it with Create token on Trello/)).toBeInTheDocument();
    expect(screen.queryByText('Bad value from the server')).toBeNull();
  });

  it('a field with no invalid message shows the server text', () => {
    render(<ConnectDialog {...props({ provider: acme, fieldErrors: { token: 'Bad value from the server' } })} />);
    expect(screen.getByText('Bad value from the server')).toBeInTheDocument();
  });

  it('a refusal shows the manifest banner and marks the refused field', () => {
    render(
      <ConnectDialog
        {...props({ provider: trelloLike, formError: { requestId: 'req-1' }, error: 'refused', refusedField: 'token' })}
      />,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Trello refused the key or token');
    expect(screen.getByRole('alert')).toHaveTextContent('Check both values. The Secret is not the token.');
    expect(screen.getByRole('alert')).toHaveTextContent('Request ID: req-1');
    expect(field('API token')).toHaveAttribute('aria-invalid', 'true');
    expect(field('API key')).not.toHaveAttribute('aria-invalid');
  });

  it('a refusal without manifest text says the provider refused the details', () => {
    render(<ConnectDialog {...props({ provider: acme, formError: { requestId: null }, error: 'refused' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Acme Board refused the details. Check them and try again.');
  });

  it('an unreachable provider shows its own banner', () => {
    render(<ConnectDialog {...props({ provider: acme, formError: { requestId: null }, error: 'unavailable' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Acme Board did not answer. Try again in a moment.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('refused');
  });

  it('warns that new credentials remove the webhook when reconnecting a connection that has one', () => {
    const { rerender } = render(<ConnectDialog {...props({ provider: acme, webhookConfigured: true })} />);
    expect(
      screen.getByText(
        'New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at Acme Board.',
      ),
    ).toBeInTheDocument();
    rerender(<ConnectDialog {...props({ provider: acme })} />);
    expect(screen.queryByText(/New credentials remove the webhook/)).toBeNull();
  });

  it('a failure clears the secret fields and keeps the key', async () => {
    const { rerender } = render(<ConnectDialog {...props({ provider: trelloLike })} />);
    await userEvent.type(field('API key'), 'my-key');
    await userEvent.type(field('API token'), 'T0KEN');
    rerender(<ConnectDialog {...props({ provider: trelloLike, formError: { requestId: null }, error: 'refused' })} />);
    expect(field('API token')).toHaveValue('');
    expect(field('API key')).toHaveValue('my-key');
  });
});

describe('GitLab methods', () => {
  const gitlab = provider('gitlab');

  it('BR-1: asks how to connect with the two methods and their descriptions', () => {
    render(<ConnectDialog {...props({ provider: gitlab })} />);
    expect(screen.getByRole('radiogroup', { name: 'How should Agent Desk connect?' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Bot account/ })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: /Personal access token/ })).toBeInTheDocument();
    expect(screen.getByText(/Agent Desk acts as a bot\./)).toBeInTheDocument();
    expect(screen.getByText(/Agent Desk acts as you\./)).toBeInTheDocument();
  });

  it.each([
    ['Bot account', 'Access token', /Needs the api and write_repository scopes\. Give a project or group token/],
    ['Personal access token', 'Personal access token', /Needs the api and write_repository scopes\./],
  ])('BR-1: %s leads to its one masked field with help', async (method, label, help) => {
    render(<ConnectDialog {...props({ provider: gitlab })} />);
    await userEvent.click(screen.getByRole('radio', { name: new RegExp(method) }));
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(field(label)).toHaveAttribute('type', 'password');
    expect(field(label)).toHaveAccessibleDescription(help);
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it.each([
    ['pat', 'Personal access token'],
    ['bot', 'Access token'],
  ])('BR-24: initialMethod %s opens on %s with no radiogroup', (initialMethod, label) => {
    render(<ConnectDialog {...props({ provider: gitlab, initialMethod })} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(field(label)).toHaveAttribute('type', 'password');
  });
});
