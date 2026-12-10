import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { connectFieldErrors, connectFormSchema, fieldErrorsFromProblem, setupFieldErrors } from './connect.form';

const provider = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const jira = provider('jira');
const trello = provider('trello');
const github = provider('github');
const good = { siteUrl: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev', token: 'tok' };

describe('connect form', () => {
  it('url field error uses the example', () => {
    const errors = connectFieldErrors(jira, { method: 'api-token', fields: { ...good, siteUrl: 'your-team' } });
    expect(errors).toEqual({ siteUrl: 'Enter a full URL, like https://your-team.atlassian.net.' });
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
      connectFieldErrors(jira, { method: 'api-token', fields: { siteUrl: good.siteUrl, email: 'kim', token: '  ' } }),
    ).toEqual({ email: 'Enter an email address.', token: 'Enter the API token.' });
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
        { pointer: '/fields/siteUrl', detail: 'Enter a full URL.' },
        { pointer: '/fields/siteUrl', detail: 'second message is dropped' },
        { pointer: '/method', detail: 'not a field' },
      ],
    });
    expect(fieldErrorsFromProblem(error)).toEqual({ siteUrl: 'Enter a full URL.' });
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
