import type { AuditEntryDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { describeAction } from './describeAction';

const entry = (over: Partial<AuditEntryDto>): AuditEntryDto => ({
  id: 'b5000000-0000-4000-8000-000000000001',
  at: '2026-11-22T10:58:00.000Z',
  actor: { userId: 'u1', name: 'Alice', handle: 'alice' },
  actorKind: 'member',
  action: 'org.updated',
  target: { type: null, id: null, label: null },
  changes: [],
  projects: [],
  ...over,
});

const text = (dto: AuditEntryDto) =>
  describeAction(dto)
    .map((p) => p.text)
    .join('');

describe('describeAction: provider user mappings', () => {
  it('words a created mapping', () => {
    expect(text(entry({ action: 'connection.user_mapping_created' }))).toBe(' mapped a provider user');
  });

  it('words a deleted mapping', () => {
    expect(text(entry({ action: 'connection.user_mapping_deleted' }))).toBe(' removed a provider user mapping');
  });

  it('words a connect and a refused connect', () => {
    expect(text(entry({ action: 'connection.connected' }))).toBe(' connected a provider to the project');
    expect(text(entry({ action: 'connection.connect_refused' }))).toBe(
      ' tried to connect a provider and it was refused',
    );
  });

  it('words the request-style actions of the mapping routes', () => {
    expect(text(entry({ action: 'POST connections.userMappingsCreate' }))).toBe(' created a provider user mapping');
    expect(text(entry({ action: 'DELETE connections.userMappingsRemove' }))).toBe(' removed a provider user mapping');
  });

  it('keeps the legacy link and unlink phrases', () => {
    expect(text(entry({ action: 'POST me.link' }))).toBe(' performed the action "me link"');
    expect(text(entry({ action: 'DELETE me.unlink' }))).toBe(' unlinked a linked account');
  });
});

describe('describeAction: project connections', () => {
  it.each([
    ['POST projectConnections.connect', ' connected a connection'],
    ['POST projectConnections.requestsCreate', ' created a connection request'],
    ['PUT projectConnections.credentialUpdate', ' updated a credential'],
    ['DELETE projectConnections.remove', ' disconnected a connection'],
    ['PATCH projects.update', ' updated a project'],
  ])('words %s', (action, tail) => {
    expect(text(entry({ action }))).toBe(tail);
  });

  it('names the connection when the entry has a label', () => {
    expect(
      text(
        entry({
          action: 'DELETE projectConnections.remove',
          target: { type: 'connections', id: 'c1', label: 'GitHub' },
        }),
      ),
    ).toBe(' disconnected connection GitHub');
  });
});
