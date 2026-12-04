import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { gitlabProvider } from '../src/index';

const SECRET = 'hook-secret-1';
const raw = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function webhookPart(): WebhookPart {
  const deps: PluginDeps = {
    config: {},
    fetch: () => Promise.reject(new Error('no network in webhook tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = gitlabProvider.create(deps).webhook;
  if (!part) throw new Error('gitlab has no webhook part');
  return part;
}

const headers = (over: Record<string, string> = {}): Record<string, string> => ({
  'x-gitlab-token': SECRET,
  'x-gitlab-event': 'Note Hook',
  'x-gitlab-event-uuid': 'uuid-1',
  ...over,
});

describe('verifyWebhook', () => {
  it('refuses a wrong token and a missing header', async () => {
    const part = webhookPart();
    const rawBody = raw('note.issue.json');
    await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: SECRET })).resolves.toBe('ok');
    await expect(
      part.verifyWebhook({ headers: headers({ 'x-gitlab-token': 'nope' }), rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
    await expect(
      part.verifyWebhook({ headers: headers({ 'x-gitlab-token': `${SECRET}x` }), rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
    await expect(part.verifyWebhook({ headers: {}, rawBody, secret: SECRET })).resolves.toBe('bad_signature');
  });

  it('refuses when the connection has no secret, and reads the header whatever its case', async () => {
    const part = webhookPart();
    const rawBody = '{}';
    await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: null })).resolves.toBe('bad_signature');
    await expect(part.verifyWebhook({ headers: { 'X-Gitlab-Token': SECRET }, rawBody, secret: SECRET })).resolves.toBe(
      'ok',
    );
  });

  it('refuses a body that is not a JSON object, since the token alone does not cover the body', async () => {
    const part = webhookPart();
    for (const rawBody of ['', 'nope', '[]', `${raw('note.issue.json')}x`]) {
      await expect(part.verifyWebhook({ headers: headers(), rawBody, secret: SECRET })).resolves.toBe('bad_signature');
    }
  });
});

describe('parseWebhook', () => {
  it('an issue note parses to side board with ref #N', async () => {
    const rawBody = raw('note.issue.json');
    await expect(webhookPart().parseWebhook({ headers: headers(), rawBody })).resolves.toEqual({
      side: 'board',
      event: {
        deliveryId: 'uuid-1',
        commentId: '1241',
        externalId: '5',
        path: 'acme/widgets',
        ticketRef: '#17',
        ticketKind: 'issue',
        body: '/agent run please fix the retry logic',
        author: 'john_smith',
        authorId: '1',
        authorTrusted: false,
        createdAt: '2026-11-12T09:00:00.000Z',
      },
    });
  });

  it('a merge request note parses to side code with ref !N', async () => {
    const rawBody = raw('note.merge_request.json');
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody });
    expect(parsed?.side).toBe('code');
    expect(parsed?.event).toMatchObject({
      commentId: '1244',
      path: 'acme/widgets',
      ticketRef: '!3',
      ticketKind: 'pr',
      createdAt: '2026-11-12T09:05:00.000Z',
    });
  });

  it('a non-member author has authorTrusted false: a delivery carries no access level, so none is trusted', async () => {
    const json: { user: { id: number } } = JSON.parse(raw('note.issue.json'));
    json.user.id = 99;
    const rawBody = JSON.stringify(json);
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody });
    expect(parsed?.event.authorTrusted).toBe(false);
  });

  it('falls back to the note id for the delivery id when GitLab sends none', async () => {
    const parsed = await webhookPart().parseWebhook({
      headers: headers({ 'x-gitlab-event-uuid': '' }),
      rawBody: raw('note.issue.json'),
    });
    expect(parsed?.event.deliveryId).toBe('note-1241');
  });

  it('ignores other events, system notes, edits, other noteables and bodies that are not notes', async () => {
    const part = webhookPart();
    const base = raw('note.issue.json');
    const change = (edit: (j: { object_attributes: Record<string, unknown> }) => void): string => {
      const j: { object_attributes: Record<string, unknown> } = JSON.parse(base);
      edit(j);
      return JSON.stringify(j);
    };
    const cases: [Record<string, string>, string][] = [
      [headers({ 'x-gitlab-event': 'Push Hook' }), base],
      [headers(), change((j) => (j.object_attributes.system = true))],
      [headers(), change((j) => (j.object_attributes.action = 'update'))],
      [headers(), change((j) => (j.object_attributes.noteable_type = 'Commit'))],
      [headers(), 'nope'],
      [headers(), '{"object_kind":"note"}'],
    ];
    for (const [h, rawBody] of cases) {
      await expect(part.parseWebhook({ headers: h, rawBody })).resolves.toBeNull();
    }
  });

  it('keeps a note whose time has no zone as the time it names, in UTC', async () => {
    const j: { object_attributes: Record<string, unknown> } = JSON.parse(raw('note.issue.json'));
    j.object_attributes.created_at = '2026-11-12 09:00:00';
    const parsed = await webhookPart().parseWebhook({ headers: headers(), rawBody: JSON.stringify(j) });
    expect(parsed?.event.createdAt).toBe('2026-11-12T09:00:00.000Z');
  });
});
