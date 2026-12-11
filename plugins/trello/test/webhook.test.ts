import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { PluginDeps, WebhookPart } from '@agentdesk/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { trelloProvider } from '../src/index';

const API_SECRET = 'app-secret-for-tests';
const CALLBACK = 'https://desk.test/api/webhooks/trello/c1';
const rawBody = readFileSync(new URL('./fixtures/action.commentCard.json', import.meta.url), 'utf8');

function webhookOf(config: Record<string, unknown> = { TRELLO_API_SECRET: API_SECRET }): WebhookPart {
  const deps: PluginDeps = {
    config,
    fetch: () => Promise.reject(new Error('no network in tests')),
    now: () => new Date('2026-11-12T10:00:00Z'),
    publicOrigin: 'https://desk.test',
    log: { warn: () => undefined },
  };
  const part = trelloProvider.create(deps).webhook;
  if (!part) throw new Error('trello has no webhook part');
  return part;
}

const sign = (body: string, url: string, key = API_SECRET): string =>
  createHmac('sha1', key)
    .update(body + url)
    .digest('base64');

describe('verifyWebhook', () => {
  it('accepts the HMAC-SHA1 of body and callback URL', async () => {
    const headers = { 'X-Trello-Webhook': sign(rawBody, CALLBACK) };
    await expect(webhookOf().verifyWebhook({ headers, rawBody, secret: null, callbackUrl: CALLBACK })).resolves.toBe(
      'ok',
    );
  });

  it('a bad X-Trello-Webhook is refused', async () => {
    const headers = { 'x-trello-webhook': sign(rawBody, CALLBACK, 'other-secret') };
    await expect(webhookOf().verifyWebhook({ headers, rawBody, secret: null, callbackUrl: CALLBACK })).resolves.toBe(
      'bad_signature',
    );
  });

  it('refuses a body that changed after signing', async () => {
    const headers = { 'x-trello-webhook': sign(rawBody, CALLBACK) };
    await expect(
      webhookOf().verifyWebhook({ headers, rawBody: `${rawBody} `, secret: null, callbackUrl: CALLBACK }),
    ).resolves.toBe('bad_signature');
  });

  it('refuses a delivery signed for another callback URL', async () => {
    const headers = { 'x-trello-webhook': sign(rawBody, `${CALLBACK}x`) };
    await expect(webhookOf().verifyWebhook({ headers, rawBody, secret: null, callbackUrl: CALLBACK })).resolves.toBe(
      'bad_signature',
    );
  });

  it('refuses when the header, the callback URL or the app secret is missing', async () => {
    const headers = { 'x-trello-webhook': sign(rawBody, CALLBACK) };
    await expect(
      webhookOf().verifyWebhook({ headers: {}, rawBody, secret: null, callbackUrl: CALLBACK }),
    ).resolves.toBe('bad_signature');
    await expect(webhookOf().verifyWebhook({ headers, rawBody, secret: null })).resolves.toBe('bad_signature');
    await expect(webhookOf({}).verifyWebhook({ headers, rawBody, secret: null, callbackUrl: CALLBACK })).resolves.toBe(
      'bad_signature',
    );
  });
});

describe('deploymentReady', () => {
  it('is true only when the deployment has a Trello API secret', () => {
    expect(webhookOf().deploymentReady?.()).toBe(true);
    expect(webhookOf({}).deploymentReady?.()).toBe(false);
  });
});

describe('parseWebhook', () => {
  it('a commentCard action parses to side board with the card short id', async () => {
    const parsed = await webhookOf().parseWebhook({
      headers: {},
      rawBody,
      connection: { connectionId: 'c1', externalId: 'member-1' },
    });
    expect(parsed).toEqual({
      side: 'board',
      event: {
        deliveryId: '6021c0ffee0123456789abcd',
        commentId: '6021c0ffee0123456789abcd',
        externalId: 'member-1',
        path: '5f1a2b3c4d5e6f7a8b9c0d1e',
        ticketRef: '12',
        ticketKind: 'issue',
        body: '@agent-desk please look at this\n\n```\n$(rm -rf /)\n```',
        author: 'jdoe',
        authorId: '5e1a2b3c4d5e6f7a8b9c0001',
        authorTrusted: true,
        createdAt: '2026-11-12T09:30:00.000Z',
      },
    });
  });

  it('a comment by a member Trello no longer knows has no authorId', async () => {
    const body = JSON.parse(rawBody) as { action: { memberCreator?: unknown } };
    delete body.action.memberCreator;
    const parsed = await webhookOf().parseWebhook({ headers: {}, rawBody: JSON.stringify(body) });
    expect(parsed?.event.author).toBe('unknown');
    expect(parsed?.event).not.toHaveProperty('authorId');
  });

  it('falls back to the board id as external id when the route names no connection', async () => {
    const parsed = await webhookOf().parseWebhook({ headers: {}, rawBody });
    expect(parsed?.event.externalId).toBe('5f1a2b3c4d5e6f7a8b9c0d1e');
  });

  it('ignores actions that are not a new comment', async () => {
    const other = rawBody.replace('"commentCard"', '"updateCard"');
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: other })).resolves.toBeNull();
  });

  it('ignores a body that is not JSON or not an action', async () => {
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: 'nope' })).resolves.toBeNull();
    await expect(webhookOf().parseWebhook({ headers: {}, rawBody: '{"action":{}}' })).resolves.toBeNull();
  });
});
