import { describe, expect, it } from 'vitest';
import { ProviderDto } from '@agentdesk/contracts';
import { githubProvider } from '@agentdesk/plugin-github-scm';
import { gitlabProvider } from '@agentdesk/plugin-gitlab-scm';
import type { ProviderPackage } from '@agentdesk/plugin-sdk';
import { createProviderRegistry } from '../../src/providers/registry';
import { stubProviderPackage } from '../../src/providers/testing';
import { connectionHealth, toProviderDto } from '../../src/providers/to-dto';
import { connectCallbackUrl, fillGuide } from '../../src/providers/guide';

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

describe('toProviderDto person credentials', () => {
  it('a person-credential method carries no runs-refused flag', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const [token] = pkg.manifest.connect;
    if (!token) throw new Error('no stub method');
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [{ ...pkg, manifest: { ...pkg.manifest, connect: [{ ...token, personCredential: true }] } }],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    const dto = toProviderDto(p);
    expect(dto.connect[0]).not.toHaveProperty('runsRefused');
    expect(ProviderDto.safeParse(dto).success).toBe(true);
  });
});

describe('toProviderDto redirect method setup fields', () => {
  it('copies the setup fields of a redirect method', () => {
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
    const dto = toProviderDto(p);
    for (const m of dto.connect) {
      if (m.kind !== 'redirect') throw new Error('expected a redirect method');
      expect(m.setup).toEqual(setup);
      expect(m.setup).not.toBe(setup);
    }
    expect(ProviderDto.safeParse(dto).success).toBe(true);
  });
});

describe('toProviderDto setup guidance', () => {
  const dtoOf = (pkg: ProviderPackage, enabled: string[]) => {
    const reg = createProviderRegistry({ enabled, packages: [pkg], deps, log: { warn: () => undefined } });
    const p = reg.get(pkg.manifest.id);
    if (!p) throw new Error('not installed');
    return toProviderDto(p);
  };

  it('passes a field moreLinks and a method note through', () => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const [method] = pkg.manifest.connect;
    if (!method || method.kind !== 'form') throw new Error('no stub form method');
    const [field] = method.fields;
    if (!field) throw new Error('no stub field');
    const more = [{ label: 'More', url: 'https://docs.example.test/more' }];
    const withGuidance = {
      ...pkg,
      manifest: {
        ...pkg.manifest,
        connect: [{ ...method, note: 'Grant these permissions.', fields: [{ ...field, moreLinks: more }] }],
      },
    };
    const dto = dtoOf(withGuidance, ['alpha-code']);
    const out = dto.connect[0];
    if (!out || out.kind !== 'form') throw new Error('no form method in the dto');
    expect(out.note).toBe('Grant these permissions.');
    expect(out.fields[0]?.moreLinks).toEqual(more);
    expect(ProviderDto.safeParse(dto).success).toBe(true);
  });

  it('the real GitHub and GitLab manifests keep their guidance through ProviderDto', () => {
    for (const [pkg, enabled] of [
      [githubProvider, ['github-code']],
      [gitlabProvider, ['gitlab-code']],
    ] as const) {
      const dto = ProviderDto.parse(dtoOf(pkg, [...enabled]));
      const fields = dto.connect.flatMap((c) => (c.kind === 'form' ? c.fields : (c.setup ?? [])));
      expect(
        fields.some((f) => f.help && f.link),
        pkg.manifest.id,
      ).toBe(true);
      expect(
        fields.some((f) => (f.moreLinks ?? []).length > 0),
        pkg.manifest.id,
      ).toBe(true);
    }
    const github = ProviderDto.parse(dtoOf(githubProvider, ['github-code']));
    expect(github.connect.find((c) => c.id === 'app')?.note).toMatch(/Contents \(Read and write\)/);
  });
});

describe('fillGuide and connectCallbackUrl', () => {
  it('fills the public origin without trailing slashes and leaves other placeholders', () => {
    expect(fillGuide('`<PUBLIC_ORIGIN>/a` `<slug>` `<KEY>`', 'https://desk.test//')).toBe(
      '`https://desk.test/a` `<slug>` `<KEY>`',
    );
  });

  it('fills every occurrence literally', () => {
    expect(fillGuide('<PUBLIC_ORIGIN> <PUBLIC_ORIGIN>', 'https://a$&b')).toBe('https://a$&b https://a$&b');
  });

  it('builds the connect callback URL', () => {
    expect(connectCallbackUrl('https://desk.test/', 'github')).toBe(
      'https://desk.test/api/connections/github/callback',
    );
  });
});

describe('toProviderDto guides and callback', () => {
  const withMethods = (): ProviderPackage => {
    const pkg = stubProviderPackage({ id: 'alpha' });
    const redirect = {
      id: 'app',
      label: 'App',
      description: 'Redirect method.',
      kind: 'redirect' as const,
      actsAsPerson: false,
      guide: 'App at `<PUBLIC_ORIGIN>`',
      callback: { label: 'Callback URL', help: 'Paste it.' },
    };
    const bare = {
      id: 'bare',
      label: 'Bare',
      description: 'Form method.',
      kind: 'form' as const,
      actsAsPerson: false as const,
      fields: [{ key: 'token', label: 'Token', type: 'secret' as const }],
    };
    const form = { ...bare, id: 'token', guide: 'Token at `<PUBLIC_ORIGIN>`' };
    return { ...pkg, manifest: { ...pkg.manifest, connect: [redirect, form, bare] } };
  };
  const dtoFor = (opts?: { publicOrigin?: string }) => {
    const reg = createProviderRegistry({
      enabled: ['alpha-code'],
      packages: [withMethods()],
      deps,
      log: { warn: () => undefined },
    });
    const p = reg.get('alpha');
    if (!p) throw new Error('alpha not installed');
    return ProviderDto.parse(toProviderDto(p, opts));
  };

  it('gives each method its own filled guide, and none where the manifest has none', () => {
    const [app, token, bare] = dtoFor({ publicOrigin: 'https://desk.test/' }).connect;
    expect(app?.guide).toBe('App at `https://desk.test`');
    expect(token?.guide).toBe('Token at `https://desk.test`');
    expect(bare).not.toHaveProperty('guide');
  });

  it('gives a redirect method with a callback the connect callback URL', () => {
    const [app] = dtoFor({ publicOrigin: 'https://desk.test/' }).connect;
    expect(app?.kind === 'redirect' ? app.callback : undefined).toEqual({
      label: 'Callback URL',
      help: 'Paste it.',
      value: connectCallbackUrl('https://desk.test/', 'alpha'),
    });
  });

  it('gives no callback without a public address', () => {
    expect(dtoFor().connect[0]).not.toHaveProperty('callback');
  });
});
