import { describe, expect, it } from 'vitest';
import { effectiveAvailability, FakePluginAvailability } from '../../src/plugins/availability';

describe('effectiveAvailability', () => {
  it.each([
    // BR-6: no platform row, env default on, no org row.
    { name: 'BR-6 no rows, env default on', platform: undefined, org: undefined, envDefault: true, want: true },
    // BR-7: no platform row, env default off hides the plugin.
    { name: 'BR-7 no rows, env default off', platform: undefined, org: undefined, envDefault: false, want: false },
    // BR-8: a saved platform row makes the env default irrelevant.
    { name: 'BR-8 platform on beats env off', platform: true, org: undefined, envDefault: false, want: true },
    { name: 'BR-8 platform off beats env on', platform: false, org: undefined, envDefault: true, want: false },
    // BR-11: no org row and the platform allows it.
    { name: 'BR-11 platform on, no org row', platform: true, org: undefined, envDefault: true, want: true },
    // The env default never applies at the org level: an org row cannot lift a default-off plugin.
    { name: 'org on cannot lift env default off', platform: undefined, org: true, envDefault: false, want: false },
    { name: 'org off with env default on', platform: undefined, org: false, envDefault: true, want: false },
    { name: 'org off with platform on', platform: true, org: false, envDefault: true, want: false },
    // BR-5 / BR-11: the org row is kept while the platform disables, and honoured again on re-enable.
    { name: 'platform off wins over org on', platform: false, org: true, envDefault: true, want: false },
    { name: 'platform off with org off', platform: false, org: false, envDefault: true, want: false },
    { name: 'BR-5 re-enable restores org on', platform: true, org: true, envDefault: false, want: true },
    { name: 'BR-5 re-enable keeps org off', platform: true, org: false, envDefault: false, want: false },
  ])('$name', ({ platform, org, envDefault, want }) => {
    expect(effectiveAvailability(platform, org, envDefault)).toBe(want);
  });
});

describe('FakePluginAvailability', () => {
  const ORG_A = '11111111-1111-4111-8111-111111111111';
  const ORG_B = '22222222-2222-4222-8222-222222222222';

  it('applies the env default, the platform row and the org row like the real rule', async () => {
    const fake = new FakePluginAvailability({ envDefault: false });
    expect(await fake.isEnabled(ORG_A, 'claude-agent')).toBe(false);
    await fake.setPlatform('claude-agent', true, 'admin');
    expect(await fake.isEnabled(ORG_A, 'claude-agent')).toBe(true);
    await fake.setOrg(ORG_A, 'claude-agent', false, 'admin');
    expect(await fake.isEnabled(ORG_A, 'claude-agent')).toBe(false);
    expect(await fake.isEnabled(ORG_B, 'claude-agent')).toBe(true);
  });

  it('keeps an org row while the platform disables and honours it again on re-enable', async () => {
    const fake = new FakePluginAvailability();
    await fake.setOrg(ORG_A, 'codex-agent', false, 'u');
    await fake.setPlatform('codex-agent', false, 'u');
    await fake.setPlatform('codex-agent', true, 'u');
    expect(await fake.isEnabled(ORG_A, 'codex-agent')).toBe(false);
    expect((await fake.orgList(ORG_A)).map((r) => [r.pluginId, r.enabled])).toEqual([['codex-agent', false]]);
  });

  it('lists platform rows and only the asked org rows', async () => {
    const fake = new FakePluginAvailability();
    await fake.setPlatform('a-agent', true, 'u');
    await fake.setOrg(ORG_A, 'a-agent', false, 'u');
    await fake.setOrg(ORG_B, 'a-agent', true, 'v');
    expect((await fake.platformList()).map((r) => [r.pluginId, r.enabled, r.updatedBy])).toEqual([
      ['a-agent', true, 'u'],
    ]);
    expect((await fake.orgList(ORG_B)).map((r) => [r.pluginId, r.updatedBy])).toEqual([['a-agent', 'v']]);
  });
});
