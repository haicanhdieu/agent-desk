import { describe, expect, it } from 'vitest';
import { projectConnectionItems } from '@/mocks/dto/connections';
import { providerFixtures } from '@/mocks/dto/providers';
import {
  kindSearchSchema,
  readableKinds,
  refusedMethodIds,
  resolveKinds,
  runsRefusedConnectionIds,
  toggleKind,
} from './pluginRows';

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

const fixture = (id: string) => {
  const found = providerFixtures.find((p) => p.id === id);
  if (!found) throw new Error(`no provider fixture ${id}`);
  return found;
};
const github = fixture('github');
const gitlab = fixture('gitlab');

describe('refusedMethodIds', () => {
  const refusing = (id: string) => ({
    ...gitlab,
    connect: gitlab.connect.map((m) => ({ ...m, runsRefused: m.id === id })),
  });

  it('BR-31: lists the methods the plugin marks refused, in its order', () => {
    expect(refusedMethodIds(refusing('pat'))).toEqual(['pat']);
    expect(refusedMethodIds({ ...github, connect: github.connect.map((m) => ({ ...m, runsRefused: true })) })).toEqual(
      github.connect.map((m) => m.id),
    );
  });

  it('BR-31: lists none when no method is refused, or there is no provider', () => {
    expect(refusedMethodIds(gitlab)).toEqual([]);
    expect(refusedMethodIds(null)).toEqual([]);
    expect(refusedMethodIds(undefined)).toEqual([]);
  });
});

describe('runsRefusedConnectionIds', () => {
  const { gitlabPersonalWorking, gitlabBotWorking } = projectConnectionItems;
  const refused = {
    ...gitlabPersonalWorking,
    method: { id: 'pat', label: 'Personal access token', runsRefused: true },
  };

  it('BR-32: collects the connections saved with a refused method', () => {
    expect(runsRefusedConnectionIds([refused, gitlabBotWorking])).toEqual(new Set([refused.id]));
  });

  it('BR-32: a connection with no saved method, or a method runs accept, is not collected', () => {
    expect(runsRefusedConnectionIds([{ ...refused, method: null }, gitlabPersonalWorking])).toEqual(new Set());
    expect(runsRefusedConnectionIds([])).toEqual(new Set());
  });
});
