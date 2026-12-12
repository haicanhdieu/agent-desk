import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { jiraProvider } from '../src/index';

const SECRET = 'hook-secret-1';
const rawBody = readFileSync(new URL('./fixtures/comment_created.json', import.meta.url), 'utf8');
const sign = (body: string, secret = SECRET): string =>
  `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

function webhook(): WebhookPart {
  const deps: PluginDeps = {
    config: {},
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = jiraProvider.create(deps).webhook;
  if (!part) throw new Error('jira has no webhook part');
  return part;
}

describe('verifyWebhook', () => {
  it('accepts a body signed with the connection secret', async () => {
    await expect(
      webhook().verifyWebhook({ headers: { 'X-Hub-Signature': sign(rawBody) }, rawBody, secret: SECRET }),
    ).resolves.toBe('ok');
  });

  it('a bad signature is refused', async () => {
    const w = webhook();
    const bad = sign(rawBody, 'other-secret');
    await expect(w.verifyWebhook({ headers: { 'x-hub-signature': bad }, rawBody, secret: SECRET })).resolves.toBe(
      'bad_signature',
    );
    await expect(
      w.verifyWebhook({ headers: { 'x-hub-signature': sign(rawBody) }, rawBody: `${rawBody} `, secret: SECRET }),
    ).resolves.toBe('bad_signature');
  });

  it('refuses a missing header, a missing secret and a malformed signature', async () => {
    const w = webhook();
    await expect(w.verifyWebhook({ headers: {}, rawBody, secret: SECRET })).resolves.toBe('bad_signature');
    await expect(
      w.verifyWebhook({ headers: { 'x-hub-signature': sign(rawBody) }, rawBody, secret: null }),
    ).resolves.toBe('bad_signature');
    await expect(
      w.verifyWebhook({ headers: { 'x-hub-signature': 'sha256=zz' }, rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
    await expect(
      w.verifyWebhook({ headers: { 'x-hub-signature': 'sha1=abcd' }, rawBody, secret: SECRET }),
    ).resolves.toBe('bad_signature');
  });
});

describe('parseWebhook', () => {
  it('a comment_created webhook parses to side board with ref ABC-12 and authorTrusted true', async () => {
    const parsed = await webhook().parseWebhook({
      headers: { 'x-atlassian-webhook-identifier': 'wh-1' },
      rawBody,
      connection: { connectionId: 'c1', externalId: '5b10a2844c20165700ede21g' },
    });
    expect(parsed).toEqual({
      side: 'board',
      event: {
        deliveryId: 'wh-1',
        commentId: '10100',
        externalId: '5b10a2844c20165700ede21g',
        path: 'ABC',
        ticketRef: 'ABC-12',
        ticketKind: 'issue',
        body: '@agent-desk please look at this',
        author: 'Mia Krystof',
        authorId: '5b10a2844c20165700ede21g',
        authorIsDesk: true,
        authorTrusted: true,
        createdAt: '2026-11-12T09:00:00.000Z',
      },
    });
  });

  it('gives an app, customer, untyped or missing author no authorId', async () => {
    for (const author of [
      { accountId: 'app-1', displayName: 'Slack for Jira', accountType: 'app' },
      { accountId: 'cust-1', displayName: 'Help Seeker', accountType: 'customer' },
      { accountId: 'untyped-1', displayName: 'No Type' },
      { displayName: 'Anonymous' },
      null,
    ]) {
      const payload = JSON.parse(rawBody) as { comment: { author: unknown } };
      payload.comment.author = author;
      const parsed = await webhook().parseWebhook({ headers: {}, rawBody: JSON.stringify(payload) });
      expect(parsed?.event).toBeDefined();
      expect(parsed?.event).not.toHaveProperty('authorId');
    }
  });

  describe('who is the desk', () => {
    const BOT_ACCOUNT = 'bot-account-1';
    const parseAs = async (author: unknown, externalId?: string) => {
      const payload = JSON.parse(rawBody) as { comment: { author: unknown } };
      payload.comment.author = author;
      return webhook().parseWebhook({
        headers: {},
        rawBody: JSON.stringify(payload),
        ...(externalId === undefined ? {} : { connection: { connectionId: 'c1', externalId } }),
      });
    };

    it('a commenter whose display name is the bot name but whose account id differs is not the desk', async () => {
      const parsed = await parseAs(
        { accountId: 'someone-else', displayName: 'agentdesk[bot]', accountType: 'atlassian' },
        `acme.atlassian.net:${BOT_ACCOUNT}`,
      );
      expect(parsed?.event.authorIsDesk).toBe(false);
    });

    it('the connection account (by account id, whatever its account type) is the desk', async () => {
      for (const accountType of ['atlassian', 'app']) {
        const parsed = await parseAs(
          { accountId: BOT_ACCOUNT, displayName: 'Whatever', accountType },
          `acme.atlassian.net:${BOT_ACCOUNT}`,
        );
        expect(parsed?.event.authorIsDesk).toBe(true);
      }
    });

    it('an unknown connection account means nobody is the desk', async () => {
      const parsed = await parseAs({ accountId: BOT_ACCOUNT, displayName: 'agentdesk[bot]', accountType: 'atlassian' });
      expect(parsed?.event.authorIsDesk).toBe(false);
    });
  });

  it('keeps the authorId of an Atlassian account', async () => {
    const payload = JSON.parse(rawBody) as { comment: { author: unknown } };
    payload.comment.author = { accountId: 'a1', displayName: 'Mia', accountType: 'atlassian' };
    const parsed = await webhook().parseWebhook({ headers: {}, rawBody: JSON.stringify(payload) });
    expect(parsed?.event.authorId).toBe('a1');
  });

  it('turns an ADF comment body into plain text and falls back to a comment-based delivery id', async () => {
    const payload = JSON.parse(rawBody) as { comment: { body: unknown } };
    payload.comment.body = {
      type: 'doc',
      version: 1,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'from adf' }] }],
    };
    const parsed = await webhook().parseWebhook({ headers: {}, rawBody: JSON.stringify(payload) });
    expect(parsed?.event.body).toBe('from adf');
    expect(parsed?.event.deliveryId).toBe('comment-10100');
    expect(parsed?.event.externalId).toBe('10001');
  });

  it('ignores other events, malformed bodies and an issue key that is not a key', async () => {
    const w = webhook();
    const other = JSON.stringify({ ...(JSON.parse(rawBody) as object), webhookEvent: 'comment_updated' });
    await expect(w.parseWebhook({ headers: {}, rawBody: other })).resolves.toBeNull();
    await expect(w.parseWebhook({ headers: {}, rawBody: 'not json' })).resolves.toBeNull();
    await expect(w.parseWebhook({ headers: {}, rawBody: '{}' })).resolves.toBeNull();
    const odd = JSON.parse(rawBody) as { issue: { key: string } };
    odd.issue.key = 'abc/../12';
    await expect(w.parseWebhook({ headers: {}, rawBody: JSON.stringify(odd) })).resolves.toBeNull();
  });
});
