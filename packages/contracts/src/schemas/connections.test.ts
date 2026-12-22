import { describe, expect, it } from 'vitest';
import {
  BoardDto,
  ConnectFormRequest,
  ConnectionDto,
  ConnectionRequestBody,
  CreateWebhookRequestSchema,
  CredentialUpdateRequest,
  ProjectConnectFormRequest,
  ProjectConnectionItemDto,
  RepoDto,
  UpdateWebhookConfigurationRequest,
  WebhookConfigurationDto,
} from './connections';

const connection = {
  id: '00000000-0000-4000-8000-000000000002',
  provider: 'github',
  capabilities: { code: true, board: true },
  accountName: 'acme',
  status: 'active',
  manageUrl: null,
  webhook: { available: true, configured: false, configuredAt: null },
  createdAt: '2026-11-12T00:00:00.000Z',
  method: null,
  actingAs: null,
  connectedBy: null,
  displayValues: [],
} as const;

describe('ConnectionDto', () => {
  it('ConnectionDto requires displayValues', () => {
    const { displayValues: _d, ...rest } = connection;
    expect(ConnectionDto.safeParse({ ...rest, health: 'working' }).success).toBe(false);
    expect(
      ConnectionDto.safeParse({
        ...connection,
        health: 'working',
        displayValues: [{ label: 'App ID', value: '123' }],
      }).success,
    ).toBe(true);
    expect(ConnectionDto.safeParse({ ...connection, health: 'working', displayValues: [{ label: 'x' }] }).success).toBe(
      false,
    );
  });

  it('method carries runsRefused as a boolean, and null is allowed', () => {
    const ok = { ...connection, health: 'working' };
    expect(ConnectionDto.safeParse({ ...ok, method: { id: 'pat', label: 'PAT', runsRefused: true } }).success).toBe(
      true,
    );
    expect(ConnectionDto.safeParse({ ...ok, method: { id: 'pat', label: 'PAT' } }).success).toBe(false);
    expect(ConnectionDto.safeParse({ ...ok, method: null }).success).toBe(true);
  });

  it('requires health', () => {
    expect(ConnectionDto.safeParse({ ...connection, health: 'working' }).success).toBe(true);
    expect(ConnectionDto.safeParse(connection).success).toBe(false);
    expect(ConnectionDto.safeParse({ ...connection, health: 'broken' }).success).toBe(false);
  });

  it('ConnectionDto requires webhook', () => {
    const { webhook: _w, ...rest } = connection;
    expect(ConnectionDto.safeParse({ ...rest, health: 'working' }).success).toBe(false);
    expect(
      ConnectionDto.safeParse({
        ...connection,
        health: 'working',
        webhook: { available: true, configured: true, configuredAt: '2026-12-11T00:00:00.000Z' },
      }).success,
    ).toBe(true);
    expect(
      ConnectionDto.safeParse({
        ...connection,
        health: 'working',
        webhook: { available: true, configured: false },
      }).success,
    ).toBe(false);
    expect(
      ConnectionDto.safeParse({
        ...connection,
        health: 'working',
        webhook: { delivery: 'none', available: false, reason: 'unavailable' },
      }).success,
    ).toBe(false);
  });

  it('carries the method, the acting-as account and who connected it', () => {
    const parsed = ConnectionDto.safeParse({
      ...connection,
      health: 'needs_reconnect',
      method: { id: 'pat', label: 'Access token', runsRefused: false },
      actingAs: 'octocat',
      connectedBy: 'Ada',
    });
    expect(parsed.success).toBe(true);
  });
});

describe('ConnectFormRequest', () => {
  it('rejects a field over 4096 chars', () => {
    expect(ConnectFormRequest.safeParse({ method: 'pat', fields: { token: 'x'.repeat(4096) } }).success).toBe(true);
    expect(ConnectFormRequest.safeParse({ method: 'pat', fields: { token: 'x'.repeat(4097) } }).success).toBe(false);
    expect(ConnectFormRequest.safeParse({ method: '', fields: {} }).success).toBe(false);
  });
});

describe('ProjectConnectionItemDto', () => {
  it('ProjectConnectionItemDto requires usedBy', () => {
    const item = { ...connection, health: 'working' } as const;
    expect(ProjectConnectionItemDto.safeParse(item).success).toBe(false);
    expect(ProjectConnectionItemDto.safeParse({ ...item, usedBy: { code: true, board: false } }).success).toBe(true);
    expect(ProjectConnectionItemDto.safeParse({ ...item, usedBy: { code: true } }).success).toBe(false);
  });
});

describe('ConnectionRequestBody', () => {
  it('ConnectionRequestBody refuses a setup value over 16384 chars', () => {
    const ok = { provider: 'github', method: 'app', setup: { privateKey: 'x'.repeat(16384) } };
    expect(ConnectionRequestBody.safeParse(ok).success).toBe(true);
    expect(ConnectionRequestBody.safeParse({ ...ok, setup: { privateKey: 'x'.repeat(16385) } }).success).toBe(false);
    expect(ConnectionRequestBody.safeParse({ provider: 'github' }).success).toBe(true);
    expect(ConnectionRequestBody.safeParse({ provider: 'github', method: '' }).success).toBe(false);
    expect(
      ConnectionRequestBody.safeParse({ provider: 'github', connectionId: '00000000-0000-4000-8000-000000000002' })
        .success,
    ).toBe(true);
    expect(ConnectionRequestBody.safeParse({ provider: 'github', connectionId: 'nope' }).success).toBe(false);
  });
});

describe('ProjectConnectFormRequest and CredentialUpdateRequest', () => {
  it('cap a field at 16384 chars and need a provider and method', () => {
    const body = { provider: 'fake', method: 'token', fields: { token: 'x'.repeat(16384) } };
    expect(ProjectConnectFormRequest.safeParse(body).success).toBe(true);
    expect(ProjectConnectFormRequest.safeParse({ ...body, fields: { token: 'x'.repeat(16385) } }).success).toBe(false);
    expect(ProjectConnectFormRequest.safeParse({ ...body, provider: undefined }).success).toBe(false);
    expect(CredentialUpdateRequest.safeParse({ fields: { token: 'x'.repeat(16384) } }).success).toBe(true);
    expect(CredentialUpdateRequest.safeParse({ fields: { token: 'x'.repeat(16385) } }).success).toBe(false);
    expect(CredentialUpdateRequest.safeParse({ method: '', fields: {} }).success).toBe(false);
  });
});

describe('BoardDto', () => {
  const modes = { triggerModes: ['polling'], webhookReason: null } as const;
  it('allows an unknown open ticket count', () => {
    expect(BoardDto.safeParse({ path: 'acme/app', name: 'app', openTickets: null, ...modes }).success).toBe(true);
    expect(BoardDto.safeParse({ path: 'acme/app', name: 'app', openTickets: 3, ...modes }).success).toBe(true);
  });

  it('RepoDto/BoardDto require triggerModes (non-empty) and webhookReason', () => {
    const repo = { repoPath: 'acme/app', private: true, defaultBranch: 'main' };
    expect(RepoDto.safeParse({ ...repo, ...modes }).success).toBe(true);
    expect(RepoDto.safeParse(repo).success).toBe(false);
    expect(RepoDto.safeParse({ ...repo, triggerModes: [], webhookReason: null }).success).toBe(false);
    expect(RepoDto.safeParse({ ...repo, triggerModes: ['polling'], webhookReason: 'not_configured' }).success).toBe(
      true,
    );
    expect(
      RepoDto.safeParse({ ...repo, triggerModes: ['polling'], webhookReason: 'deployment_not_ready' }).success,
    ).toBe(true);
    expect(RepoDto.safeParse({ ...repo, triggerModes: ['polling'], webhookReason: 'secret_missing' }).success).toBe(
      false,
    );
    const board = { path: 'acme/app', name: 'app', openTickets: null };
    expect(BoardDto.safeParse(board).success).toBe(false);
    expect(BoardDto.safeParse({ ...board, triggerModes: [], webhookReason: null }).success).toBe(false);
  });
});

describe('UpdateWebhookConfigurationRequest', () => {
  it('accepts a secret of 16 and 256 characters, refuses 15 and 257', () => {
    const parse = (secret: string) => UpdateWebhookConfigurationRequest.safeParse({ secret }).success;
    expect(parse('x'.repeat(16))).toBe(true);
    expect(parse('x'.repeat(256))).toBe(true);
    expect(parse('x'.repeat(15))).toBe(false);
    expect(parse('x'.repeat(257))).toBe(false);
    expect(UpdateWebhookConfigurationRequest.safeParse({}).success).toBe(false);
  });
});

describe('WebhookConfigurationDto', () => {
  const doc = {
    url: 'https://desk.example.com/webhooks/github/o/c',
    values: [{ label: 'Content type', value: 'application/json' }],
    steps: ['Open the repository settings.'],
    usesSecret: true,
    configured: false,
    configuredAt: null,
    lastEventAt: null,
  };

  it('parses a configured and a not configured document', () => {
    expect(WebhookConfigurationDto.safeParse(doc).success).toBe(true);
    expect(
      WebhookConfigurationDto.safeParse({
        ...doc,
        configured: true,
        configuredAt: '2026-12-11T00:00:00.000Z',
        lastEventAt: '2026-12-11T01:00:00.000Z',
      }).success,
    ).toBe(true);
  });

  it('carries no secret and refuses a missing field', () => {
    const { usesSecret: _u, ...rest } = doc;
    expect(WebhookConfigurationDto.safeParse(rest).success).toBe(false);
    expect(Object.keys(WebhookConfigurationDto.parse({ ...doc, secret: 'leak-leak-leak-leak' }))).not.toContain(
      'secret',
    );
  });

  describe('managed', () => {
    const managed = {
      board: { path: 'b1', name: 'Board' },
      listensFor: 'Card changes',
      webhooks: [{ id: 'w1', board: { path: 'b1', name: 'Board' }, current: true }],
      secretSet: true,
    };

    it('parses a managed document, a null managed and none (manual flow unchanged)', () => {
      expect(WebhookConfigurationDto.safeParse({ ...doc, managed }).success).toBe(true);
      expect(WebhookConfigurationDto.safeParse({ ...doc, managed: { ...managed, board: null } }).success).toBe(true);
      expect(WebhookConfigurationDto.safeParse({ ...doc, managed: null }).success).toBe(true);
      expect(WebhookConfigurationDto.parse(doc).managed).toBeUndefined();
    });

    it('refuses a managed document missing a field', () => {
      const { secretSet: _s, ...rest } = managed;
      expect(WebhookConfigurationDto.safeParse({ ...doc, managed: rest }).success).toBe(false);
    });
  });
});

describe('CreateWebhookRequestSchema', () => {
  it('needs a uuid connectionId', () => {
    const parse = (v: unknown) => CreateWebhookRequestSchema.safeParse(v).success;
    expect(parse({ connectionId: '00000000-0000-4000-8000-000000000002' })).toBe(true);
    expect(parse({ connectionId: 'nope' })).toBe(false);
    expect(parse({})).toBe(false);
  });
});
