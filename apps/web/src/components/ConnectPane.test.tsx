import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { managedProviderFixtures, MOCK_PUBLIC_ORIGIN, providerFixtures } from '@/mocks/dto/providers';
import { ConnectPane, type ConnectPaneProps } from './ConnectPane';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = provider('jira');
const github = provider('github');

const props = (over: Partial<ConnectPaneProps> = {}): ConnectPaneProps => ({
  mode: 'add',
  providers: providerFixtures,
  provider: jira,
  onPick: vi.fn(),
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
const appDialog = (over: Partial<ConnectPaneProps> = {}) =>
  props({ mode: 'reconnect', provider: github, initialMethod: 'app', ...over });

const field = (name: string) => screen.getByLabelText(name) as HTMLInputElement;

describe('ConnectPane', () => {
  it('skips the method choice for one method', () => {
    render(<ConnectPane {...props()} />);
    expect(screen.getByRole('heading', { name: /Add connection.*Jira/ })).toBeInTheDocument();
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(field('Jira site')).toHaveAttribute('placeholder', 'https://your-team.atlassian.net');
    expect(field('Account email')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect' })).toBeInTheDocument();
  });

  it('asks how to connect when there are two methods and goes on to the fields of a form method', async () => {
    render(<ConnectPane {...props({ provider: github })} />);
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
    render(<ConnectPane {...props({ provider: provider('fake'), onStart, onSubmit })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(onStart).toHaveBeenCalledWith({ provider: 'fake', method: 'install', setup: {} });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('BR-1: a setup method shows the fields step, the file name after picking, and calls onStart with the setup', async () => {
    const onStart = vi.fn();
    render(<ConnectPane {...props({ provider: github, onStart })} />);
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
    render(<ConnectPane {...appDialog()} />);
    expect(field('Private key')).toHaveAccessibleDescription(/Stored encrypted\. It is never shown again\./);
  });

  it('BR-2: a missing file, a non-numeric App ID, a non-PEM file and an oversized file give the declared messages', async () => {
    const onStart = vi.fn();
    render(<ConnectPane {...appDialog({ onStart })} />);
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
    render(<ConnectPane {...appDialog({ onStart })} />);
    await userEvent.type(field('App ID'), '1');
    await userEvent.type(field('App slug'), 's');
    await userEvent.upload(field('Private key'), pemFile());
    await userEvent.click(screen.getByRole('button', { name: 'Continue to GitHub' }));
    expect(onStart).toHaveBeenCalledOnce();
  });

  it('clears the file but keeps the text fields when the server refuses the key', async () => {
    const { rerender } = render(<ConnectPane {...appDialog()} />);
    await userEvent.type(field('App ID'), '123456');
    await userEvent.type(field('App slug'), 'harbor-desk');
    await userEvent.upload(field('Private key'), pemFile());
    expect(await screen.findByText('harbor-desk.private-key.pem')).toBeInTheDocument();
    rerender(<ConnectPane {...appDialog({ fieldErrors: { slug: 'This slug does not match the App ID.' } })} />);
    expect(screen.getByText('This slug does not match the App ID.')).toBeInTheDocument();
    expect(screen.queryByText('harbor-desk.private-key.pem')).toBeNull();
    expect(field('App ID')).toHaveValue('123456');
    expect(field('App slug')).toHaveValue('harbor-desk');
  });

  it('BR-7: a reconnect opens on the fields with every non-secret field empty', () => {
    render(<ConnectPane {...appDialog()} />);
    expect(field('App ID')).toHaveValue('');
    expect(field('App slug')).toHaveValue('');
    expect(screen.queryByRole('radiogroup')).toBeNull();
  });

  it('while redirecting: fields read only, the button says Continuing to GitHub…', () => {
    render(<ConnectPane {...appDialog({ saving: true })} />);
    expect(field('App ID')).toHaveAttribute('readonly');
    const busy = screen.getByRole('button', { name: 'Continuing to GitHub…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('submits the method and what was typed', async () => {
    const onSubmit = vi.fn();
    render(<ConnectPane {...props({ onSubmit })} />);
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

  it('secret field is empty when the plugin is chosen again and has type password', async () => {
    const { rerender } = render(<ConnectPane {...props()} />);
    expect(field('API token')).toHaveAttribute('type', 'password');
    await userEvent.type(field('API token'), 'tok-1234');
    await userEvent.type(field('Account email'), 'kim@x.dev');
    expect(field('API token')).toHaveValue('tok-1234');
    rerender(<ConnectPane {...props({ provider: null })} />);
    expect(screen.queryByLabelText('API token')).toBeNull();
    rerender(<ConnectPane {...props()} />);
    expect(field('API token')).toHaveValue('');
    expect(field('API token')).toHaveAttribute('type', 'password');
    expect(field('Account email')).toHaveValue('');
  });

  it('keeps text fields after a form error and clears the secret', async () => {
    const { rerender } = render(<ConnectPane {...props()} />);
    await userEvent.type(field('Jira site'), 'https://harbor-labs.atlassian.net');
    await userEvent.type(field('Account email'), 'kim.hale@harborlabs.dev');
    await userEvent.type(field('API token'), 'tok-1234');
    rerender(<ConnectPane {...props({ formError: { requestId: 'req_01JD7Q3M8V2K' } })} />);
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
      <ConnectPane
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
    render(<ConnectPane {...props()} />);
    expect(field('API token')).toHaveAccessibleDescription(/Stored encrypted\. It is never shown again\./);
  });

  it('while saving: fields read only, Cancel disabled, Connect busy', () => {
    render(<ConnectPane {...props({ saving: true })} />);
    expect(field('Jira site')).toHaveAttribute('readonly');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    const busy = screen.getByRole('button', { name: 'Connecting…' });
    expect(busy).toBeDisabled();
    expect(busy).toHaveAttribute('aria-busy', 'true');
  });

  it('Cancel closes the pane', async () => {
    const onClose = vi.fn();
    render(<ConnectPane {...props({ onClose })} />);
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('BR-4: the title is the plain "Add connection" on the plugin step', () => {
    render(<ConnectPane {...props({ provider: null })} />);
    const heading = screen.getByRole('heading');
    expect(heading).toHaveTextContent(/^Add connection$/);
    expect(heading.querySelector('svg')).toBeNull();
  });

  it('BR-21: the header reads "Add connection · <name>" with a decorative mark on method and fields steps', () => {
    const { rerender } = render(<ConnectPane {...props({ provider: github })} />);
    // Method step.
    expect(screen.getByRole('radiogroup')).toBeInTheDocument();
    let heading = screen.getByRole('heading');
    expect(heading).toHaveTextContent(/Add connection\s*·\s*GitHub/);
    expect(heading.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    // Fields step.
    rerender(<ConnectPane {...props({ provider: jira })} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    heading = screen.getByRole('heading');
    expect(heading).toHaveTextContent(/Add connection\s*·\s*Jira/);
    expect(heading.querySelector('[aria-hidden="true"]')).not.toBeNull();
    expect(within(heading).queryByRole('img')).toBeNull();
  });

  it('BR-21: initials when the provider has no logo', () => {
    render(<ConnectPane {...props({ provider: acme })} />);
    const heading = screen.getByRole('heading');
    expect(heading.querySelector('svg')).toBeNull();
    const mark = screen.getByText('AB');
    expect(mark).toHaveAttribute('aria-hidden', 'true');
    expect(heading).toContainElement(mark);
  });

  it('BR-13: Reconnect header reads "Reconnect <name>" and shows Cancel, not Back', () => {
    render(<ConnectPane {...appDialog({ onBack: vi.fn() })} />);
    const heading = screen.getByRole('heading');
    expect(heading).toHaveTextContent(/^Reconnect\s*GitHub$/);
    expect(heading).not.toHaveTextContent('Add connection');
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Back to the choices' })).toBeNull();
  });

  it('BR-6: Back calls onBack on Add only', async () => {
    const onBack = vi.fn();
    const { rerender } = render(<ConnectPane {...props({ onBack })} />);
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Back to the choices' }));
    expect(onBack).toHaveBeenCalledOnce();
    rerender(<ConnectPane {...props({ mode: 'reconnect', onBack })} />);
    expect(screen.queryByRole('button', { name: 'Back to the choices' })).toBeNull();
  });

  it('#549: Back to the choices is first and Continue last in one footer row', () => {
    render(<ConnectPane {...props({ onBack: vi.fn() })} />);
    const back = screen.getByRole('button', { name: 'Back to the choices' });
    const next = screen.getByRole('button', { name: /^(Continue|Connect)/ });
    const footer = back.parentElement;
    expect(footer?.className).toMatch(/footer/);
    expect(footer?.firstElementChild).toBe(back);
    expect(footer?.lastElementChild).toBe(next);
  });

  it('BR-10: saving makes fields read only and Close and Escape call nothing', async () => {
    const onClose = vi.fn();
    render(<ConnectPane {...props({ saving: true, onClose })} />);
    expect(field('Jira site')).toHaveAttribute('readonly');
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await userEvent.keyboard('{Escape}');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('BR-11: Escape and Close call onClose when idle', async () => {
    const onClose = vi.fn();
    render(<ConnectPane {...props({ onClose })} />);
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('BR-11: an Escape a dialog or menu already took does not close the pane', () => {
    const onClose = vi.fn();
    render(<ConnectPane {...props({ onClose })} />);
    const taken = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    taken.preventDefault();
    document.dispatchEvent(taken);
    expect(onClose).not.toHaveBeenCalled();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('BR-17: no providers shows the no plugins message', () => {
    render(<ConnectPane {...props({ provider: null, providers: [] })} />);
    expect(screen.getByText('No plugins are available to connect.')).toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
  });

  it('BR-21: picking a plugin calls onPick at once', async () => {
    const onPick = vi.fn();
    render(<ConnectPane {...props({ provider: null, onPick })} />);
    await userEvent.click(screen.getByRole('radio', { name: /GitHub/ }));
    expect(onPick).toHaveBeenCalledExactlyOnceWith('github');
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

describe('ConnectPane data-driven help', () => {
  it('shows each field help through aria-describedby, and the origin with a copy button', () => {
    render(<ConnectPane {...props({ provider: trelloLike })} />);
    expect(field('API key')).toHaveAccessibleDescription(/open Trello Auth and copy the API key/);
    expect(field('API token')).toHaveAccessibleDescription(/Not the Secret/);
    expect(field('API token')).toHaveAccessibleDescription(/Stored encrypted/);
    expect(screen.getByText('Allowed origin')).toBeInTheDocument();
    expect(screen.getByText(MOCK_PUBLIC_ORIGIN)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Allowed origin' })).toBeInTheDocument();
    expect(screen.getByText(/Add it to the app's allowed origins/)).toBeInTheDocument();
  });

  it('shows a field help with its link and more links in new tabs, on a file field too, and the method note', () => {
    render(<ConnectPane {...appDialog()} />);
    expect(field('App ID')).toHaveAccessibleDescription(/numeric ID of your GitHub App/);
    for (const [name, href] of [
      ['Open GitHub App settings', 'https://github.com/settings/apps'],
      ['GitHub App quickstart', 'https://docs.github.com/en/apps/quickstart'],
      ['How to generate a private key', 'https://docs.github.com/en/apps/keys'],
    ] as const) {
      const link = linkNamed(name);
      expect(link, name).toHaveAttribute('href', href);
      expect(link, name).toHaveAttribute('target', '_blank');
      expect(link, name).toHaveAttribute('rel', 'noopener noreferrer');
    }
    expect(field('Private key')).toHaveAccessibleDescription(/Upload the \.pem file GitHub downloaded/);
    expect(screen.getByText(/must be installed on the GitHub account that owns the repositories/)).toBeInTheDocument();
  });

  it('a provider with no help and no origin shows none', () => {
    render(<ConnectPane {...props({ provider: acme })} />);
    expect(screen.queryByRole('button', { name: /^Copy / })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(field('API key')).not.toHaveAccessibleDescription();
  });

  it('a link built from the key is a hint until the key is typed, then encodes it, and never holds a secret', async () => {
    render(<ConnectPane {...props({ provider: trelloLike })} />);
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
    render(<ConnectPane {...props({ provider: trelloLike, onSubmit })} />);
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
    render(<ConnectPane {...props({ onSubmit })} />);
    await userEvent.type(field('Jira site'), 'your-team');
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Enter a full URL, like https://your-team.atlassian.net.')).toBeInTheDocument();
    expect(field('Jira site')).toHaveAttribute('aria-invalid', 'true');
    expect(field('API token')).toHaveAttribute('aria-invalid', 'true');
  });

  it('a server field error shows the manifest invalid message for that field', () => {
    render(<ConnectPane {...props({ provider: trelloLike, fieldErrors: { token: 'Bad value from the server' } })} />);
    expect(screen.getByText(/Trello refused this token\. Create it with Create token on Trello/)).toBeInTheDocument();
    expect(screen.queryByText('Bad value from the server')).toBeNull();
  });

  it('a field with no invalid message shows the server text', () => {
    render(<ConnectPane {...props({ provider: acme, fieldErrors: { token: 'Bad value from the server' } })} />);
    expect(screen.getByText('Bad value from the server')).toBeInTheDocument();
  });

  it('a refusal shows the manifest banner and marks the refused field', () => {
    render(
      <ConnectPane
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
    render(<ConnectPane {...props({ provider: acme, formError: { requestId: null }, error: 'refused' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Acme Board refused the details. Check them and try again.');
  });

  it('an unreachable provider shows its own banner', () => {
    render(<ConnectPane {...props({ provider: acme, formError: { requestId: null }, error: 'unavailable' })} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Acme Board did not answer. Try again in a moment.');
    expect(screen.getByRole('alert')).not.toHaveTextContent('refused');
  });

  it('warns that new credentials remove the webhook when reconnecting a connection that has one', () => {
    const { rerender } = render(<ConnectPane {...props({ provider: acme, webhookConfigured: true })} />);
    expect(
      screen.getByText(
        'New credentials remove the webhook and set the board to Polling. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at Acme Board.',
      ),
    ).toBeInTheDocument();
    rerender(<ConnectPane {...props({ provider: acme })} />);
    expect(screen.queryByText(/New credentials remove the webhook/)).toBeNull();
  });

  it('#772: says a board with no automatic trigger stays so under new credentials', () => {
    render(<ConnectPane {...props({ provider: acme, webhookConfigured: true, boardHasNoTrigger: true })} />);
    expect(
      screen.getByText(
        'New credentials remove the webhook. The board stays on No automatic trigger. Create it again with Configure webhook. If the old credentials no longer work, delete the old webhook at Acme Board.',
      ),
    ).toBeInTheDocument();
  });

  it('a failure clears the secret fields and keeps the key', async () => {
    const { rerender } = render(<ConnectPane {...props({ provider: trelloLike })} />);
    await userEvent.type(field('API key'), 'my-key');
    await userEvent.type(field('API token'), 'T0KEN');
    rerender(<ConnectPane {...props({ provider: trelloLike, formError: { requestId: null }, error: 'refused' })} />);
    expect(field('API token')).toHaveValue('');
    expect(field('API key')).toHaveValue('my-key');
  });
});

describe('GitLab methods', () => {
  const gitlab = provider('gitlab');

  it('BR-1: asks how to connect with the two methods and their descriptions', () => {
    render(<ConnectPane {...props({ provider: gitlab })} />);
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
    render(<ConnectPane {...props({ provider: gitlab })} />);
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
    render(<ConnectPane {...props({ provider: gitlab, initialMethod })} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(field(label)).toHaveAttribute('type', 'password');
  });
});

describe('ConnectPane while a started connect waits for the provider', () => {
  const PAGE = 'https://github.test/apps/desk/installations/new';
  const waitingPane = (waiting: ConnectPaneProps['waiting'], over: Partial<ConnectPaneProps> = {}) =>
    appDialog({ ...(waiting && { waiting }), ...over });

  it('says what it waits for, links to the provider in a new tab, and Back returns to the fields as typed', async () => {
    const onStopWaiting = vi.fn();
    const start = appDialog();
    const view = render(<ConnectPane {...start} />);
    await userEvent.type(field('App ID'), '1234567');
    view.rerender(
      <ConnectPane
        {...start}
        waiting={{ step: 'waiting', url: PAGE, opened: true, silent: false }}
        onStopWaiting={onStopWaiting}
      />,
    );
    expect(screen.getByRole('heading', { name: 'Waiting for GitHub' })).toHaveFocus();
    expect(screen.getByText(/GitHub opened in a new tab.*Agent Desk connects by itself/)).toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Open GitHub again' });
    expect(link).toHaveAttribute('href', PAGE);
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
    expect(screen.queryByLabelText('App ID')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Back to the details' }));
    expect(onStopWaiting).toHaveBeenCalledOnce();
    view.rerender(<ConnectPane {...start} />);
    expect(field('App ID')).toHaveValue('1234567');
  });

  it('asks the person to open the provider when the browser blocked the tab, and says when it does not answer', () => {
    render(<ConnectPane {...waitingPane({ step: 'waiting', url: PAGE, opened: false, silent: true })} />);
    expect(screen.getByRole('link', { name: 'Open GitHub' })).toHaveAttribute('href', PAGE);
    expect(screen.getByText(/Open GitHub with the button below/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('GitHub is not answering. Agent Desk keeps trying.');
  });

  it('while it tries again it says so, with no step for the person to open', () => {
    render(<ConnectPane {...waitingPane({ step: 'retrying' })} />);
    expect(screen.getByRole('heading', { name: 'Trying again' })).toHaveFocus();
    expect(screen.getByRole('status')).toHaveTextContent('GitHub is not answering. Agent Desk keeps trying.');
    expect(screen.queryByRole('link', { name: /Open GitHub/ })).toBeNull();
    expect(screen.queryByText(/opened in a new tab|with the button below/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Back to the details' })).toBeInTheDocument();
  });

  it('says when an owner has to approve', () => {
    render(<ConnectPane {...waitingPane({ step: 'approval', url: PAGE, opened: true, silent: false })} />);
    expect(screen.getByRole('heading', { name: 'Waiting for an approval' })).toBeInTheDocument();
    expect(screen.getByText(/An owner of the GitHub account has to approve the request first/)).toBeInTheDocument();
  });

  it('names the filled optional fields that make the provider ask for a confirmation', async () => {
    const start = appDialog();
    const view = render(<ConnectPane {...start} />);
    const waiting = { step: 'confirm', url: PAGE, opened: true, silent: false } as const;
    view.rerender(<ConnectPane {...start} waiting={waiting} />);
    expect(screen.queryByText(/asks for this because/)).toBeNull();
    view.rerender(<ConnectPane {...start} />);
    await userEvent.type(field('Client ID'), 'Iv1.abc');
    await userEvent.type(field('Client secret'), 'shh');
    view.rerender(<ConnectPane {...start} waiting={waiting} />);
    expect(screen.getByRole('heading', { name: 'Confirm on GitHub' })).toBeInTheDocument();
    expect(
      screen.getByText(/because Client ID and Client secret are filled in.*Agent Desk can connect without them/),
    ).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent('shh');
  });

  it('asks which account and connects the picked one', async () => {
    const onChooseAccount = vi.fn();
    const accounts = [
      { id: '11', name: 'harbor-labs' },
      { id: '12', name: 'kim-hale' },
    ];
    render(<ConnectPane {...waitingPane({ step: 'choose', url: PAGE, accounts }, { onChooseAccount })} />);
    const group = screen.getByRole('radiogroup', { name: 'GitHub account' });
    expect(within(group).getAllByRole('radio')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Connect' })).toBeDisabled();
    await userEvent.click(within(group).getByRole('radio', { name: 'kim-hale' }));
    await userEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(onChooseAccount).toHaveBeenCalledExactlyOnceWith('12');
    expect(screen.getByRole('link', { name: 'Add an account on GitHub' })).toHaveAttribute('href', PAGE);
  });
});

const gitlab = provider('gitlab');
const guideButton = () => screen.queryByRole('button', { name: 'Read the setup guide' });
const guideLine = (name: string) => screen.queryByText(`Not sure what to set up at ${name}?`);
const openGuide = () => userEvent.click(screen.getByRole('button', { name: 'Read the setup guide' }));
/** The open guide dialog, once the Markdown under `heading` is drawn. */
const guideDialog = async (title: string, heading: string) => {
  const dialog = await screen.findByRole('dialog', { name: title });
  await within(dialog).findByRole('heading', { name: heading });
  return dialog;
};
const closeGuide = (dialog: HTMLElement) =>
  userEvent.click(within(dialog).getByText('Close', { selector: 'button, button *' }));
const pickRadio = (name: RegExp) => userEvent.click(screen.getByRole('radio', { name }));
const CALLBACK = `${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback`;

describe('ConnectPane setup guides', () => {
  it('GitHub App shows the connections callback URL with Copy', () => {
    render(<ConnectPane {...appDialog()} />);
    expect(screen.getByText('Callback URL')).toBeInTheDocument();
    expect(screen.getByText(CALLBACK)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Callback URL' })).toBeInTheDocument();
    expect(
      screen.getByText('Add it as a Callback URL in your GitHub App if you fill in Client ID and Client secret.'),
    ).toBeInTheDocument();
  });

  it('shows the guide line for the selected method on choose and fields', async () => {
    render(<ConnectPane {...props({ provider: github })} />);
    expect(guideLine('GitHub')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(guideLine('GitHub')).toBeInTheDocument();
    await openGuide();
    await guideDialog('GitHub setup guide: GitHub App', 'GitHub App sample guide');
  });

  it('the radio changes which guide opens', async () => {
    render(<ConnectPane {...props({ provider: gitlab })} />);
    await openGuide();
    await closeGuide(await guideDialog('GitLab setup guide: Bot account', 'GitLab bot account sample guide'));
    await pickRadio(/Personal access token/);
    await openGuide();
    const token = await guideDialog(
      'GitLab setup guide: Personal access token',
      'GitLab personal access token sample guide',
    );
    expect(token).not.toHaveTextContent('GitLab bot account sample guide');
    await closeGuide(token);
    await pickRadio(/Bot account/);
    await openGuide();
    await guideDialog('GitLab setup guide: Bot account', 'GitLab bot account sample guide');
  });

  it("reconnect opens the saved method's guide", async () => {
    render(<ConnectPane {...props({ mode: 'reconnect', provider: github, initialMethod: 'pat' })} />);
    await openGuide();
    await guideDialog('GitHub setup guide: Personal access token', 'GitHub personal access token sample guide');
  });

  it('the token method shows no callback URL', async () => {
    render(<ConnectPane {...props({ provider: github })} />);
    await pickRadio(/Personal access token/);
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(guideLine('GitHub')).toBeInTheDocument();
    expect(screen.queryByText('Callback URL')).toBeNull();
    expect(screen.queryByText(CALLBACK)).toBeNull();
  });

  it('the callback stays when Client ID is typed', async () => {
    render(<ConnectPane {...appDialog()} />);
    await userEvent.type(field('Client ID'), 'Iv1.abc');
    expect(screen.getByText(CALLBACK)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Copy Callback URL' })).toBeInTheDocument();
  });

  it('Close and Escape keep the pane and typed secrets', async () => {
    const onClose = vi.fn();
    render(<ConnectPane {...appDialog({ onClose })} />);
    await userEvent.type(field('App ID'), '123456');
    await userEvent.type(field('Client secret'), 'TYPED-SECRET-751');
    await userEvent.upload(field('Private key'), pemFile());
    const unchanged = () => {
      expect(screen.queryByRole('dialog', { name: /setup guide/ })).toBeNull();
      expect(field('App ID')).toHaveValue('123456');
      expect(field('Client secret')).toHaveValue('TYPED-SECRET-751');
      expect(screen.getByText('harbor-desk.private-key.pem')).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    };
    await openGuide();
    await closeGuide(await guideDialog('GitHub setup guide: GitHub App', 'GitHub App sample guide'));
    unchanged();
    await openGuide();
    await guideDialog('GitHub setup guide: GitHub App', 'GitHub App sample guide');
    await userEvent.keyboard('{Escape}');
    unchanged();
    // With the guide gone, Escape is the pane's again.
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('a guide open when the waiting step starts is closed for good, and Escape is the pane’s again', async () => {
    const onClose = vi.fn();
    const { rerender } = render(<ConnectPane {...appDialog({ onClose })} />);
    await openGuide();
    await guideDialog('GitHub setup guide: GitHub App', 'GitHub App sample guide');
    const waiting = { step: 'waiting', url: 'https://github.invalid/install', opened: true, silent: false } as const;
    rerender(<ConnectPane {...appDialog({ onClose, waiting })} />);
    expect(screen.queryByRole('dialog', { name: /setup guide/ })).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledOnce();
    rerender(<ConnectPane {...appDialog({ onClose })} />);
    expect(screen.queryByRole('dialog', { name: /setup guide/ })).toBeNull();
  });

  it('typed values are not in the guide', async () => {
    render(<ConnectPane {...appDialog()} />);
    const typed = ['TYPED-APPID-751', 'typed-slug-751', 'TYPED-CLIENT-751', 'TYPED-SECRET-751'];
    for (const [index, label] of ['App ID', 'App slug', 'Client ID', 'Client secret'].entries()) {
      await userEvent.type(field(label), typed[index] ?? '');
    }
    await userEvent.upload(field('Private key'), pemFile('k.pem', 'TYPED-KEY-751'));
    await openGuide();
    const dialog = await guideDialog('GitHub setup guide: GitHub App', 'GitHub App sample guide');
    for (const value of [...typed, 'TYPED-KEY-751']) expect(dialog).not.toHaveTextContent(value);
  });

  it("a method with no guide has no line and never a sibling's", async () => {
    const half = { ...gitlab, connect: gitlab.connect.map((m) => (m.id === 'pat' ? { ...m, guide: undefined } : m)) };
    render(<ConnectPane {...props({ provider: half })} />);
    expect(guideLine('GitLab')).toBeInTheDocument();
    await pickRadio(/Personal access token/);
    expect(guideLine('GitLab')).toBeNull();
    expect(guideButton()).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(guideButton()).toBeNull();
  });

  it('the picker and waiting steps show no guide line', () => {
    const { rerender } = render(<ConnectPane {...props({ provider: null })} />);
    expect(guideButton()).toBeNull();
    rerender(<ConnectPane {...appDialog()} />);
    expect(guideLine('GitHub')).toBeInTheDocument();
    rerender(<ConnectPane {...appDialog({ waiting: { step: 'retrying' } })} />);
    expect(guideLine('GitHub')).toBeNull();
    expect(guideButton()).toBeNull();
  });
});
