import { useState } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import {
  draftOf,
  emptySecretModeDraft,
  gatewayOf,
  secretChangeNeedsValue,
  SecretModeFields,
  validateSecretMode,
  type SecretModeDraft,
  type SecretModeFieldsProps,
} from './SecretModeFields';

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
    expect(screen.queryByText('Hosts')).toBeNull();
  });

  it('starts a new secret Gateway on Header Authorization with the Bearer prefix and six methods', async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));
    expect(screen.getByLabelText('Header name')).toHaveValue('Authorization');
    expect(screen.getByLabelText('Prefix (optional)')).toHaveValue('Bearer');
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
    render(<Harness initial={gatewayDraft({ header: 'X-Api-Key' })} />);
    await user.click(screen.getByRole('radio', { name: 'Setup only' }));
    expect(screen.queryByLabelText('Header name')).toBeNull();
    await user.click(screen.getByRole('radio', { name: 'Gateway' }));
    expect(screen.getByLabelText('Header name')).toHaveValue('X-Api-Key');
    expect(screen.getByRole('button', { name: 'Remove label registry.npmjs.org' })).toBeInTheDocument();
  });

  it('shows the Basic and Query fields for their attach shape', async () => {
    const user = userEvent.setup();
    render(<Harness initial={gatewayDraft()} />);
    await user.click(screen.getByRole('radio', { name: 'Basic' }));
    expect(screen.getByLabelText('User name (optional)')).toBeInTheDocument();
    await user.click(screen.getByRole('radio', { name: 'Query' }));
    expect(screen.getByLabelText('Parameter name')).toBeInTheDocument();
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
    expect(validateSecretMode(gatewayDraft({ attachKind: 'query', param: ' ' }))).toEqual({
      param: 'Enter a parameter name.',
    });
  });

  it('reports a Header Gateway with no header name', () => {
    expect(validateSecretMode(gatewayDraft({ header: '' }))).toEqual({ header: 'Enter a header name.' });
  });

  it('reports a host with a port out of range with the contract host message', () => {
    expect(validateSecretMode(gatewayDraft({ hosts: ['api.example.com:99999'] }))).toEqual({
      hosts: 'Enter a host name like api.example.com, with an optional :port.',
    });
  });

  it('accepts a Gateway with Basic and no user name', () => {
    expect(validateSecretMode(gatewayDraft({ attachKind: 'basic' }))).toBeNull();
  });

  it('reports a prefix and a Basic user name a run could not use', () => {
    expect(validateSecretMode(gatewayDraft({ scheme: 'x'.repeat(32) }))).toEqual({
      scheme: 'Use 31 plain characters or fewer.',
    });
    expect(validateSecretMode(gatewayDraft({ attachKind: 'basic', username: 'a:b' }))).toEqual({
      username: 'Use 256 characters or fewer, without a colon.',
    });
  });

  it('shows the prefix and user name errors under their fields', () => {
    const { unmount } = render(<Harness initial={gatewayDraft()} errors={{ scheme: 'Bad prefix.' }} />);
    expect(screen.getByLabelText('Prefix (optional)')).toHaveAccessibleDescription(/Bad prefix\./);
    unmount();
    render(<Harness initial={gatewayDraft({ attachKind: 'basic' })} errors={{ username: 'Bad user.' }} />);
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
        initial={gatewayDraft({ hosts: [], attachKind: 'query' })}
        errors={{ hosts: 'Add at least one host.', param: 'Enter a parameter name.' }}
      />,
    );
    expect(screen.getByText('Add at least one host.')).toBeInTheDocument();
    expect(screen.getByText('Enter a parameter name.')).toBeInTheDocument();
  });
});

describe('SecretModeFields contract shape', () => {
  it('builds the Query attach with the contract name, not param', () => {
    expect(gatewayOf(gatewayDraft({ attachKind: 'query', param: 'access_token' })).attach).toEqual({
      kind: 'query',
      name: 'access_token',
    });
  });

  it('reads the contract Query name back into the drawn param field', () => {
    const d = draftOf('gateway', { hosts: ['a.example.com'], attach: { kind: 'query', name: 'access_token' } });
    expect(d.attachKind).toBe('query');
    expect(d.param).toBe('access_token');
  });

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
    render(<Harness initial={gatewayDraft({ attachKind: 'basic' })} onDraft={(d) => (last = d)} />);
    expect(validateSecretMode(gatewayDraft({ attachKind: 'basic' }))).toBeNull();
    expect(gatewayOf(gatewayDraft({ attachKind: 'basic' })).attach).toEqual({ kind: 'basic' });
    await user.type(screen.getByLabelText('User name (optional)'), 'deploy');
    expect(last && gatewayOf(last).attach).toEqual({ kind: 'basic', username: 'deploy' });
  });

  it('Gateway error for a Query with no parameter shows under Parameter name', () => {
    render(<Harness initial={gatewayDraft({ attachKind: 'query' })} errors={{ param: 'Enter a parameter name.' }} />);
    expect(screen.getByLabelText('Parameter name')).toHaveAccessibleDescription(/Enter a parameter name\./);
  });
});
