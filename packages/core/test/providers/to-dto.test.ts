import { describe, expect, it } from 'vitest';
import { ProviderDto } from '@agentdesk/contracts';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import { connectionHealth, toProviderDto } from '../../src/providers/to-dto';

const deps = () => ({
  config: {},
  fetch: globalThis.fetch,
  now: () => new Date(),
  publicOrigin: 'http://localhost',
  log: { warn: () => undefined },
});

const registry = () =>
  createProviderRegistry({
    enabled: ['alpha-code', 'alpha-board'],
    packages: [stubProviderPackage({ id: 'alpha' })],
    deps,
    log: { warn: () => undefined },
  });

const caps = { code: true, board: true };

describe('connectionHealth', () => {
  it('an active connection of an installed provider reads working', () => {
    expect(connectionHealth({ provider: 'alpha', status: 'active', capabilities: caps }, registry())).toBe('working');
  });

  it('suspended and revoked read needs_reconnect', () => {
    for (const status of ['suspended', 'revoked']) {
      expect(connectionHealth({ provider: 'alpha', status, capabilities: caps }, registry())).toBe('needs_reconnect');
    }
  });

  it('a provider not installed reads unavailable', () => {
    expect(connectionHealth({ provider: 'gone', status: 'active', capabilities: caps }, registry())).toBe(
      'unavailable',
    );
    expect(connectionHealth({ provider: 'gone', status: 'revoked', capabilities: caps }, registry())).toBe(
      'unavailable',
    );
  });

  it('a capability no installed plugin serves reads unavailable', () => {
    const codeOnly = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [stubProviderPackage({ id: 'alpha' })],
      deps,
      log: { warn: () => undefined },
    });
    expect(connectionHealth({ provider: 'alpha', status: 'active', capabilities: caps }, codeOnly)).toBe('unavailable');
  });
});

describe('toProviderDto', () => {
  it('copies the manifest logo path data only', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const withLogo = {
      ...pkg,
      manifest: { ...pkg.manifest, logo: { viewBox: '0 0 8 8', paths: ['M0 0h8v8z'], extra: '<svg/>' } },
    };
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [withLogo],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p);
    expect(dto.logo).toEqual({ viewBox: '0 0 8 8', paths: ['M0 0h8v8z'] });
    expect(ProviderDto.safeParse(dto).success).toBe(true);
    expect(dto.capabilities).toEqual({ code: true, board: false, directory: false });
  });

  it('capabilities.directory is true only when the manifest offers a directory', () => {
    const dtoFor = (offers: { directory?: boolean }) => {
      const reg = createProviderRegistry({
        enabled: ['alpha-code'],
        packages: [stubProviderPackage({ id: 'alpha', offers })],
        deps,
        log: { warn: () => undefined },
      });
      const p = reg.get('alpha');
      if (!p) throw new Error('alpha not installed');
      return toProviderDto(p);
    };
    expect(dtoFor({ directory: true }).capabilities.directory).toBe(true);
    expect(dtoFor({ directory: false }).capabilities.directory).toBe(false);
    expect(dtoFor({}).capabilities.directory).toBe(false);
  });

  it('carries the manifest webhookTip and docsUrl', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const tipped = {
      ...pkg,
      manifest: { ...pkg.manifest, webhookTip: 'Needs admin rights.', docsUrl: 'https://docs.example.test/hooks' },
    };
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [tipped],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p);
    expect(dto.webhookTip).toBe('Needs admin rights.');
    expect(dto.docsUrl).toBe('https://docs.example.test/hooks');
  });

  it('webhookTip and docsUrl are null when the manifest has none', () => {
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [stubProviderPackage({ id: 'alpha' })],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p);
    expect(dto.webhookTip).toBeNull();
    expect(dto.docsUrl).toBeNull();
  });
});

describe('toProviderDto runsRefused', () => {
  const personal = (personCredential: boolean | undefined) => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const [token] = pkg.manifest.connect;
    if (!token) throw new Error('no stub method');
    const withMethods = {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        connect: [
          { ...token, ...(personCredential === undefined ? {} : { personCredential }) },
          { ...token, id: 'other', label: 'Other' },
        ],
      },
    };
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [withMethods],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    return p;
  };

  it('a person-credential method is refused only when the deployment refuses person tokens', () => {
    const refused = toProviderDto(personal(true), { refusesPersonTokens: true }).connect.map((m) => m.runsRefused);
    expect(refused).toEqual([true, false]);
    expect(ProviderDto.safeParse(toProviderDto(personal(true), { refusesPersonTokens: true })).success).toBe(true);
  });

  it('nothing is refused with the opt-in, outside production, or for a method that is not a person credential', () => {
    const flags = (dto: ReturnType<typeof toProviderDto>) => dto.connect.map((m) => m.runsRefused);
    expect(flags(toProviderDto(personal(true), { refusesPersonTokens: false }))).toEqual([false, false]);
    expect(flags(toProviderDto(personal(true)))).toEqual([false, false]);
    expect(flags(toProviderDto(personal(false), { refusesPersonTokens: true }))).toEqual([false, false]);
    expect(flags(toProviderDto(personal(undefined), { refusesPersonTokens: true }))).toEqual([false, false]);
  });
});

describe('toProviderDto redirect method setup fields', () => {
  it('copies the setup fields of a redirect method and flags it refused only for a person credential', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const setup = [{ key: 'appId', label: 'App ID', type: 'text' as const }];
    const redirect = (id: string, personCredential: boolean) => ({
      id,
      label: id,
      description: 'Redirect method.',
      kind: 'redirect' as const,
      actsAsPerson: false,
      personCredential,
      setup,
    });
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [
        { ...pkg, manifest: { ...pkg.manifest, connect: [redirect('app', false), redirect('person', true)] } },
      ],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p, { refusesPersonTokens: true });
    expect(dto.connect.map((m) => m.runsRefused)).toEqual([false, true]);
    for (const m of dto.connect) {
      if (m.kind !== 'redirect') throw new Error('expected a redirect method');
      expect(m.setup).toEqual(setup);
      expect(m.setup).not.toBe(setup);
    }
    expect(ProviderDto.safeParse(dto).success).toBe(true);
  });
});
