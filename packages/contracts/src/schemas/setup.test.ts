import { describe, expect, it } from 'vitest';
import { PluginsDto, PluginState } from './setup';

describe('PluginsDto without a store allowlist', () => {
  const plugin = { id: 'a@acme', name: 'a', store: 'acme' };

  it('knows no blocked state', () => {
    expect(PluginState.safeParse('blocked').success).toBe(false);
    expect(PluginState.safeParse('will_install').success).toBe(true);
  });

  it('names the settings file it previews, or null when the default agent has none to preview', () => {
    const base = { plugins: [], settingsError: null };
    expect(PluginsDto.safeParse({ ...base, settingsPath: '.claude/settings.json' }).success).toBe(true);
    expect(PluginsDto.safeParse({ ...base, settingsPath: null }).success).toBe(true);
    expect(PluginsDto.safeParse(base).success).toBe(false);
  });

  it('carries no list of stores', () => {
    const dto = {
      plugins: [{ ...plugin, state: 'will_install' }],
      settingsPath: '.claude/settings.json',
      settingsError: null,
    };
    expect(PluginsDto.parse({ ...dto, approvedStores: ['acme'] })).toEqual(dto);
  });
});
