import { describe, expect, it } from 'vitest';
import {
  CONTRACT_VERSION,
  CommentIdShape,
  ChangeRequestCommands,
  CommentCommands,
  CommentIdShapes,
  CompletedConnectionSchema,
  POD_ACCESS_ATTACH_KINDS,
  PodAccessAttachSchema,
  PodAccessPathTemplateSchema,
  PodAccessSchema,
  POD_ACCESS_TEMPLATE_MAX,
  isAnswerRoute,
  isTemplateEnv,
  podAccessTemplateIds,
  ConnectMethodSchema,
  ProviderIdSchema,
  ProviderManifestSchema,
  ProviderUserSchema,
  TicketEventSchema,
  WebhookTargetResultSchema,
  capabilityPluginIds,
  notImplementedPackage,
  type ProviderManifest,
} from '../src/index';

const githubManifest: ProviderManifest = {
  id: 'github',
  contractVersion: '2.0.0',
  displayName: 'GitHub',
  logo: { viewBox: '0 0 16 16', paths: ['M8 0C3.58 0 0 3.58 0 8z'] },
  changeRequestLabel: 'Pull request',
  connect: [
    {
      id: 'app',
      label: 'Install the GitHub App',
      description: 'Agent Desk acts as an app on the repositories you choose.',
      kind: 'redirect',
      actsAsPerson: false,
    },
    {
      id: 'token',
      label: 'Use a personal access token',
      description: 'Agent Desk acts as you.',
      kind: 'form',
      fields: [{ key: 'token', label: 'Token', type: 'secret' }],
      actsAsPerson: false,
    },
  ],
  intake: ['webhook', 'polling'],
  offers: { code: true, board: true },
  secretShapes: ['ghp_[A-Za-z0-9]{36}'],
};

describe('ProviderManifestSchema', () => {
  it('accepts the GitHub manifest and rejects an empty intake list', () => {
    expect(ProviderManifestSchema.safeParse(githubManifest).success).toBe(true);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, intake: [] }).success).toBe(false);
  });

  it('logo paths reject strings containing "<"', () => {
    const bad = { ...githubManifest, logo: { viewBox: '0 0 16 16', paths: ['M0 0<script>'] } };
    expect(ProviderManifestSchema.safeParse(bad).success).toBe(false);
  });

  it('rejects a secret shape that is not a valid regular expression', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, secretShapes: ['('] }).success).toBe(false);
  });

  it('accepts offers.directory and keeps it optional', () => {
    const offers = { ...githubManifest.offers, directory: true };
    const parsed = ProviderManifestSchema.safeParse({ ...githubManifest, offers });
    expect(parsed.success && parsed.data.offers.directory).toBe(true);
    expect(ProviderManifestSchema.safeParse(githubManifest).success).toBe(true);
  });

  it('rejects a manifest that offers identity', () => {
    const offers = { ...githubManifest.offers, identity: true };
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, offers }).success).toBe(false);
  });

  it('a 2.0.0 manifest still parses', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, contractVersion: '2.0.0' }).success).toBe(true);
  });
});

describe('ConnectMethodSchema setup fields', () => {
  const form = {
    id: 'keys',
    label: 'Keys',
    description: 'Paste your keys.',
    kind: 'form',
    actsAsPerson: false,
    fields: [{ key: 'token', label: 'Token', type: 'secret' }],
  };
  const redirect = {
    id: 'app',
    label: 'Install the App',
    description: 'Agent Desk acts as an app.',
    kind: 'redirect',
    actsAsPerson: false,
  };

  it('both method kinds accept personCredential and keep it', () => {
    const f = ConnectMethodSchema.safeParse({ ...form, personCredential: true });
    const r = ConnectMethodSchema.safeParse({ ...redirect, personCredential: true });
    expect(f.success && f.data.personCredential).toBe(true);
    expect(r.success && r.data.personCredential).toBe(true);
    const none = ConnectMethodSchema.safeParse(form);
    expect(none.success && none.data.personCredential).toBeUndefined();
  });

  it('a redirect method with setup fields parses', () => {
    const setup = [
      { key: 'appId', label: 'App ID', type: 'text', pattern: '^[0-9]+$', messages: { invalid: 'Digits only' } },
    ];
    const parsed = ConnectMethodSchema.safeParse({ ...redirect, setup });
    expect(parsed.success && parsed.data.kind === 'redirect' && parsed.data.setup?.[0]?.key).toBe('appId');
  });

  it('secret-file with accept ".pem" and maxBytes 16384 parses', () => {
    const setup = [{ key: 'pem', label: 'Private key', type: 'secret-file', accept: '.pem', maxBytes: 16384 }];
    expect(ConnectMethodSchema.safeParse({ ...redirect, setup }).success).toBe(true);
  });

  it('accept on a text field is refused', () => {
    const setup = [{ key: 'name', label: 'Name', type: 'text', accept: '.pem' }];
    expect(ConnectMethodSchema.safeParse({ ...redirect, setup }).success).toBe(false);
  });

  it('pattern "[" is refused', () => {
    const setup = [{ key: 'name', label: 'Name', type: 'text', pattern: '[' }];
    expect(ConnectMethodSchema.safeParse({ ...redirect, setup }).success).toBe(false);
  });

  it('a field with help and an https link parses and keeps both', () => {
    const fields = [
      {
        key: 'token',
        label: 'Token',
        type: 'secret',
        help: 'Created on the provider',
        link: { label: 'Create a token', url: 'https://example.com/authorize?key={apiKey}' },
      },
    ];
    const parsed = ConnectMethodSchema.safeParse({ ...form, fields });
    const field = parsed.success && parsed.data.kind === 'form' ? parsed.data.fields[0] : undefined;
    expect(field?.help).toBe('Created on the provider');
    expect(field?.link?.url).toBe('https://example.com/authorize?key={apiKey}');
  });

  it('a field link over http is refused', () => {
    const fields = [{ key: 't', label: 'T', type: 'text', link: { label: 'Go', url: 'http://example.com/x' } }];
    expect(ConnectMethodSchema.safeParse({ ...form, fields }).success).toBe(false);
  });

  it('a form method with origin and messages.refused parses and keeps both', () => {
    const parsed = ConnectMethodSchema.safeParse({
      ...form,
      origin: { label: 'Allowed origin', help: 'Add this to the provider key' },
      messages: { refused: { title: 'Refused', body: 'The provider refused a value' } },
    });
    expect(parsed.success && parsed.data.kind === 'form' && parsed.data.origin?.label).toBe('Allowed origin');
    expect(parsed.success && parsed.data.kind === 'form' && parsed.data.messages?.refused?.title).toBe('Refused');
  });

  it('an origin with no help is refused', () => {
    expect(ConnectMethodSchema.safeParse({ ...form, origin: { label: 'Allowed origin' } }).success).toBe(false);
  });
});

describe('CompletedConnectionSchema', () => {
  const completed = {
    externalId: 'acct',
    accountName: 'Acct',
    capabilities: { code: true, board: true },
    config: {},
    credential: { token: 'tok_0123456789abcdef' },
    actingAs: null,
    manageUrl: null,
  };

  it('CompletedConnection with webhookSecret and displayValues parses', () => {
    const parsed = CompletedConnectionSchema.safeParse({
      ...completed,
      webhookSecret: 'a'.repeat(32),
      displayValues: [{ label: 'App ID', value: '123' }],
    });
    expect(parsed.success && parsed.data.displayValues?.[0]?.label).toBe('App ID');
    expect(CompletedConnectionSchema.safeParse(completed).success).toBe(true);
  });

  it('a one-character webhookSecret parses and an empty one is refused', () => {
    expect(CompletedConnectionSchema.safeParse({ ...completed, webhookSecret: 'a' }).success).toBe(true);
    expect(CompletedConnectionSchema.safeParse({ ...completed, webhookSecret: '' }).success).toBe(false);
  });

  it('displayValues label over 40 chars is refused', () => {
    const displayValues = [{ label: 'x'.repeat(41), value: '1' }];
    expect(CompletedConnectionSchema.safeParse({ ...completed, displayValues }).success).toBe(false);
  });
});

describe('ProviderUserSchema', () => {
  const user = { providerUserId: '42', login: 'octo', displayName: 'Octo Cat' };

  it('accepts a provider user', () => {
    expect(ProviderUserSchema.safeParse(user).success).toBe(true);
  });

  it('rejects an empty providerUserId', () => {
    expect(ProviderUserSchema.safeParse({ ...user, providerUserId: '' }).success).toBe(false);
  });
});

describe('WebhookTargetResultSchema', () => {
  it.each([
    { status: 'registered', scope: 'target' },
    { status: 'registered', scope: 'account' },
    { status: 'skipped', reason: 'no_permission', scope: 'target' },
    { status: 'skipped', reason: 'secret_missing', scope: 'connection' },
  ])('WebhookTargetResult parses %j', (v) => {
    expect(WebhookTargetResultSchema.safeParse(v).success).toBe(true);
  });

  it('refuses skipped without reason and an unknown scope', () => {
    expect(WebhookTargetResultSchema.safeParse({ status: 'skipped', scope: 'target' }).success).toBe(false);
    expect(WebhookTargetResultSchema.safeParse({ status: 'registered', scope: 'org' }).success).toBe(false);
    expect(WebhookTargetResultSchema.safeParse({ status: 'ok' }).success).toBe(false);
  });
});

describe('ProviderManifestSchema tips', () => {
  it('refuses a webhookTip over 200 chars, an empty tip and one with "<b>"', () => {
    for (const webhookTip of ['x'.repeat(201), '', 'use <b>this</b>']) {
      expect(ProviderManifestSchema.safeParse({ ...githubManifest, webhookTip }).success).toBe(false);
    }
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, webhookTip: 'Needs admin rights' }).success).toBe(
      true,
    );
  });

  it('refuses docsUrl "http://x" and "/docs/x"; accepts "https://example.com/docs"', () => {
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: 'http://x' }).success).toBe(false);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: '/docs/x' }).success).toBe(false);
    expect(ProviderManifestSchema.safeParse({ ...githubManifest, docsUrl: 'https://example.com/docs' }).success).toBe(
      true,
    );
  });
});

describe('CONTRACT_VERSION', () => {
  it('CONTRACT_VERSION is 2.23.0', () => {
    expect(CONTRACT_VERSION).toBe('2.23.0');
  });
});

describe('ProviderManifestSchema webhookSetup.issuedSecret', () => {
  const withSetup = (issuedSecret: unknown) => ({
    ...githubManifest,
    webhookSetup: { values: [], usesSecret: true, issuedSecret },
  });

  it('webhookSetup.issuedSecret takes label and help, with optional pattern and invalid', () => {
    expect(ProviderManifestSchema.safeParse(withSetup({ label: 'Signing token', help: 'Copy it.' })).success).toBe(
      true,
    );
    expect(
      ProviderManifestSchema.safeParse(
        withSetup({ label: 'Signing token', help: 'Copy it.', pattern: '^whsec_', invalid: 'Starts with whsec_.' }),
      ).success,
    ).toBe(true);
  });

  it('webhookSetup.issuedSecret refuses an unknown key and a pattern that does not compile', () => {
    expect(ProviderManifestSchema.safeParse(withSetup({ label: 'L', help: 'H', extra: 1 })).success).toBe(false);
    expect(ProviderManifestSchema.safeParse(withSetup({ label: 'L', help: 'H', pattern: '(' })).success).toBe(false);
    expect(ProviderManifestSchema.safeParse(withSetup({ label: '', help: 'H' })).success).toBe(false);
  });
});

describe('ProviderIdSchema', () => {
  it('rejects uppercase, dots and slashes', () => {
    for (const id of ['GitHub', 'git.hub', 'git/hub', 'a', '1git', '']) {
      expect(ProviderIdSchema.safeParse(id).success, id).toBe(false);
    }
    expect(ProviderIdSchema.safeParse('fake-board').success).toBe(true);
  });
});

describe('ConnectMethodSchema', () => {
  it('rejects a form method with no fields', () => {
    const form = { id: 'f', label: 'F', description: 'd', kind: 'form', fields: [], actsAsPerson: false };
    expect(ConnectMethodSchema.safeParse(form).success).toBe(false);
  });
});

describe('TicketEventSchema', () => {
  it('requires authorTrusted', () => {
    const event = {
      deliveryId: 'd1',
      commentId: 'c1',
      externalId: 'e1',
      path: 'o/r',
      ticketRef: '#1',
      body: 'hi',
      author: 'a',
      createdAt: '2026-12-04T00:00:00Z',
    };
    expect(TicketEventSchema.safeParse(event).success).toBe(false);
    expect(TicketEventSchema.safeParse({ ...event, authorTrusted: true }).success).toBe(true);
  });
});

describe('capabilityPluginIds', () => {
  it('returns fake-code,fake-board for fake and fake-board-board for fake-board', () => {
    const fake = { ...githubManifest, id: 'fake', offers: { code: true, board: true } };
    const fakeBoard = { ...githubManifest, id: 'fake-board', offers: { code: false, board: true } };
    expect(capabilityPluginIds(fake)).toEqual(['fake-code', 'fake-board']);
    expect(capabilityPluginIds(fakeBoard)).toEqual(['fake-board-board']);
  });
});

describe('notImplementedPackage', () => {
  it('create() throws naming the replacing task', () => {
    const pkg = notImplementedPackage(githubManifest, 'Task 6');
    expect(pkg.manifest).toBe(githubManifest);
    expect(() =>
      pkg.create({
        config: {},
        fetch,
        now: () => new Date(0),
        publicOrigin: 'https://x.test',
        log: { warn: () => undefined },
      }),
    ).toThrow('not implemented: replaced by Task 6');
  });
});

describe('PodAccessSchema', () => {
  const route = (over: Record<string, unknown> = {}) => ({
    credentialId: 'tok',
    hosts: ['api.example.com'],
    methods: [],
    paths: ['/repos/{repoPath}/**'],
    attach: { kind: 'header', name: 'Authorization', prefix: 'Bearer ' },
    ...over,
  });
  const access = (over: Record<string, unknown> = {}) => ({
    credentials: [{ id: 'tok', value: 'secret-value' }],
    routes: [route()],
    env: [],
    ...over,
  });
  const ok = (v: unknown) => PodAccessSchema.safeParse(v).success;

  it('takes plain variables and help text within their limits, and none of them is required', () => {
    const vars = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `TOOL_VAR_${i}`, value: 'x' }));
    expect(ok(access())).toBe(true);
    expect(ok(access({ vars: vars(8), help: 'h'.repeat(800) }))).toBe(true);
    expect(ok(access({ vars: vars(9) }))).toBe(false);
    expect(ok(access({ vars: [{ name: 'lower', value: 'x' }] }))).toBe(false);
    expect(ok(access({ vars: [{ name: 'TOOL', value: 'v'.repeat(513) }] }))).toBe(false);
    expect(ok(access({ vars: [{ name: 'TOOL', value: 'two\nlines' }] }))).toBe(false);
    expect(ok(access({ help: 'h'.repeat(801) }))).toBe(false);
  });

  it('rejects two credentials with the same id', () => {
    const two = [
      { id: 'tok', value: 'one-value' },
      { id: 'tok', value: 'two-value' },
    ];
    expect(ok(access({ credentials: two }))).toBe(false);
  });

  it('parses each attach kind', () => {
    expect(ok(access())).toBe(true);
    expect(ok(access({ routes: [route({ attach: { kind: 'basic', username: 'x-access-token' } })] }))).toBe(true);
    expect(ok(access({ routes: [route({ attach: { kind: 'basic' } })] }))).toBe(true);
    expect(ok(access({ routes: [route({ attach: { kind: 'query', name: 'private_token' } })] }))).toBe(true);
    expect(PodAccessAttachSchema.options.map((o) => o.shape.kind.value)).toEqual([...POD_ACCESS_ATTACH_KINDS]);
  });

  it('rejects an unknown attach kind', () => {
    expect(ok(access({ routes: [route({ attach: { kind: 'cookie', name: 'a' } })] }))).toBe(false);
  });

  it.each([
    ['a scheme', 'https://api.example.com'],
    ['a path', 'api.example.com/v1'],
    ['a wildcard', '*.example.com'],
    ['userinfo', 'user@api.example.com'],
    ['upper case', 'API.example.com'],
  ])('rejects a host with %s', (_n, host) => {
    expect(ok(access({ routes: [route({ hosts: [host] })] }))).toBe(false);
  });

  it('accepts a host with a port and rejects 11 hosts', () => {
    expect(ok(access({ routes: [route({ hosts: ['git.example.com:8443'] })] }))).toBe(true);
    const hosts = Array.from({ length: 11 }, (_, i) => `h${i}.example.com`);
    expect(ok(access({ routes: [route({ hosts })] }))).toBe(false);
  });

  it.each([
    ['an unknown placeholder', '/x/{other}'],
    ['dot dot', '/x/../y'],
    ['an encoded slash', '/x%2fy'],
    ['a query', '/x?y=1'],
    ['a backslash', '/x\\y'],
    ['no leading slash', 'x/y'],
  ])('rejects a path template with %s', (_n, p) => {
    expect(ok(access({ routes: [route({ paths: [p] })] }))).toBe(false);
  });

  it('parses templates with each placeholder and a trailing /**', () => {
    expect(PodAccessPathTemplateSchema.safeParse('/a/{repoPath}/{ticketRef}/{boardPath}').success).toBe(true);
    expect(PodAccessPathTemplateSchema.safeParse('/api/v4/projects/{repoPathEncoded}/merge_requests/**').success).toBe(
      true,
    );
    expect(PodAccessPathTemplateSchema.safeParse('/api/**').success).toBe(true);
    // The whole host: an agent's API route.
    expect(PodAccessPathTemplateSchema.safeParse('/**').success).toBe(true);
  });

  it('takes /* as the last segment, and a star nowhere else', () => {
    const parses = (p: string) => PodAccessPathTemplateSchema.safeParse(p).success;
    expect(parses('/agents/tasks/*')).toBe(true);
    expect(parses('/r/{repoPath}/*')).toBe(true);
    for (const p of ['/a/*/b', '/a/*/*', '/a/*/**', '/a/**/*', '/a*', '/a/x*', '/a/***', '*', '']) {
      expect(parses(p), p).toBe(false);
    }
  });

  it('rejects a route naming an undeclared credential', () => {
    expect(ok(access({ routes: [route({ credentialId: 'nope' })] }))).toBe(false);
    expect(ok(access({ env: [{ name: 'GH_TOKEN', credentialId: 'nope' }] }))).toBe(false);
    expect(ok(access({ env: [{ name: 'GH_TOKEN', credentialId: 'tok', placeholderPrefix: 'ghp_' }] }))).toBe(true);
  });

  it('rejects a header prefix with CR or LF', () => {
    const attach = (prefix: string) => ({ kind: 'header', name: 'Authorization', prefix });
    expect(ok(access({ routes: [route({ attach: attach('Bearer\r\nX: y') })] }))).toBe(false);
    expect(ok(access({ routes: [route({ attach: attach('a\nb') })] }))).toBe(false);
  });
});

describe('CommentCommands', () => {
  it('comment commands: takes the words of a command and the words that stop it posting', () => {
    const commands = [{ words: ['hosty', 'pr', 'comment'], notWith: ['--web'] }, { words: ['hosty', 'note'] }];
    expect(CommentCommands.parse(commands)).toEqual(commands);
  });

  it.each([
    ['no words', [{ words: [] }]],
    ['an empty word', [{ words: ['hosty', ''] }]],
    ['an empty flag', [{ words: ['hosty'], notWith: [''] }]],
    ['another key', [{ words: ['hosty'], run: 'x' }]],
    ['17 commands', Array.from({ length: 17 }, () => ({ words: ['hosty'] }))],
  ])('comment commands: refuses %s', (_name, commands) => {
    expect(CommentCommands.safeParse(commands).success).toBe(false);
  });
});

describe('ChangeRequestCommands', () => {
  const rule = { words: ['hosty', 'pr', 'edit'], link: 'https://hosty\\.test/pull/\\d+' };

  it('change request commands: takes the words, the link and ref patterns and the flags', () => {
    const commands = [{ ...rule, notWith: ['--web'], ref: '#?\\d+', otherRepo: ['--repo'] }, rule];
    expect(ChangeRequestCommands.parse(commands)).toEqual(commands);
  });

  it.each([
    ['no words', [{ ...rule, words: [] }]],
    ['no link', [{ words: ['hosty'] }]],
    ['a link that is not a pattern', [{ ...rule, link: '(' }]],
    ['a ref that is not a pattern', [{ ...rule, ref: '(' }]],
    ['an empty flag', [{ ...rule, otherRepo: [''] }]],
    ['another key', [{ ...rule, run: 'x' }]],
    ['17 commands', Array.from({ length: 17 }, () => rule)],
  ])('change request commands: refuses %s', (_name, commands) => {
    expect(ChangeRequestCommands.safeParse(commands).success).toBe(false);
  });
});

describe('CommentIdShapes', () => {
  it('a link shape with one capture group and a json shape parse', () => {
    const shapes = [
      { kind: 'link', pattern: '#issuecomment-(\\d+)' },
      { kind: 'json', field: 'id', whenKey: 'issue_url' },
    ];
    expect(CommentIdShapes.parse(shapes)).toEqual(shapes);
  });

  it('rejects zero or two capture groups, an invalid regex, an empty field or whenKey, an unknown kind and an extra key', () => {
    const bad: unknown[] = [
      { kind: 'link', pattern: '#note_\\d+' },
      { kind: 'link', pattern: '#(a)-(b)' },
      { kind: 'link', pattern: '#note_(' },
      { kind: 'json', field: '', whenKey: 'issue_url' },
      { kind: 'json', field: 'id', whenKey: '' },
      { kind: 'regex', pattern: '(a)' },
      { kind: 'link', pattern: '#n(\\d+)', extra: 1 },
    ];
    for (const shape of bad) expect(CommentIdShape.safeParse(shape).success).toBe(false);
    expect(CommentIdShapes.safeParse(Array.from({ length: 9 }, () => ({ kind: 'link', pattern: '(a)' }))).success).toBe(
      false,
    );
  });
});

describe('PodAccessSchema templates and answer routes', () => {
  const credentials = [{ id: 'tok', value: 'secret-value' }];
  const swap = {
    credentialId: 'tok',
    hosts: ['api.example.com'],
    methods: ['POST'],
    paths: ['/v1/**'],
    attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
  };
  const answer = (over: Record<string, unknown> = {}) => ({
    hosts: ['auth.example.com'],
    methods: ['POST'],
    paths: ['/oauth/token'],
    answer: { status: 200, contentType: 'application/json', body: '{"access_token":"{{placeholder:tok}}"}' },
    ...over,
  });
  const file = { name: 'SIGN_IN', template: '{"key":"{{placeholder:tok}}","x":"{{ placeholder:no }}"}' };
  const access = (over: Record<string, unknown> = {}) => ({ credentials, routes: [swap], env: [file], ...over });
  const ok = (v: unknown) => PodAccessSchema.safeParse(v).success;

  it('parses a template env entry and an answer route', () => {
    expect(ok(access({ routes: [swap, answer()] }))).toBe(true);
  });

  it('refuses a template over 16 KiB and a token naming an undeclared credential', () => {
    expect(ok(access({ env: [{ name: 'A', template: 'x'.repeat(POD_ACCESS_TEMPLATE_MAX + 1) }] }))).toBe(false);
    expect(ok(access({ env: [{ name: 'A', template: '{{placeholder:other}}' }] }))).toBe(false);
    const body = { status: 200, contentType: 'application/json', body: '{{placeholder:other}}' };
    expect(ok(access({ routes: [answer({ answer: body })] }))).toBe(false);
  });

  it('keeps text that is not an exact token, and names only the exact ones', () => {
    expect(podAccessTemplateIds(file.template)).toEqual(['tok']);
    expect(PodAccessSchema.parse(access()).env[0]).toEqual(file);
  });

  it('refuses an answer route with a bad status, content type, method list or wildcard path', () => {
    const base = answer().answer;
    expect(ok(access({ routes: [answer({ answer: { ...base, status: 302 } })] }))).toBe(false);
    expect(ok(access({ routes: [answer({ answer: { ...base, contentType: 'text/html' } })] }))).toBe(false);
    expect(ok(access({ routes: [answer({ methods: [] })] }))).toBe(false);
    expect(ok(access({ routes: [answer({ paths: ['/oauth/**'] })] }))).toBe(false);
  });

  it('refuses an answer route that overlaps a swap route', () => {
    const inside = answer({ hosts: ['api.example.com'], paths: ['/v1/token'] });
    expect(ok(access({ routes: [swap, inside] }))).toBe(false);
    expect(ok(access({ routes: [swap, { ...inside, methods: ['GET'] }] }))).toBe(true);
    expect(ok(access({ routes: [{ ...swap, methods: [] }, inside] }))).toBe(false);
    expect(ok(access({ routes: [swap, { ...inside, paths: ['/v2/token'] }] }))).toBe(true);
  });

  it('reads a /* swap path as one more segment when it looks for an overlap', () => {
    const one = { ...swap, paths: ['/v1/*'] };
    const at = (path: string) => answer({ hosts: ['api.example.com'], paths: [path] });
    expect(ok(access({ routes: [one, at('/v1/token')] }))).toBe(false);
    expect(ok(access({ routes: [one, at('/v1/oauth/token')] }))).toBe(true);
    expect(ok(access({ routes: [one, at('/v1')] }))).toBe(true);
  });

  it('refuses an answer route that ends in /*', () => {
    expect(PodAccessPathTemplateSchema.safeParse('/oauth/*').success).toBe(true);
    expect(ok(access({ routes: [answer({ paths: ['/oauth/*'] })] }))).toBe(false);
  });

  it('tells the two forms apart', () => {
    const a = PodAccessSchema.parse(access({ routes: [swap, answer()] }));
    expect(a.routes.map(isAnswerRoute)).toEqual([false, true]);
    expect(a.env.map(isTemplateEnv)).toEqual([true]);
  });
});

describe('PodAccessSchema comment reply rule', () => {
  const rule = (over: Record<string, unknown> = {}) => ({
    host: 'api.example.com',
    path: '/repos/{repoPath}/issues/*/comments',
    at: ['data', 0, 'id'],
    id: '^(\\d+)$',
    ...over,
  });
  const ok = (commentReplies: unknown) =>
    PodAccessSchema.safeParse({ credentials: [], routes: [], env: [], commentReplies }).success;

  it('comment reply rule: keeps a declared rule, and none is required', () => {
    const access = { credentials: [], routes: [], env: [] };
    expect(PodAccessSchema.parse({ ...access, commentReplies: [rule()] }).commentReplies).toEqual([rule()]);
    expect(PodAccessSchema.parse(access).commentReplies).toBeUndefined();
    expect(ok([rule({ host: 'git.example.com:8443', path: '/scm/{repoPath}/comments' })])).toBe(true);
    expect(ok(Array.from({ length: 8 }, () => rule()))).toBe(true);
  });

  it.each([
    ['no capture group', { id: '^\\d+$' }],
    ['two capture groups', { id: '^(a)-(b)$' }],
    ['an invalid pattern', { id: '(' }],
    ['** at the end of the path', { path: '/repos/**' }],
    ['** inside the path', { path: '/repos/**/comments' }],
    ['* that is only part of a segment', { path: '/repos/a*/comments' }],
    ['an unknown placeholder', { path: '/repos/{other}' }],
    ['a query in the path', { path: '/repos?x=1' }],
    ['an empty at', { at: [] }],
    ['9 steps in at', { at: Array.from({ length: 9 }, () => 'a') }],
    ['a negative index', { at: [-1] }],
    ['a wildcard host', { host: '*.example.com' }],
    ['an extra key', { method: 'POST' }],
  ])('comment reply rule: refuses %s', (_n, over) => {
    expect(ok([rule(over)])).toBe(false);
  });

  it('comment reply rule: refuses 9 rules', () => {
    expect(ok(Array.from({ length: 9 }, () => rule()))).toBe(false);
  });
});

describe('ConnectMethodSchema guide and callback', () => {
  const redirect = { id: 'app', label: 'App', description: 'd', kind: 'redirect', actsAsPerson: false };
  const form = {
    id: 'token',
    label: 'Token',
    description: 'd',
    kind: 'form',
    fields: [{ key: 'token', label: 'Token', type: 'secret' }],
    actsAsPerson: false,
  };

  it('keeps a guide of up to 40,000 characters on both method kinds', () => {
    for (const method of [redirect, form]) {
      const parsed = ConnectMethodSchema.parse({ ...method, guide: 'x'.repeat(40_000) });
      expect(parsed.guide, method.kind).toHaveLength(40_000);
    }
  });

  it('refuses an empty or over-long method guide', () => {
    for (const method of [redirect, form]) {
      for (const guide of ['', 'x'.repeat(40_001)]) {
        expect(ConnectMethodSchema.safeParse({ ...method, guide }).success, method.kind).toBe(false);
      }
    }
  });

  it('keeps the callback label and help of a redirect method', () => {
    const callback = { label: 'Callback URL', help: 'Paste it at the provider.' };
    const parsed = ConnectMethodSchema.parse({ ...redirect, callback });
    expect(parsed.kind === 'redirect' ? parsed.callback : undefined).toEqual(callback);
  });

  it('refuses a callback without help', () => {
    expect(ConnectMethodSchema.safeParse({ ...redirect, callback: { label: 'Callback URL' } }).success).toBe(false);
  });
});
