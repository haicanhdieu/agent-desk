import { composeStories } from '@storybook/react-vite';
import { useState } from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  draftOf,
  emptySecretModeDraft,
  gatewayOf,
  secretChangeNeedsValue,
  SecretModeFields,
  validateSecretMode,
  type GatewaySpec,
  type SecretModeDraft,
  type SecretModeFieldsProps,
} from './SecretModeFields';
import * as storyModule from './SecretModeFields.stories';

function Harness({
  initial = emptySecretModeDraft,
  onDraft,
  ...rest
}: { initial?: SecretModeDraft; onDraft?: (d: SecretModeDraft) => void } & Partial<SecretModeFieldsProps>) {
  const [value, setValue] = useState(initial);
  return (
    <SecretModeFields
      {...rest}
      value={value}
      onChange={(d) => {
        setValue(d);
        onDraft?.(d);
      }}
    />
  );
}

const list = () => screen.getByRole('combobox', { name: 'How the site takes it' });
const scriptLine = () => screen.getByText('Your script sends').closest('p');
const methodsSection = () => screen.getByText('Limit to some methods').closest('details');

const gatewayDraft = (over: Partial<SecretModeDraft> = {}): SecretModeDraft => ({
  ...emptySecretModeDraft,
  mode: 'gateway',
  hosts: ['registry.npmjs.org'],
  ...over,
});

describe('SecretModeFields modes', () => {
  it('shows the three modes and picks each one', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness onDraft={(d) => (last = d)} />);
    for (const [name, mode] of [
      ['Gateway', 'gateway'],
      ['Setup only', 'setup_only'],
      ['Exposed', 'exposed'],
    ] as const) {
      await user.click(screen.getByRole('radio', { name }));
      expect(last?.mode).toBe(mode);
    }
  });

  it('disables Exposed with the Owner only reason read through aria-describedby', () => {
    render(<Harness exposedDisabled={{ reason: 'Only an organization owner can add an exposed secret.' }} />);
    const exposed = screen.getByRole('radio', { name: 'Exposed' });
    expect(exposed).toBeDisabled();
    expect(exposed).toHaveAccessibleDescription(/Only an organization owner can add an exposed secret\./);
  });

  it('has no mode picked and no Gateway fields for a fresh draft', () => {
    render(<Harness />);
    for (const r of screen.getAllByRole('radio')) expect(r).not.toBeChecked();
    expect(screen.queryByText('Sites that need it')).toBeNull();
  });

  it('shows the sites, the choice, the script line and a closed Methods section, in that order', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));
    const parts = [
      screen.getByRole('textbox', { name: 'Sites that need it' }),
      list(),
      screen.getByText('Your script sends'),
      screen.getByText('Limit to some methods'),
    ];
    for (const [i, part] of parts.slice(1).entries()) {
      expect(parts[i].compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(methodsSection()).not.toHaveAttribute('open');
    expect(screen.queryByLabelText('Header name')).toBeNull();
    expect(screen.queryByLabelText('Prefix (optional)')).toBeNull();
    expect(screen.getAllByRole('textbox')).toEqual([parts[0]]);
  });

  it('offers five choices with Bearer token picked for a new secret, and six methods', () => {
    render(<Harness initial={gatewayDraft()} />);
    expect(
      within(list())
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Bearer token', 'API key header', 'Basic auth', 'URL parameter', 'Custom']);
    expect(list()).toHaveDisplayValue('Bearer token');
    const methods = within(screen.getByRole('group', { name: 'Methods' })).getAllByRole('checkbox');
    expect(methods.map((m) => m.getAttribute('aria-label') ?? m.closest('label')?.textContent)).toEqual([
      'GET',
      'HEAD',
      'POST',
      'PUT',
      'PATCH',
      'DELETE',
    ]);
  });

  it('keeps the Gateway fields when the person switches mode and back', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));
    await user.type(
      screen.getByRole('textbox', { name: 'Sites that need it' }),
      'api.abc.com{Enter}registry.npmjs.org{Enter}',
    );
    await user.selectOptions(list(), 'Basic auth');
    await user.type(screen.getByLabelText('User name (optional)'), 'deploy-bot');
    await user.selectOptions(list(), 'URL parameter');
    await user.clear(screen.getByLabelText('Parameter name'));
    await user.type(screen.getByLabelText('Parameter name'), 'access_token');
    await user.selectOptions(list(), 'Custom');
    await user.type(screen.getByLabelText('Header name'), 'X-Abc-Auth');
    await user.type(screen.getByLabelText('Prefix (optional)'), 'Token');
    await user.click(screen.getByText('Limit to some methods'));
    await user.click(screen.getByRole('checkbox', { name: 'GET' }));
    await user.click(screen.getByRole('checkbox', { name: 'POST' }));

    await user.click(screen.getByRole('radio', { name: 'Setup only' }));
    await user.click(screen.getByRole('radio', { name: 'Exposed' }));
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));

    for (const host of ['api.abc.com', 'registry.npmjs.org']) {
      expect(screen.getByRole('button', { name: `Remove label ${host}` })).toBeInTheDocument();
    }
    expect(list()).toHaveDisplayValue('Custom');
    expect(screen.getByLabelText('Header name')).toHaveValue('X-Abc-Auth');
    expect(screen.getByLabelText('Prefix (optional)')).toHaveValue('Token');
    await user.click(screen.getByText('Limit to some methods'));
    const ticked = within(screen.getByRole('group', { name: 'Methods' }))
      .getAllByRole<HTMLInputElement>('checkbox')
      .map((box) => box.checked);
    // GET, HEAD, POST, PUT, PATCH, DELETE
    expect(ticked).toEqual([true, false, true, false, false, false]);
    await user.selectOptions(list(), 'Basic auth');
    expect(screen.getByLabelText('User name (optional)')).toHaveValue('deploy-bot');
    await user.selectOptions(list(), 'URL parameter');
    expect(screen.getByLabelText('Parameter name')).toHaveValue('access_token');
  });

  it.each<[string, GatewaySpec['methods'], boolean]>([
    ['ticked methods', ['GET', 'POST'], true],
    ['no methods', undefined, false],
  ])('a saved secret with %s opens the Methods section: %s', (_, methods, open) => {
    const saved = draftOf('gateway', { hosts: ['api.abc.com'], attach: { kind: 'basic' }, methods });
    render(<Harness initial={saved} />);
    expect(methodsSection()?.open).toBe(open);
  });

  it('leaves the Methods section as the person has it while methods are ticked and unticked', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ methods: ['GET'] })} onDraft={(d) => (last = d)} />);
    await user.click(screen.getByRole('checkbox', { name: 'GET' }));
    expect(methodsSection()?.open).toBe(true);
    // None ticked means every method: the attach names none.
    expect(last && gatewayOf(last)).not.toHaveProperty('methods');
  });

  it.each(['Setup only', 'Exposed'])('shows none of the Gateway fields with %s picked', async (mode) => {
    const user = userEvent.setup();
    render(<Harness initial={gatewayDraft({ choice: 'custom', methods: ['GET'] })} />);
    await user.click(screen.getByRole('radio', { name: mode }));
    expect(screen.queryByText('Sites that need it')).toBeNull();
    expect(screen.queryByText('How the site takes it')).toBeNull();
    expect(screen.queryByText('Your script sends')).toBeNull();
    expect(screen.queryByText('Limit to some methods')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
  });

  it('shows the extra boxes of each choice', async () => {
    const user = userEvent.setup();
    render(<Harness initial={gatewayDraft()} />);
    const boxes = () =>
      screen
        .getAllByRole('textbox')
        .slice(1)
        .map((box) => (box as HTMLInputElement).labels?.[0]?.textContent);
    for (const [choice, labels] of [
      ['API key header', []],
      ['Basic auth', ['User name (optional)']],
      ['URL parameter', ['Parameter name']],
      ['Custom', ['Header name', 'Prefix (optional)']],
      ['Bearer token', []],
    ] as const) {
      await user.selectOptions(list(), choice);
      expect(boxes()).toEqual(labels);
    }
    await user.selectOptions(list(), 'URL parameter');
    expect(screen.getByLabelText('Parameter name')).toHaveValue('api_key');
  });

  it.each([
    [{}, 'Authorization: Bearer $NAME'],
    [{ choice: 'apikey' }, 'X-API-Key: $NAME'],
    [{ choice: 'basic' }, 'password $NAME'],
    [{ choice: 'basic', username: 'deploy-bot' }, 'user deploy-bot, password $NAME'],
    [{ choice: 'query' }, 'https://registry.npmjs.org/…?api_key=$NAME'],
    [{ choice: 'query', hosts: [], param: '' }, 'https://<first site>/…?<parameter>=$NAME'],
    [{ choice: 'custom', header: 'X-Abc-Auth', scheme: 'Token' }, 'X-Abc-Auth: Token $NAME'],
    [{ choice: 'custom' }, '<header name>: $NAME'],
    [{ choice: 'custom', header: 'X-Abc-Auth' }, 'X-Abc-Auth: $NAME'],
    [{ choice: 'query', hosts: ['api.abc.com:8443', 'files.abc.com'] }, 'https://api.abc.com:8443/…?api_key=$NAME'],
  ] satisfies [Partial<SecretModeDraft>, string][])('says what the script sends for %o', (over, line) => {
    render(<Harness initial={gatewayDraft(over)} />);
    expect(scriptLine()?.textContent).toBe(`Your script sends ${line}`);
  });

  it('announces the whole script line to a screen reader when it changes', async () => {
    const user = userEvent.setup();
    render(<Harness initial={gatewayDraft()} />);
    const line = scriptLine();
    expect(line).toHaveAttribute('aria-live', 'polite');
    expect(line).toHaveAttribute('aria-atomic', 'true');
    await user.selectOptions(list(), 'Custom');
    await user.type(screen.getByLabelText('Header name'), 'X-Abc-Auth');
    // A change is only heard inside a region that was already there, so the element must stay.
    expect(scriptLine()).toBe(line);
    expect(line?.textContent).toBe('Your script sends X-Abc-Auth: $NAME');
  });
});

describe('SecretModeFields sites', () => {
  const sites = () => screen.getByRole('textbox', { name: 'Sites that need it' });

  it('adds a typed host name as a chip on Enter', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ hosts: [] })} onDraft={(d) => (last = d)} />);
    await user.type(sites(), 'api.abc.com{Enter}');
    expect(last?.hosts).toEqual(['api.abc.com']);
    expect(screen.getByRole('button', { name: 'Remove label api.abc.com' })).toBeInTheDocument();
    expect(sites()).toHaveValue('');
  });

  it.each([
    ['https://api.abc.com/v1/items?x=1', 'api.abc.com'],
    ['https://api.abc.com:8443/v1', 'api.abc.com:8443'],
    ['https://api.abc.com:443/', 'api.abc.com:443'],
    ['  HTTP://api.abc.com#top  ', 'api.abc.com'],
    ['https://user:pass@api.abc.com/v1', 'api.abc.com'],
    ['https://*.abc.com/v1', '*.abc.com'],
    ['https://', 'https://'],
    ['api.abc.com/v1', 'api.abc.com/v1'],
  ])('adds the entry %s as %s', async (entered, chip) => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ hosts: [] })} onDraft={(d) => (last = d)} />);
    await user.click(sites());
    await user.paste(entered);
    await user.keyboard('{Enter}');
    expect(last?.hosts).toEqual([chip]);
  });

  it('leaves no chip behind when a repeated site is removed', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ hosts: [] })} onDraft={(d) => (last = d)} />);
    await user.type(sites(), 'api.abc.com{Enter}api.abc.com{Enter}b.abc.com{Enter}');
    expect(screen.getAllByRole('button', { name: 'Remove label api.abc.com' })).toHaveLength(2);
    await user.click(screen.getAllByRole('button', { name: 'Remove label api.abc.com' })[0]);
    // Only one copy goes, and no stale chip stays behind.
    expect(last?.hosts).toEqual(['api.abc.com', 'b.abc.com']);
    expect(screen.getAllByRole('button', { name: 'Remove label api.abc.com' })).toHaveLength(1);
  });

  it('adds a typed site when the box loses focus without Enter', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ hosts: ['api.abc.com'] })} onDraft={(d) => (last = d)} />);
    await user.type(sites(), 'https://b.abc.com/v1');
    await user.tab();
    expect(last?.hosts).toEqual(['api.abc.com', 'b.abc.com']);
    expect(sites()).toHaveValue('');
  });

  it('keeps a half-typed site in the box when only the window loses focus', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ hosts: [] })} onDraft={(d) => (last = d)} />);
    await user.type(sites(), 'api.ab');
    // Switching browser tabs blurs the input but leaves it the active element.
    fireEvent.blur(sites());
    expect(last?.hosts ?? []).toEqual([]);
    expect(sites()).toHaveValue('api.ab');
  });

  it('names the ticked methods in the closed section title', async () => {
    const user = userEvent.setup();
    render(<Harness initial={gatewayDraft()} />);
    const title = () => methodsSection()?.querySelector('summary');
    expect(title()).toHaveTextContent(/^Limit to some methods$/);
    await user.click(screen.getByText('Limit to some methods'));
    await user.click(screen.getByRole('checkbox', { name: 'POST' }));
    await user.click(screen.getByRole('checkbox', { name: 'GET' }));
    await user.click(screen.getByRole('radio', { name: 'Setup only' }));
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));
    expect(methodsSection()?.open).toBe(false);
    expect(title()).toHaveTextContent('Limit to some methods (GET, POST)');
  });

  it('says a URL can be pasted', () => {
    render(<Harness initial={gatewayDraft()} />);
    expect(sites()).toHaveAccessibleDescription('Paste a URL or type a host name, then press Enter. Up to 10.');
  });
});

describe('SecretModeFields validation', () => {
  it('reports no mode with the contract-free pick message', () => {
    expect(validateSecretMode(emptySecretModeDraft)).toEqual({ mode: 'Pick how runs get this secret.' });
  });

  it('reports a Gateway with no host', () => {
    expect(validateSecretMode(gatewayDraft({ hosts: [] }))).toEqual({ hosts: 'Add at least one host.' });
  });

  it('reports a Query Gateway with no parameter', () => {
    expect(validateSecretMode(gatewayDraft({ choice: 'query', param: ' ' }))).toEqual({
      param: 'Enter a parameter name.',
    });
  });

  it('reports a Custom Gateway with no header name', () => {
    expect(validateSecretMode(gatewayDraft({ choice: 'custom' }))).toEqual({ header: 'Enter a header name.' });
  });

  it('reports a host with a port out of range with the contract host message', () => {
    expect(validateSecretMode(gatewayDraft({ hosts: ['api.example.com:99999'] }))).toEqual({
      hosts: 'Enter a host name like api.example.com, with an optional :port.',
    });
  });

  it('accepts a Gateway with Basic and no user name', () => {
    expect(validateSecretMode(gatewayDraft({ choice: 'basic' }))).toBeNull();
  });

  it('reports a prefix and a Basic user name a run could not use', () => {
    expect(validateSecretMode(gatewayDraft({ choice: 'custom', header: 'X-Key', scheme: 'x'.repeat(32) }))).toEqual({
      scheme: 'Use 31 plain characters or fewer.',
    });
    expect(validateSecretMode(gatewayDraft({ choice: 'basic', username: 'a:b' }))).toEqual({
      username: 'Use 256 characters or fewer, without a colon.',
    });
  });

  it('shows the prefix and user name errors under their fields', () => {
    const { unmount } = render(
      <Harness initial={gatewayDraft({ choice: 'custom' })} errors={{ scheme: 'Bad prefix.' }} />,
    );
    expect(screen.getByLabelText('Prefix (optional)')).toHaveAccessibleDescription(/Bad prefix\./);
    unmount();
    render(<Harness initial={gatewayDraft({ choice: 'basic' })} errors={{ username: 'Bad user.' }} />);
    expect(screen.getByLabelText('User name (optional)')).toHaveAccessibleDescription(/Bad user\./);
  });

  it('says unticked methods add the value to every method, not that the others are blocked', () => {
    render(<Harness initial={gatewayDraft()} />);
    expect(screen.getByText('Leave all unticked to add the value for every method.')).toBeInTheDocument();
  });

  it('accepts Setup only and Exposed with no Gateway fields', () => {
    expect(validateSecretMode({ ...emptySecretModeDraft, mode: 'setup_only' })).toBeNull();
    expect(validateSecretMode({ ...emptySecretModeDraft, mode: 'exposed' })).toBeNull();
  });

  it('shows the Gateway errors under their fields', () => {
    render(
      <Harness
        initial={gatewayDraft({ hosts: [], choice: 'query' })}
        errors={{ hosts: 'Add at least one host.', param: 'Enter a parameter name.' }}
      />,
    );
    expect(screen.getByText('Add at least one host.')).toBeInTheDocument();
    expect(screen.getByText('Enter a parameter name.')).toBeInTheDocument();
  });
});

describe('SecretModeFields contract shape', () => {
  it('builds the Query attach with the contract name, not param', () => {
    expect(gatewayOf(gatewayDraft({ choice: 'query', param: 'access_token' })).attach).toEqual({
      kind: 'query',
      name: 'access_token',
    });
  });

  it('reads the contract Query name back into the drawn param field', () => {
    const d = draftOf('gateway', { hosts: ['a.example.com'], attach: { kind: 'query', name: 'access_token' } });
    expect(d.choice).toBe('query');
    expect(d.param).toBe('access_token');
  });

  it.each([
    ['bearer', { kind: 'header', name: 'Authorization', scheme: 'Bearer' }],
    ['apikey', { kind: 'header', name: 'X-API-Key' }],
    ['basic', { kind: 'basic' }],
    ['basic', { kind: 'basic', username: 'ci-bot' }],
    ['query', { kind: 'query', name: 'token' }],
    ['custom', { kind: 'header', name: 'authorization', scheme: 'Bearer' }],
    ['custom', { kind: 'header', name: 'Authorization', scheme: 'bearer' }],
    ['custom', { kind: 'header', name: 'Authorization' }],
    ['custom', { kind: 'header', name: 'X-Api-Key' }],
    ['custom', { kind: 'header', name: 'X-API-Key', scheme: 'Token' }],
  ] as const)('opens a saved attach on %s and saves it unchanged: %o', (choice, attach) => {
    const d = draftOf('gateway', { hosts: ['a.example.com'], attach });
    expect(d.choice).toBe(choice);
    expect(gatewayOf(d).attach).toEqual(attach);
  });

  it.each([
    [{ choice: 'bearer' }, { kind: 'header', name: 'Authorization', scheme: 'Bearer' }],
    [{ choice: 'apikey' }, { kind: 'header', name: 'X-API-Key' }],
    [{ choice: 'basic' }, { kind: 'basic' }],
    [
      { choice: 'basic', username: 'ci-bot' },
      { kind: 'basic', username: 'ci-bot' },
    ],
    [
      { choice: 'query', param: 'token' },
      { kind: 'query', name: 'token' },
    ],
    [
      { choice: 'custom', header: 'X-Abc-Auth' },
      { kind: 'header', name: 'X-Abc-Auth' },
    ],
    [
      { choice: 'custom', header: 'X-Abc-Auth', scheme: 'Token' },
      { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token' },
    ],
  ] satisfies [Partial<SecretModeDraft>, GatewaySpec['attach']][])(
    'takes %o to its attach and back to the same draft',
    (picked, attach) => {
      const draft = gatewayDraft({ ...picked, methods: ['GET'] });
      const saved = gatewayOf(draft);
      expect(saved.attach).toEqual(attach);
      expect(draftOf('gateway', saved)).toEqual(draft);
    },
  );

  it('uses the contract table for needing the value again', () => {
    const header = { kind: 'header', name: 'Authorization' } as const;
    const gw = { hosts: ['a.example.com'], attach: header };
    // Header names compare exactly in the contract.
    expect(
      secretChangeNeedsValue(
        { mode: 'gateway', gateway: gw },
        { mode: 'gateway', gateway: { ...gw, attach: { kind: 'header', name: 'authorization' } } },
      ),
    ).toBe(true);
    expect(secretChangeNeedsValue({ mode: 'exposed', gateway: null }, { mode: 'setup_only', gateway: null })).toBe(
      false,
    );
    expect(secretChangeNeedsValue({ mode: 'gateway', gateway: gw }, { mode: 'exposed', gateway: null })).toBe(true);
  });
});

describe('SecretModeFields Gateway with Basic and Query errors', () => {
  it('Gateway with Basic: typing a user name builds the Basic attach, and none is optional', async () => {
    const user = userEvent.setup();
    let last: SecretModeDraft | undefined;
    render(<Harness initial={gatewayDraft({ choice: 'basic' })} onDraft={(d) => (last = d)} />);
    expect(validateSecretMode(gatewayDraft({ choice: 'basic' }))).toBeNull();
    expect(gatewayOf(gatewayDraft({ choice: 'basic' })).attach).toEqual({ kind: 'basic' });
    await user.type(screen.getByLabelText('User name (optional)'), 'deploy');
    expect(last && gatewayOf(last).attach).toEqual({ kind: 'basic', username: 'deploy' });
  });

  it('Gateway error for a Query with no parameter shows under Parameter name', () => {
    render(<Harness initial={gatewayDraft({ choice: 'query' })} errors={{ param: 'Enter a parameter name.' }} />);
    expect(screen.getByLabelText('Parameter name')).toHaveAccessibleDescription(/Enter a parameter name\./);
  });
});

describe('SecretModeFields stories', () => {
  /** Renders every story and collects what `read` finds in each one. */
  function drawn<T>(read: () => T[]): Set<T> {
    return new Set(
      Object.values(composeStories(storyModule)).flatMap((Story) => {
        const { unmount } = render(<Story />);
        const found = read();
        unmount();
        return found;
      }),
    );
  }

  it('has a story for each way the site takes the value', () => {
    const choices = drawn(() => screen.queryAllByRole<HTMLSelectElement>('combobox').map((s) => s.value));
    expect(choices).toEqual(new Set(['bearer', 'apikey', 'basic', 'query', 'custom']));
  });

  it('has a story with Methods closed and one with it open', () => {
    const open = drawn(() => (screen.queryByText('Limit to some methods') ? [!!methodsSection()?.open] : []));
    expect(open).toEqual(new Set([false, true]));
  });

  it('has a story with an error on every field that can show one', () => {
    const invalid = drawn(() =>
      Array.from(document.querySelectorAll<HTMLInputElement>('[aria-invalid="true"]'), (el) =>
        String(el.labels?.[0]?.textContent),
      ),
    );
    expect(invalid).toEqual(
      new Set(['Sites that need it', 'Header name', 'Prefix (optional)', 'User name (optional)', 'Parameter name']),
    );
    expect(drawn(() => (screen.queryByText('Pick how runs get this secret.') ? [true] : []))).toEqual(new Set([true]));
  });
});
