import { describe, expect, it } from 'vitest';
import { kindSearchSchema, readableKinds, resolveKinds, toggleKind } from './pluginRows';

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
