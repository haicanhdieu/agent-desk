import { describe, expect, it } from 'vitest';
import { PluginsDto, PluginState } from './setup';

describe('PluginsDto without a store allowlist', () => {
  const plugin = { id: 'a@acme', name: 'a', store: 'acme' };

  it('knows no blocked state', () => {
    expect(PluginState.safeParse('blocked').success).toBe(false);
    expect(PluginState.safeParse('will_install').success).toBe(true);
  });

  it('carries no list of stores', () => {
    const dto = { plugins: [{ ...plugin, state: 'will_install' }], settingsError: null };
    expect(PluginsDto.parse({ ...dto, approvedStores: ['acme'] })).toEqual(dto);
  });
});
