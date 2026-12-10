import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { githubProvider } from '../src/index';

const SECRET = 'whsec-test';
const raw = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function webhookPart(config: Record<string, unknown> = {}): WebhookPart {
  const deps: PluginDeps = {
    config,
    fetch: () => Promise.reject(new Error('no network in webhook tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = githubProvider.create(deps).webhook;
  if (!part) throw new Error('github has no webhook part');
  return part;
}

const sign = (body: string, secret = SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function delivery(body: string, over: Record<string, string> = {}): Record<string, string> {
  return {
    'x-github-event': 'issue_comment',
    'x-github-delivery': 'delivery-1',
    'x-hub-signature-256': sign(body),
    ...over,
  };
}

function withAssociation(association: string): string {
  const json: { comment: { author_association: string } } = JSON.parse(raw('issue_comment.created.json'));
  json.comment.author_association = association;
  return JSON.stringify(json);
}

describe('verifyWebhook', () => {
  it('accepts the recorded delivery and refuses a tampered body in constant time', async () => {
    const body = raw('issue_comment.created.json');
    const part = webhookPart();
    await expect(part.verifyWebhook({ headers: delivery(body), rawBody: body, secret: SECRET })).resolves.toBe('ok');
    await expect(part.verifyWebhook({ headers: delivery(body), rawBody: `${body} `, secret: SECRET })).resolves.toBe(
      'bad_signature',
    );
  });

  it('refuses a signature of the wrong length or shape without comparing it', async () => {
    const part = webhookPart();
    for (const sig of ['sha256=abcd', 'sha256=zz', 'sha1=abcd', '']) {
      await expect(
        part.verifyWebhook({ headers: { 'x-hub-signature-256': sig }, rawBody: '{}', secret: SECRET }),
      ).resolves.toBe('bad_signature');
    }
    await expect(part.verifyWebhook({ headers: {}, rawBody: '{}', secret: SECRET })).resolves.toBe('bad_signature');
  });

  it('refuses a delivery signed with another secret', async () => {
    const body = '{}';
    const part = webhookPart();
    const headers = { 'x-hub-signature-256': sign(body, 'other') };
    await expect(part.verifyWebhook({ headers, rawBody: body, secret: SECRET })).resolves.toBe('bad_signature');
  });

  it('with no connection secret a delivery is bad_signature, whatever the deployment env holds', async () => {
    const body = '{}';
    const headers = { 'x-hub-signature-256': sign(body) };
    await expect(webhookPart().verifyWebhook({ headers, rawBody: body, secret: null })).resolves.toBe('bad_signature');
    await expect(
      webhookPart({ GITHUB_WEBHOOK_SECRET: SECRET }).verifyWebhook({ headers, rawBody: body, secret: null }),
    ).resolves.toBe('bad_signature');
  });

  it('is not deployment ready: there is no deployment-wide secret', () => {
    expect(webhookPart({ GITHUB_WEBHOOK_SECRET: SECRET }).deploymentReady?.()).toBe(false);
  });

  it('reads headers whatever their case', async () => {
    const body = '{}';
    await expect(
      webhookPart().verifyWebhook({ headers: { 'X-Hub-Signature-256': sign(body) }, rawBody: body, secret: SECRET }),
    ).resolves.toBe('ok');
  });
});

describe('parseWebhook', () => {
  it('maps issue_comment.created to side board with authorTrusted from author_association', async () => {
    const body = raw('issue_comment.created.json');
    const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
    expect(parsed).toEqual({
      side: 'board',
      event: {
        deliveryId: 'delivery-1',
        commentId: '1234567890',
        externalId: '4242',
        path: 'acme/widgets',
        ticketRef: '#7',
        ticketKind: 'pr',
        body: '/fix please look at the retry logic',
        author: 'octocat',
        authorId: '583231',
        authorTrusted: true,
        createdAt: '2026-11-12T10:15:00Z',
      },
    });
  });

  it.each([
    ['ghost user', { login: 'ghost', id: 10137, type: 'User' }, 'ghost'],
    ['deleted user', null, 'ghost'],
    ['bot', { login: 'dependabot[bot]', id: 49699333, type: 'Bot' }, 'dependabot[bot]'],
    ['app account', { login: 'my-app', id: 77, type: 'Organization' }, 'my-app'],
  ])('omits authorId for a %s', async (_name, user, author) => {
    const json: { comment: { user: unknown } } = JSON.parse(raw('issue_comment.created.json'));
    json.comment.user = user;
    const body = JSON.stringify(json);
    const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
    expect(parsed?.event.author).toBe(author);
    expect(parsed?.event).not.toHaveProperty('authorId');
  });

  it('keeps authorId for a human user', async () => {
    const json: { comment: { user: unknown } } = JSON.parse(raw('issue_comment.created.json'));
    json.comment.user = { login: 'octocat', id: 583231, type: 'User' };
    const body = JSON.stringify(json);
    const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
    expect(parsed?.event.authorId).toBe('583231');
  });

  it.each(['OWNER', 'MEMBER', 'COLLABORATOR'])('trusts a %s', async (association) => {
    const body = withAssociation(association);
    const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
    expect(parsed?.event.authorTrusted).toBe(true);
  });

  it.each(['NONE', 'CONTRIBUTOR', 'FIRST_TIMER', 'FIRST_TIME_CONTRIBUTOR', 'MANNEQUIN', ''])(
    'an outside contributor comment (%j) has authorTrusted false',
    async (association) => {
      const body = withAssociation(association);
      const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
      expect(parsed?.event.authorTrusted).toBe(false);
    },
  );

  it('ignores deliveries that are not a newly created comment on an installation', async () => {
    const part = webhookPart();
    const body = raw('issue_comment.created.json');
    const edited = body.replace('"action": "created"', '"action": "edited"');
    const noInstall: { installation?: unknown } = JSON.parse(body);
    delete noInstall.installation;
    const cases: [string, Record<string, string>, string][] = [
      ['another event', delivery(body, { 'x-github-event': 'push' }), body],
      ['no delivery id', delivery(body, { 'x-github-delivery': '' }), body],
      ['an edited comment', delivery(edited), edited],
      ['no installation', delivery(JSON.stringify(noInstall)), JSON.stringify(noInstall)],
      ['a body that is not JSON', delivery('nope'), 'nope'],
      ['a body of the wrong shape', delivery('{"action":"created"}'), '{"action":"created"}'],
    ];
    for (const [, headers, rawBody] of cases) {
      await expect(part.parseWebhook({ headers, rawBody })).resolves.toBeNull();
    }
  });

  it('a repo-level hook delivery (no installation) takes the route connection as its externalId', async () => {
    const json: { installation?: unknown } = JSON.parse(raw('issue_comment.created.json'));
    delete json.installation;
    const body = JSON.stringify(json);
    const part = webhookPart();
    const parsed = await part.parseWebhook({
      headers: delivery(body),
      rawBody: body,
      connection: { connectionId: 'c1', externalId: 'acme-token-conn' },
    });
    expect(parsed).toMatchObject({ side: 'board', event: { externalId: 'acme-token-conn', path: 'acme/widgets' } });
    await expect(part.parseWebhook({ headers: delivery(body), rawBody: body })).resolves.toBeNull();
  });

  it('marks an issue (not a pull request) comment as kind issue and a deleted user as ghost', async () => {
    const json: { issue: Record<string, unknown>; comment: Record<string, unknown> } = JSON.parse(
      raw('issue_comment.created.json'),
    );
    delete json.issue.pull_request;
    json.comment.user = null;
    const body = JSON.stringify(json);
    const parsed = await webhookPart().parseWebhook({ headers: delivery(body), rawBody: body });
    expect(parsed?.event).toMatchObject({ ticketKind: 'issue', author: 'ghost' });
    expect(parsed?.event).not.toHaveProperty('authorId');
  });
});

describe('optional connection inputs (ADR 0045 G1)', () => {
  const extra = { callbackUrl: 'https://desk.test/hooks/c1', credential: { token: 'ghs_x' } };
  const connection = { connectionId: 'c1', externalId: 'other-installation' };

  it('verify judges the signature only, whatever callback URL and credential come with it', async () => {
    const body = raw('issue_comment.created.json');
    const part = webhookPart();
    await expect(
      part.verifyWebhook({ headers: delivery(body), rawBody: body, secret: SECRET, ...extra }),
    ).resolves.toBe('ok');
    await expect(
      part.verifyWebhook({ headers: delivery(body), rawBody: `${body} `, secret: SECRET, ...extra }),
    ).resolves.toBe('bad_signature');
  });

  it('parse gives the same event with or without a connection and credential', async () => {
    const body = raw('issue_comment.created.json');
    const part = webhookPart();
    const plain = await part.parseWebhook({ headers: delivery(body), rawBody: body });
    const withInputs = await part.parseWebhook({
      headers: delivery(body),
      rawBody: body,
      connection,
      credential: extra.credential,
    });
    expect(withInputs).toEqual(plain);
  });
});
