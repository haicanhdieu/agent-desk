import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { managedProviderFixtures, providerFixtures } from '@/mocks/dto/providers';
import {
  connectFieldErrors,
  connectFailureOf,
  connectFormSchema,
  fieldErrorsFromProblem,
  fieldLink,
  registrationHref,
  requiredFieldErrors,
  setupFieldErrors,
} from './connect.form';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = provider('jira');
const trello = provider('trello');
const github = provider('github');
const good = { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev', apiToken: 'tok' };

describe('connect form', () => {
  it('url field error uses the example', () => {
    const errors = connectFieldErrors(jira, { method: 'api-token', fields: { ...good, site: 'your-team' } });
    expect(errors).toEqual({ site: 'Enter a full URL, like https://your-team.atlassian.net.' });
  });

  it('a url field without an example asks for a full URL only', () => {
    const bare = {
      ...jira,
      connect: [
        {
          kind: 'form' as const,
          id: 'm',
          label: 'M',
          description: 'D',
          actsAsPerson: false as const,
          fields: [{ key: 'host', label: 'Host', type: 'url' as const }],
        },
      ],
    };
    expect(connectFieldErrors(bare, { method: 'm', fields: { host: 'x' } })).toEqual({ host: 'Enter a full URL.' });
  });

  it('asks for an email address and for each empty field by its label', () => {
    expect(
      connectFieldErrors(jira, { method: 'api-token', fields: { site: good.site, email: 'kim', apiToken: '  ' } }),
    ).toEqual({ email: 'Enter an email address.', apiToken: 'Enter the API token.' });
    expect(connectFieldErrors(trello, { method: 'api-key', fields: { key: '', token: '' } })).toEqual({
      key: 'Enter the API key.',
      token: 'Enter the Token.',
    });
  });

  it('accepts a complete form and keeps the values as typed', () => {
    const parsed = connectFormSchema(jira).safeParse({ method: 'api-token', fields: good });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ method: 'api-token', fields: good });
    expect(connectFieldErrors(jira, { method: 'api-token', fields: good })).toEqual({});
  });

  it('refuses a method the provider does not declare as a form', () => {
    expect(connectFormSchema(jira).safeParse({ method: 'oauth', fields: {} }).success).toBe(false);
    expect(connectFormSchema(github).safeParse({ method: 'app', fields: {} }).success).toBe(false);
  });

  it('maps problem pointers to field keys and ignores the rest', () => {
    const error = new ApiError({
      status: 422,
      type: 'validation',
      title: 'Validation failed',
      errors: [
        { pointer: '/fields/site', detail: 'Enter a full URL.' },
        { pointer: '/fields/site', detail: 'second message is dropped' },
        { pointer: '/method', detail: 'not a field' },
      ],
    });
    expect(fieldErrorsFromProblem(error)).toEqual({ site: 'Enter a full URL.' });
    expect(fieldErrorsFromProblem(new Error('boom'))).toEqual({});
  });
});

describe('setup fields', () => {
  const appMethod = github.connect.find((m) => m.id === 'app');
  if (appMethod?.kind !== 'redirect') throw new Error('github fixture lost its App method');
  const pem = '-----BEGIN RSA PRIVATE KEY-----\r\nabc\r\n-----END RSA PRIVATE KEY-----\r\n';
  const goodValues = { appId: '123456', slug: 'harbor-desk' };
  const goodFiles = { privateKey: { size: pem.length, text: pem } };

  it('a complete setup has no errors', () => {
    expect(setupFieldErrors(appMethod, goodValues, goodFiles)).toEqual({});
  });

  it('names each missing required field with the message the plugin declared', () => {
    expect(setupFieldErrors(appMethod, {}, {})).toEqual({
      appId: 'Enter the numeric App ID.',
      slug: 'Enter the App slug.',
      privateKey: 'Choose the private key file (.pem) for this App.',
    });
  });

  it('a non-numeric App ID is invalid', () => {
    expect(setupFieldErrors(appMethod, { ...goodValues, appId: '12ab' }, goodFiles)).toEqual({
      appId: 'Enter the numeric App ID.',
    });
  });

  it('a file that is not a PEM private key is invalid', () => {
    expect(setupFieldErrors(appMethod, goodValues, { privateKey: { size: 5, text: 'hello' } })).toEqual({
      privateKey: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
    });
  });

  it('a file over the declared size is invalid', () => {
    expect(setupFieldErrors(appMethod, goodValues, { privateKey: { size: 16385, text: pem } })).toEqual({
      privateKey: 'This file is not a PEM private key. Choose the .pem file GitHub gave you.',
    });
  });

  it('accepts a plain PRIVATE KEY armor too', () => {
    const text = '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n';
    expect(setupFieldErrors(appMethod, goodValues, { privateKey: { size: text.length, text } })).toEqual({});
  });

  it('an optional field may stay empty', () => {
    expect(setupFieldErrors(appMethod, { ...goodValues, clientId: '' }, goodFiles)).toEqual({});
  });

  it('a method with no setup has no errors', () => {
    const fake = provider('fake').connect[0];
    if (!fake) throw new Error('no fake method');
    expect(setupFieldErrors(fake, {}, {})).toEqual({});
  });

  it('/setup/slug pointer maps to the slug field', () => {
    const error = new ApiError({
      status: 422,
      type: 'validation',
      title: 'Validation failed',
      errors: [
        { pointer: '/setup/slug', detail: 'This slug does not match the App ID.' },
        { pointer: '/fields/token', detail: 'Enter the token.' },
      ],
    });
    expect(fieldErrorsFromProblem(error)).toEqual({
      slug: 'This slug does not match the App ID.',
      token: 'Enter the token.',
    });
  });
});

describe('connect failure', () => {
  const problem = (status: number, type: string) => new ApiError({ status, type, title: 'Provider problem' });

  it('a provider outage is unavailable, a provider refusal is refused, anything else is other', () => {
    expect(connectFailureOf(problem(503, 'https://agentdesk.dev/problems/provider-unavailable'))).toBe('unavailable');
    expect(connectFailureOf(problem(429, 'provider-unavailable'))).toBe('unavailable');
    expect(connectFailureOf(problem(409, 'provider-reauthorization-required'))).toBe('refused');
    expect(connectFailureOf(problem(500, 'about:blank'))).toBe('other');
    expect(connectFailureOf(new Error('network'))).toBe('other');
  });
});

const managed = (id: string) => {
  const found = managedProviderFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const trelloMethod = managed('trello-managed').connect[0]!;
const trelloFields = trelloMethod.kind === 'form' ? trelloMethod.fields : [];
const keyField = trelloFields.find((f) => f.key === 'key')!;
const tokenField = trelloFields.find((f) => f.key === 'token')!;

describe('field links', () => {
  it('a static link is always its href', () => {
    expect(fieldLink(keyField, trelloFields, {})).toEqual({
      kind: 'link',
      label: "Open Trello's app page",
      href: 'https://trello.com/apps/admin',
    });
  });

  it('a link built from a text field is a hint until that field is typed, spaces included', () => {
    const hint = { kind: 'hint', text: 'Enter the API key to get the link.' };
    expect(fieldLink(tokenField, trelloFields, {})).toEqual(hint);
    expect(fieldLink(tokenField, trelloFields, { key: '   ' })).toEqual(hint);
  });

  it('encodes the typed value and never carries a secret', () => {
    const link = fieldLink(tokenField, trelloFields, { key: ' a&b c ', secret: 'S3CRET', token: 'T0KEN' });
    expect(link).toMatchObject({ kind: 'link', label: 'Create token on Trello' });
    const href = link?.kind === 'link' ? link.href : '';
    expect(href).toContain('key=a%26b%20c&name=');
    expect(href).not.toContain('S3CRET');
    expect(href).not.toContain('T0KEN');
  });

  it('a link built from a secret field, or an unknown field, is dropped', () => {
    const viaSecret = { ...tokenField, link: { label: 'L', url: 'https://x.test/?s={secret}' } };
    const viaUnknown = { ...tokenField, link: { label: 'L', url: 'https://x.test/?s={nope}' } };
    expect(fieldLink(viaSecret, trelloFields, { secret: 'S3CRET' })).toBeUndefined();
    expect(fieldLink(viaUnknown, trelloFields, {})).toBeUndefined();
  });

  it('a link that is not https is dropped', () => {
    const plain = { ...keyField, link: { label: 'L', url: 'http://x.test/' } };
    expect(fieldLink(plain, trelloFields, {})).toBeUndefined();
  });

  it('a field with no link has none', () => {
    expect(fieldLink({ key: 'a', label: 'A', type: 'text' }, [], {})).toBeUndefined();
  });
});

describe('required form fields', () => {
  it('empty and spaces-only required fields get the manifest message or the default', () => {
    const method = {
      ...trelloMethod,
      fields: [
        { key: 'a', label: 'API key', type: 'text' as const, messages: { required: 'Type the key.' } },
        { key: 'b', label: 'API token', type: 'secret' as const },
        { key: 'c', label: 'Nickname', type: 'text' as const, optional: true },
      ],
    };
    expect(requiredFieldErrors(method, { a: '  ', b: '' })).toEqual({
      a: 'Type the key.',
      b: 'Enter the API token.',
    });
    expect(requiredFieldErrors(method, { a: 'x', b: 'y' })).toEqual({});
  });
});

describe('registrationHref', () => {
  const link = (url: string) => ({ label: 'L', help: 'H', url });
  const registration = {
    create: link('https://example.test/apps/new?back=b'),
    returnAddress: { label: 'Setup URL', value: 'b', help: 'H' },
  };
  const owner = link('https://example.test/orgs/{owner}/apps/new?back=b');

  it('goes to the form of the organization typed, encoded, else to the own account', () => {
    expect(registrationHref({ ...registration, owner }, '  ')).toBe(registration.create.url);
    expect(registrationHref({ ...registration, owner }, ' harbor/labs? ')).toBe(
      'https://example.test/orgs/harbor%2Flabs%3F/apps/new?back=b',
    );
    expect(registrationHref(registration, 'harbor')).toBe(registration.create.url);
  });
});
