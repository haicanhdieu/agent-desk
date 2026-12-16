import { describe, expect, it } from 'vitest';
import { FAKE_SIGNATURE_HEADER, createWebhookPart, fakeSignature } from '../src/webhook';

const now = () => new Date('2026-11-12T10:00:00Z');
const body = JSON.stringify({
  deliveryId: 'd1',
  commentId: 'c1',
  repoPath: 'dev/demo',
  ticketRef: '1',
  body: '/fix',
  author: 'me',
  authorId: 'me',
});
const part = createWebhookPart('dev', now);
const signed = (rawBody: string, secret = 'dev') => ({ [FAKE_SIGNATURE_HEADER]: fakeSignature(secret, rawBody) });

describe('fake webhook', () => {
  it('the signature header is x-fake-signature', () => {
    expect(FAKE_SIGNATURE_HEADER).toBe('x-fake-signature');
  });

  it('verify accepts a valid HMAC with the configured secret and with the connection secret', async () => {
    expect(await part.verifyWebhook({ headers: signed(body), rawBody: body, secret: null })).toBe('ok');
    expect(await part.verifyWebhook({ headers: signed(body, 'conn'), rawBody: body, secret: 'conn' })).toBe('ok');
  });

  it('webhook verify refuses a bad signature', async () => {
    const sig = fakeSignature('dev', body);
    for (const bad of ['', 'zz', 'zz'.repeat(32), sig.slice(0, 62), `${sig}00`]) {
      expect(await part.verifyWebhook({ headers: { [FAKE_SIGNATURE_HEADER]: bad }, rawBody: body, secret: null })).toBe(
        'bad_signature',
      );
    }
    expect(await part.verifyWebhook({ headers: {}, rawBody: body, secret: null })).toBe('bad_signature');
    expect(await part.verifyWebhook({ headers: signed(body, 'other'), rawBody: body, secret: null })).toBe(
      'bad_signature',
    );
    expect(await part.verifyWebhook({ headers: signed(body), rawBody: body, secret: 'conn' })).toBe('bad_signature');
  });

  it('the header name is matched in any case', async () => {
    const headers = { 'X-Fake-Signature': fakeSignature('dev', body) };
    expect(await part.verifyWebhook({ headers, rawBody: body, secret: null })).toBe('ok');
  });

  it('parses a delivery to a board event with the ref normalised and the author trusted by default', async () => {
    expect(await part.parseWebhook({ headers: {}, rawBody: body })).toEqual({
      side: 'board',
      event: {
        deliveryId: 'd1',
        commentId: 'c1',
        externalId: 'fake',
        path: 'dev/demo',
        ticketRef: '#1',
        body: '/fix',
        author: 'me',
        authorId: 'me',
        authorTrusted: true,
        createdAt: '2026-11-12T10:00:00.000Z',
      },
    });
  });

  it('carries the connection external id, kind, creation time and an untrusted author', async () => {
    const raw = JSON.stringify({
      ...JSON.parse(body),
      ticketKind: 'pr',
      authorTrusted: false,
      createdAt: '2026-01-01T00:00:00Z',
      externalId: 'fake-org-a',
    });
    expect(await part.parseWebhook({ headers: {}, rawBody: raw })).toMatchObject({
      side: 'code',
      event: { externalId: 'fake-org-a', ticketKind: 'pr', authorTrusted: false, createdAt: '2026-01-01T00:00:00Z' },
    });
  });

  it('carries authorIsDesk only when the delivery states it', async () => {
    const flagged = JSON.stringify({ ...JSON.parse(body), authorIsDesk: true });
    expect((await part.parseWebhook({ headers: {}, rawBody: flagged }))?.event.authorIsDesk).toBe(true);
    expect((await part.parseWebhook({ headers: {}, rawBody: body }))?.event).not.toHaveProperty('authorIsDesk');
  });

  it('an authentic delivery that is not an event parses to null', async () => {
    expect(await part.parseWebhook({ headers: {}, rawBody: 'not json' })).toBeNull();
    expect(await part.parseWebhook({ headers: {}, rawBody: '{"deliveryId":"x"}' })).toBeNull();
  });
});

describe('fake webhook optional connection inputs (ADR 0105)', () => {
  it('verify judges the signature only, whatever callback URL and credential come with it', async () => {
    const extra = { callbackUrl: 'https://desk.test/hooks/c1', credential: { token: 't' } };
    expect(await part.verifyWebhook({ headers: signed(body), rawBody: body, secret: null, ...extra })).toBe('ok');
    expect(await part.verifyWebhook({ headers: signed(body, 'other'), rawBody: body, secret: null, ...extra })).toBe(
      'bad_signature',
    );
  });

  it('parse gives the same event with or without a connection and credential', async () => {
    const plain = await part.parseWebhook({ headers: {}, rawBody: body });
    const withInputs = await part.parseWebhook({
      headers: {},
      rawBody: body,
      connection: { connectionId: 'c1', externalId: 'other' },
      credential: { token: 't' },
    });
    expect(withInputs).toEqual(plain);
  });
});
