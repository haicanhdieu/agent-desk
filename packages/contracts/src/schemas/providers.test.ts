import { describe, expect, it } from 'vitest';
import { ConnectionHealth, Provider, TicketSide } from '../enums';
import { ProviderDto, SECRET_FILE_MAX_BYTES } from './providers';

const base = {
  displayName: 'Provider',
  logo: null,
  changeRequestLabel: 'pull request',
  capabilities: { code: true, board: true, directory: true },
  connect: [],
  intake: ['webhook', 'polling'],
  webhookTip: null,
  webhookSetup: null,
  docsUrl: null,
};

describe('ProviderDto', () => {
  it('parses the six providers', () => {
    const six = [
      {
        ...base,
        id: 'github',
        connect: [
          {
            id: 'app',
            kind: 'redirect',
            label: 'GitHub App',
            description: 'd',
            actsAsPerson: true,
          },
        ],
      },
      { ...base, id: 'gitlab', changeRequestLabel: 'merge request' },
      { ...base, id: 'fake', logo: { viewBox: '0 0 24 24', paths: ['M0 0h24v24H0z'] } },
      {
        ...base,
        id: 'fake-board',
        capabilities: { code: false, board: true, directory: false },
        connect: [
          {
            id: 'token',
            kind: 'form',
            label: 'Token',
            description: 'd',
            actsAsPerson: false,
            fields: [
              { key: 'url', label: 'URL', type: 'url', example: 'https://x.test' },
              { key: 't', label: 'T', type: 'secret' },
            ],
          },
        ],
      },
      { ...base, id: 'fake-code', capabilities: { code: true, board: false, directory: false } },
      { ...base, id: 'fake-directory', capabilities: { code: false, board: false, directory: true } },
    ];
    for (const p of six) expect(ProviderDto.safeParse(p).success, p.id).toBe(true);
  });

  it('a redirect method with a secret-file setup field parses', () => {
    const provider = {
      ...base,
      id: 'github',
      connect: [
        {
          id: 'app',
          kind: 'redirect',
          label: 'App',
          description: 'd',
          actsAsPerson: false,
          setup: [
            {
              key: 'appId',
              label: 'App ID',
              type: 'text',
              pattern: '^[0-9]+$',
              messages: { invalid: 'Enter the ID.' },
            },
            { key: 'privateKey', label: 'Key', type: 'secret-file', accept: '.pem', maxBytes: SECRET_FILE_MAX_BYTES },
            { key: 'clientSecret', label: 'Secret', type: 'secret', optional: true },
          ],
        },
      ],
    };
    expect(ProviderDto.safeParse(provider).success).toBe(true);
    expect(SECRET_FILE_MAX_BYTES).toBe(16384);
    const badSetup: unknown = {
      ...provider,
      connect: [{ ...provider.connect[0], setup: [{ key: 'k', label: 'K', type: 'number' }] }],
    };
    expect(ProviderDto.safeParse(badSetup).success).toBe(false);
  });

  it("keeps a connect method's person-credential flag", () => {
    const method = {
      id: 'pat',
      kind: 'redirect',
      label: 'T',
      description: 'd',
      actsAsPerson: false,
      personCredential: true,
    };
    expect(ProviderDto.parse({ ...base, id: 'github', connect: [method] }).connect[0]?.personCredential).toBe(true);
  });

  it('rejects an unknown field type, a missing capabilities block and a bad id', () => {
    const badField = {
      ...base,
      id: 'x1',
      connect: [
        {
          id: 'f',
          kind: 'form',
          label: 'F',
          description: 'd',
          actsAsPerson: false,
          fields: [{ key: 'k', label: 'K', type: 'number' }],
        },
      ],
    };
    expect(ProviderDto.safeParse(badField).success).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'x1', capabilities: undefined }).success).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'GitHub' }).success).toBe(false);
  });
});

describe('ProviderDto connect methods', () => {
  const redirect = { id: 'app', kind: 'redirect', label: 'App', description: 'd', actsAsPerson: false };
  const form = {
    id: 'tok',
    kind: 'form',
    label: 'Token',
    description: 'd',
    actsAsPerson: false,
    fields: [{ key: 't', label: 'T', type: 'secret' }],
  };
  const parse = (m: object) => ProviderDto.safeParse({ ...base, id: 'github', connect: [m] }).success;

  it('parses both method kinds with no runs-refused flag', () => {
    expect(parse(redirect)).toBe(true);
    expect(parse(form)).toBe(true);
  });
});

describe('ProviderDto webhook tip and docs link', () => {
  it('webhookTip non-empty when present, at most 200 chars, no markup', () => {
    const ok = (webhookTip: string | null) => ProviderDto.safeParse({ ...base, id: 'x1', webhookTip }).success;
    expect(ok(null)).toBe(true);
    expect(ok('Needs the deployment secret.')).toBe(true);
    expect(ok('')).toBe(false);
    expect(ok('x'.repeat(200))).toBe(true);
    expect(ok('x'.repeat(201))).toBe(false);
    expect(ok('<b>bold</b>')).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'x1', webhookTip: undefined }).success).toBe(false);
  });

  it('docsUrl refuses http and relative', () => {
    const ok = (docsUrl: string | null) => ProviderDto.safeParse({ ...base, id: 'x1', docsUrl }).success;
    expect(ok(null)).toBe(true);
    expect(ok('https://docs.example.com/connect-trello.md')).toBe(true);
    expect(ok('http://docs.example.com/x')).toBe(false);
    expect(ok('/docs/x')).toBe(false);
  });
});

describe('ProviderDto webhookSetup', () => {
  const ok = (webhookSetup: unknown) => ProviderDto.safeParse({ ...base, id: 'x1', webhookSetup }).success;

  it('is null or a setup with values, steps and usesSecret', () => {
    expect(ok(null)).toBe(true);
    expect(
      ok({ values: [{ label: 'Content type', value: 'application/json' }], steps: ['Add it.'], usesSecret: true }),
    ).toBe(true);
    expect(ok({ values: [], steps: [], usesSecret: false })).toBe(true);
  });

  it('is required, and each part is required', () => {
    const { webhookSetup: _w, ...rest } = base;
    expect(ProviderDto.safeParse({ ...rest, id: 'x1' }).success).toBe(false);
    expect(ok({ values: [], steps: [] })).toBe(false);
    expect(ok({ values: [{ label: 'x' }], steps: [], usesSecret: true })).toBe(false);
  });
});

describe('ProviderDto connect help and managed webhook', () => {
  const formMethod = (extra: Record<string, unknown>, field: Record<string, unknown> = {}) => ({
    ...base,
    id: 'x1',
    connect: [
      {
        id: 'form',
        kind: 'form',
        label: 'Form',
        description: 'd',
        actsAsPerson: false,
        fields: [{ key: 'apiKey', label: 'API key', type: 'text', ...field }],
        ...extra,
      },
    ],
  });
  const ok = (v: unknown) => ProviderDto.safeParse(v).success;

  it('parses a field with help and an https link that holds a field placeholder', () => {
    const field = { help: 'Find it here.', link: { label: 'Open', url: 'https://x.test/k?key={apiKey}' } };
    expect(ok(formMethod({}, field))).toBe(true);
  });

  it('parses more links and a method note, and refuses an http more link', () => {
    expect(
      ok(formMethod({ note: 'Install it first.' }, { moreLinks: [{ label: 'Docs', url: 'https://x.test/d' }] })),
    ).toBe(true);
    expect(ok(formMethod({}, { moreLinks: [{ label: 'Docs', url: 'http://x.test/d' }] }))).toBe(false);
    expect(ok(formMethod({ note: '' }))).toBe(false);
  });

  it('refuses an http link and an empty help', () => {
    expect(ok(formMethod({}, { link: { label: 'Open', url: 'http://x.test' } }))).toBe(false);
    expect(ok(formMethod({}, { help: '' }))).toBe(false);
  });

  it('parses a form method origin and a refused message', () => {
    expect(ok(formMethod({ origin: { label: 'Origin', value: 'https://desk.test', help: 'Allow it.' } }))).toBe(true);
    expect(ok(formMethod({ origin: { label: 'Origin', help: 'Allow it.' } }))).toBe(true);
    expect(ok(formMethod({ origin: { label: 'Origin' } }))).toBe(false);
    expect(ok(formMethod({ messages: { refused: { title: 'No', body: 'Because.' } } }))).toBe(true);
    expect(ok(formMethod({ messages: { refused: { title: 'No' } } }))).toBe(false);
  });

  it('parses webhookSetup.managed with optional per-reason messages', () => {
    const p = (managed: unknown) => ({
      ...base,
      id: 'x1',
      webhookSetup: { values: [], steps: [], usesSecret: false, managed },
    });
    expect(ok(p({ listensFor: 'Card changes' }))).toBe(true);
    expect(ok(p({ listensFor: 'Card changes', messages: { webhook_unreachable: 'Cannot reach.' } }))).toBe(true);
    expect(ok(p({ listensFor: 'Card changes', messages: { nope: 'x' } }))).toBe(false);
    expect(ok(p({}))).toBe(false);
    expect(ok({ ...base, id: 'x1', webhookSetup: { values: [], steps: [], usesSecret: false } })).toBe(true);
  });
});

describe('Provider', () => {
  it('accepts "fake-board" and rejects "GitHub"', () => {
    expect(Provider.safeParse('fake-board').success).toBe(true);
    expect(Provider.safeParse('GitHub').success).toBe(false);
    expect(Provider.safeParse('a').success).toBe(false);
  });
});

describe('ConnectionHealth and TicketSide', () => {
  it('carry the closed value sets', () => {
    expect(ConnectionHealth.options).toEqual(['working', 'needs_reconnect', 'unavailable']);
    expect(TicketSide.options).toEqual(['board', 'code']);
  });
});

describe('ProviderDto guide and callback', () => {
  const method = { id: 'app', label: 'App', description: 'd', kind: 'redirect', actsAsPerson: false };
  const parse = (connect: unknown) => ProviderDto.parse({ ...base, id: 'alpha', connect: [connect] }).connect[0];

  it('keeps a method guide on both kinds, with no length cap', () => {
    const guide = 'x'.repeat(40_001);
    expect(parse({ ...method, guide })?.guide).toBe(guide);
    const form = { ...method, kind: 'form', fields: [{ key: 't', label: 'T', type: 'secret' }], guide };
    expect(parse(form)?.guide).toBe(guide);
  });

  it('keeps the callback of a redirect method', () => {
    const callback = { label: 'Callback URL', value: 'https://desk.test/cb', help: 'Paste it.' };
    const out = parse({ ...method, callback });
    expect(out?.kind === 'redirect' ? out.callback : undefined).toEqual(callback);
  });

  it('refuses a callback without a value and an empty guide', () => {
    const callback = { label: 'Callback URL', help: 'Paste it.' };
    expect(ProviderDto.safeParse({ ...base, id: 'alpha', connect: [{ ...method, callback }] }).success).toBe(false);
    expect(ProviderDto.safeParse({ ...base, id: 'alpha', connect: [{ ...method, guide: '' }] }).success).toBe(false);
  });
});
