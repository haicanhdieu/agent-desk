import { describe, expect, it } from 'vitest';
import type { AgentDto, AvailablePluginsDto, ProjectConnectionItemDto } from '@agentdesk/contracts';
import {
  buildPickerChoices,
  kindSearchSchema,
  matchesKinds,
  readableKinds,
  resolveKinds,
  toggleKind,
  toPluginRows,
} from './pluginRows';

const agent = (id: string): AgentDto => ({ id, name: `agent ${id}` }) as unknown as AgentDto;
const conn = (id: string, code: boolean, board: boolean): ProjectConnectionItemDto =>
  ({ id, capabilities: { code, board } }) as unknown as ProjectConnectionItemDto;

describe('kindSearchSchema', () => {
  it('parses empty to no kinds', () => {
    expect(kindSearchSchema.parse(undefined)).toEqual([]);
    expect(kindSearchSchema.parse('')).toEqual([]);
    expect(kindSearchSchema.parse([])).toEqual([]);
  });
  it('drops an invalid value without throwing', () => {
    expect(kindSearchSchema.parse('bogus')).toEqual([]);
    expect(kindSearchSchema.parse(['agent', 'bogus'])).toEqual(['agent']);
  });
  it('accepts a single value and repeated values once each', () => {
    expect(kindSearchSchema.parse('repo')).toEqual(['repo']);
    expect(kindSearchSchema.parse(['repo', 'board', 'repo'])).toEqual(['repo', 'board']);
  });
  it('never throws on odd input', () => {
    expect(kindSearchSchema.parse(42)).toEqual([]);
    expect(kindSearchSchema.parse({ a: 1 })).toEqual([]);
  });
});

describe('readableKinds', () => {
  it('maps permissions to kinds', () => {
    expect(readableKinds({ agentRead: true, connectionRead: true })).toEqual(['agent', 'repo', 'board']);
    expect(readableKinds({ agentRead: false, connectionRead: true })).toEqual(['repo', 'board']);
    expect(readableKinds({ agentRead: true, connectionRead: false })).toEqual(['agent']);
    expect(readableKinds({ agentRead: false, connectionRead: false })).toEqual([]);
  });
});

describe('resolveKinds', () => {
  it('keeps requested kinds the viewer can read', () => {
    expect(resolveKinds(['agent', 'repo'], ['repo', 'board'])).toEqual(['repo']);
  });
  it('falls back to all readable kinds when nothing remains', () => {
    expect(resolveKinds([], ['agent', 'repo'])).toEqual(['agent', 'repo']);
    expect(resolveKinds(['agent'], ['repo', 'board'])).toEqual(['repo', 'board']);
  });
});

describe('toggleKind', () => {
  const readable = ['agent', 'repo', 'board'] as const;
  it('turns a kind on and off', () => {
    expect(toggleKind(['agent'], 'repo', [...readable])).toEqual(['agent', 'repo']);
    expect(toggleKind(['agent', 'repo'], 'agent', [...readable])).toEqual(['repo']);
  });
  it('never turns the last kind off', () => {
    expect(toggleKind(['agent'], 'agent', [...readable])).toEqual(['agent']);
  });
  it('ignores a kind the viewer cannot read', () => {
    expect(toggleKind(['repo'], 'agent', ['repo', 'board'])).toEqual(['repo']);
  });
});

describe('toPluginRows and matchesKinds', () => {
  it('sorts agent, repo, board and keeps order within a kind', () => {
    const rows = toPluginRows({
      agents: [agent('a2'), agent('a1')],
      connections: [conn('b1', false, true), conn('r1', true, false), conn('b2', false, true), conn('r2', true, false)],
    });
    expect(rows.map((r) => r.id)).toEqual(['a2', 'a1', 'r1', 'r2', 'b1', 'b2']);
  });
  it('matches a repo-and-board row by either kind, not agent', () => {
    const [row] = toPluginRows({ agents: [], connections: [conn('c', true, true)] });
    expect(row).toBeDefined();
    if (!row) return;
    expect(matchesKinds(row, ['board'])).toBe(true);
    expect(matchesKinds(row, ['repo'])).toBe(true);
    expect(matchesKinds(row, ['agent'])).toBe(false);
  });
  it('matches an agent row by agent only', () => {
    const [row] = toPluginRows({ agents: [agent('a')], connections: [] });
    expect(row && matchesKinds(row, ['agent'])).toBe(true);
    expect(row && matchesKinds(row, ['repo', 'board'])).toBe(false);
  });
});

describe('matchesKinds for a row whose plugin is gone', () => {
  it('shows a kindless connection row under repo or board, never under agent only', () => {
    const [row] = toPluginRows({ agents: [], connections: [conn('gone', false, false)] });
    expect(row).toBeDefined();
    if (!row) return;
    expect(matchesKinds(row, ['repo'])).toBe(true);
    expect(matchesKinds(row, ['board'])).toBe(true);
    expect(matchesKinds(row, ['agent'])).toBe(false);
  });
});

describe('buildPickerChoices', () => {
  const plugins = {
    agents: [{ id: 'claude', displayName: 'Claude' }],
    connectors: [
      { id: 'github', displayName: 'GitHub', capabilities: { code: true, board: false, directory: false } },
      { id: 'jira', displayName: 'Jira', capabilities: { code: false, board: true, directory: false } },
      { id: 'google', displayName: 'Google', capabilities: { code: false, board: false, directory: true } },
    ],
  } as unknown as AvailablePluginsDto;

  it('lists agents and connectors when both are allowed, never a login plugin', () => {
    const choices = buildPickerChoices(plugins, { agentUpdate: true, connectionCreate: true });
    expect(choices.map((c) => `${c.kind}:${c.id}`)).toEqual(['agent:claude', 'connector:github', 'connector:jira']);
  });
  it('drops agent plugins without agent update', () => {
    const choices = buildPickerChoices(plugins, { agentUpdate: false, connectionCreate: true });
    expect(choices.map((c) => c.kind)).toEqual(['connector', 'connector']);
  });
  it('drops connectors without connection create', () => {
    const choices = buildPickerChoices(plugins, { agentUpdate: true, connectionCreate: false });
    expect(choices.map((c) => c.id)).toEqual(['claude']);
  });
});
