import { describe, expect, it } from 'vitest';
import { assertKnownPluginIds } from '../../src/plugins/ids';

describe('assertKnownPluginIds', () => {
  it('accepts ids from either namespace', () => {
    expect(() =>
      assertKnownPluginIds(['github-code', 'claude-agent'], ['github-code', 'github-board'], ['claude-agent']),
    ).not.toThrow();
  });

  it('stops boot on an unknown id and names it', () => {
    expect(() => assertKnownPluginIds(['claude-agent', 'nope-agent'], ['github-code'], ['claude-agent'])).toThrow(
      /unknown plugin ids: nope-agent/,
    );
  });

  it('refuses an id that is both a provider and an agent id', () => {
    expect(() => assertKnownPluginIds([], ['shared'], ['shared'])).toThrow(/more than one plugin: shared/);
  });

  it('refuses an id repeated inside one namespace', () => {
    expect(() => assertKnownPluginIds([], [], ['dup-agent', 'dup-agent'])).toThrow(/more than one plugin: dup-agent/);
  });
});
