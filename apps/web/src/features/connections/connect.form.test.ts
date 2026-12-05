import { ApiError } from '@agentdesk/contracts/client';
import { describe, expect, it } from 'vitest';
import { providerFixtures } from '@/mocks/dto/providers';
import { connectFieldErrors, connectFormSchema, fieldErrorsFromProblem } from './connect.form';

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
