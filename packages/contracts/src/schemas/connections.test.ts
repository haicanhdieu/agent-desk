import { describe, expect, it } from 'vitest';
import { BoardDto, ConnectFormRequest, ConnectionDto, RepoDto } from './connections';

const connection = {
  id: '00000000-0000-4000-8000-000000000002',
  provider: 'github',
  capabilities: { code: true, board: true },
  accountName: 'acme',
  status: 'active',
  manageUrl: null,
  webhook: { delivery: 'per_target', available: true, reason: null },
  createdAt: '2026-11-12T00:00:00.000Z',
  method: null,
  actingAs: null,
  connectedBy: null,
} as const;

describe('ConnectionDto', () => {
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
        webhook: { delivery: 'none', available: false, reason: 'unavailable' },
      }).success,
    ).toBe(true);
    expect(
      ConnectionDto.safeParse({
        ...connection,
        health: 'working',
        webhook: { delivery: 'x', available: true, reason: null },
      }).success,
    ).toBe(false);
  });

  it('carries the method, the acting-as account and who connected it', () => {
    const parsed = ConnectionDto.safeParse({
      ...connection,
      health: 'needs_reconnect',
      method: { id: 'pat', label: 'Access token' },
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
    expect(RepoDto.safeParse({ ...repo, triggerModes: ['polling'], webhookReason: 'secret_missing' }).success).toBe(
      true,
    );
    const board = { path: 'acme/app', name: 'app', openTickets: null };
    expect(BoardDto.safeParse(board).success).toBe(false);
    expect(BoardDto.safeParse({ ...board, triggerModes: [], webhookReason: null }).success).toBe(false);
  });
});
