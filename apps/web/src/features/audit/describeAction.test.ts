import { AUDIT_CHANGE_FIELDS, AuditAction, type AuditEntryDto } from '@agentdesk/contracts';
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
  networkProfile: null,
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
    ['POST projectConnections.requestCompletionsCreate', ' continued a connection request'],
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

describe('describeAction: runner targets (BR-42, BR-54)', () => {
  const runner = (label: string | null) => ({ type: 'runners', id: 'a9200000-0000-4000-8000-000000000002', label });
  const named = (action: string, label: string | null = 'Large build') =>
    describeAction(entry({ action, target: runner(label) }));
  const joined = (action: string, label: string | null = 'Large build') =>
    named(action, label)
      .map((p) => p.text)
      .join('');

  it('BR-42 words an environment variable on the runner', () => {
    expect(joined('PUT runnerEnv.updateVar')).toBe(' updated an environment variable on runner Large build');
    expect(joined('POST projectEnv.createVar')).toBe(' created an environment variable on runner Large build');
  });

  it('BR-42 words a runner size change', () => {
    expect(joined('PUT runners.size')).toBe(' resized runner Large build');
  });

  it('words a network access change on the runner', () => {
    expect(AuditAction.options).toContain('project.runner_network.updated');
    expect(AUDIT_CHANGE_FIELDS).toEqual(
      expect.arrayContaining(['networkLevel', 'allowedRules', 'allowPackageManagers']),
    );
    expect(joined('project.runner_network.updated')).toBe(' updated the network access on runner Large build');
    expect(joined('project.runner_network.updated', null)).toBe(' updated the network access on a runner');
  });

  it('words the network access route like the typed entry', () => {
    expect(joined('PUT runners.networkAccess')).toBe(' updated the network access on runner Large build');
    expect(joined('PUT runners.networkAccess', null)).toBe(' updated the network access on a runner');
  });

  it.each([
    ['setup', 'Setup', 'Large build', ' updated network access for the Setup profile on runner Large build'],
    ['agent', 'Agent run', 'Large build', ' updated network access for the Agent run profile on runner Large build'],
    ['setup', 'Setup', null, ' updated network access for the Setup profile on a runner'],
    ['agent', 'Agent run', null, ' updated network access for the Agent run profile on a runner'],
  ] as const)('names the %s profile (%s) of a network change on runner %s', (networkProfile, name, label, sentence) => {
    const parts = describeAction(
      entry({ action: 'project.runner_network.updated', target: runner(label), networkProfile }),
    );
    expect(parts.map((p) => p.text).join('')).toBe(sentence);
    expect(parts.filter((p) => p.strong).map((p) => p.text)).toEqual(label === null ? [name] : [name, label]);
  });

  it('words the network profile route like a change from before profiles', () => {
    expect(joined('PUT runners.networkProfile')).toBe(' updated the network access on runner Large build');
    expect(joined('PUT runners.networkProfile', null)).toBe(' updated the network access on a runner');
  });

  it('BR-42 words a secret on the runner', () => {
    expect(joined('PUT runnerEnv.updateSecret')).toBe(' updated a secret on runner Large build');
    expect(joined('POST runnerEnv.createSecret')).toBe(' created a secret on runner Large build');
  });

  it('BR-42 words the setup script on the runner', () => {
    expect(joined('PUT runnerSetupScript.put')).toBe(' updated the setup script on runner Large build');
    expect(joined('PUT setupScript.put')).toBe(' updated the setup script on runner Large build');
  });

  it('BR-54 words a setup test on the runner, the compat route like the runner route', () => {
    expect(joined('POST setupTests.create', 'Default')).toBe(' started a setup test on runner Default');
    expect(joined('POST runnerSetupTests.create', 'Default')).toBe(' started a setup test on runner Default');
  });

  it('bolds the runner name only', () => {
    expect(
      named('PUT runnerEnv.updateVar')
        .filter((p) => p.strong)
        .map((p) => p.text),
    ).toEqual(['Large build']);
  });

  it('BR-54 words the runner rows', () => {
    expect(joined('POST runners.create')).toBe(' created runner Large build');
    expect(joined('PATCH runners.update')).toBe(' updated runner Large build');
    expect(joined('DELETE runners.remove', 'Old build box')).toBe(' removed runner Old build box');
    expect(joined('POST runners.setDefault')).toBe(' set default runner Large build');
    expect(joined('POST runners.create', 'Large build copy')).toBe(' created runner Large build copy');
  });

  it('falls back to the label-less sentence for a runner target with no label', () => {
    expect(joined('PUT runnerEnv.updateVar', null)).toBe(' updated an environment variable');
    expect(joined('PUT runnerSetupScript.put', null)).toBe(' updated a setup script');
    expect(joined('POST runners.create', null)).toBe(' created a runner');
  });
});
