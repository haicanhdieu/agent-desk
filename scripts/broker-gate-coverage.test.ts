import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BUILTIN_AGENT_PACKAGES,
  BUILTIN_LOGIN_PACKAGES,
  BUILTIN_PROVIDER_PACKAGES,
} from '../packages/core/src/providers/builtin';
import type { BrokerGateSpec, GateHost } from '../packages/plugin-sdk/src/testkit/broker-gate';

const ROOT = join(import.meta.dirname, '..');
const FOLDERS = readdirSync(join(ROOT, 'plugins')).sort();

interface Manifest {
  id: string;
  connect?: { id: string }[];
  capabilities?: { code?: unknown; board?: unknown; credentialTypes?: { type: string }[] };
}

interface Loaded {
  folder: string;
  spec: BrokerGateSpec | undefined;
  manifests: Manifest[];
  /** It ships a provider or an agent package, not only a login one. */
  reachesPods: boolean;
}

const specPath = (folder: string): string => join(ROOT, 'plugins', folder, 'gate', 'spec.ts');

let plugins: Loaded[];
beforeAll(async () => {
  plugins = await Promise.all(
    FOLDERS.map(async (folder) => {
      const index: Record<string, unknown> = await import(join(ROOT, 'plugins', folder, 'src', 'index.ts'));
      const inPods: unknown[] = [...BUILTIN_PROVIDER_PACKAGES, ...BUILTIN_AGENT_PACKAGES];
      const reachesPods = Object.values(index).some((v) => inPods.includes(v));
      const manifests = Object.values(index).flatMap((v) =>
        typeof v === 'object' && v !== null && 'manifest' in v && 'create' in v ? [v.manifest as Manifest] : [],
      );
      const spec = existsSync(specPath(folder))
        ? ((await import(specPath(folder))) as { default: BrokerGateSpec }).default
        : undefined;
      return { folder, spec, manifests, reachesPods };
    }),
  );
});

const casesOf = (spec: BrokerGateSpec) =>
  'cases' in spec ? (spec.cases as { name: string; method: string; commands?: Record<string, unknown> }[]) : [];

describe('broker gate coverage', () => {
  it('every plugin folder and every built-in package has a gate spec', () => {
    expect(plugins.filter((p) => p.spec === undefined).map((p) => p.folder)).toEqual([]);
    const shipped = new Set(plugins.flatMap((p) => p.manifests.map((m) => m.id)));
    for (const p of [...BUILTIN_PROVIDER_PACKAGES, ...BUILTIN_AGENT_PACKAGES, ...BUILTIN_LOGIN_PACKAGES]) {
      expect(shipped, p.manifest.id).toContain(p.manifest.id);
    }
  });

  it('a plugin that can put something in a pod is neither a login nor a dev spec', () => {
    const excused = plugins.filter((p) => (p.spec?.kind === 'login' || p.spec?.kind === 'dev') && p.reachesPods);
    // fake-scm is the local stack's fake code host and board: the local e2e covers it.
    expect(excused.map((p) => [p.folder, p.spec?.kind])).toEqual([['fake-scm', 'dev']]);
  });

  it('every way to connect and every agent sign-in has a case', () => {
    for (const { folder, spec, manifests } of plugins) {
      if (!spec || spec.kind === 'login' || spec.kind === 'dev') continue;
      const methods = new Set(casesOf(spec).map((c) => c.method));
      for (const m of manifests) {
        for (const c of m.connect ?? []) expect(methods, `${folder} connect ${c.id}`).toContain(c.id);
        for (const c of m.capabilities?.credentialTypes ?? []) {
          expect(methods, `${folder} sign-in ${c.type}`).toContain(c.type);
        }
      }
    }
  });

  it('a case proves the plugin install and the sign-in refresh where the plugin has them', () => {
    for (const { folder, spec } of plugins) {
      if (spec?.kind !== 'agent') continue;
      const runner = join(ROOT, 'plugins', folder, 'runner', 'runner.json');
      const installs = readFileSync(runner, 'utf8').includes('"pluginsInstall"');
      const commands = casesOf(spec).flatMap((c) => (c.commands ? [{ method: c.method, commands: c.commands }] : []));
      // Every way to sign in: the plugin phase runs before the sign-in is set up, and the agent then starts on top.
      if (installs)
        for (const c of commands) expect(c.commands, `${folder} ${c.method}`).toHaveProperty('plugin_install');
      for (const c of commands.filter((x) => x.method === 'auth_json')) {
        expect(c.commands, folder).toHaveProperty('refresh_answered');
      }
    }
  });

  it('every agent case with a sign-in proves that the CLI refuses a tool call', () => {
    for (const { folder, spec } of plugins) {
      if (spec?.kind !== 'agent') continue;
      for (const c of casesOf(spec).filter((x) => x.commands)) {
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('refused_call');
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('refused_call_not_run');
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('visible_comment_call');
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('refused_create');
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('refused_create_not_run');
        expect(c.commands, `${folder} ${c.name}`).toHaveProperty('reported_create');
      }
    }
  });

  it('a dev spec names a test that exists', () => {
    for (const { spec } of plugins) {
      if (spec?.kind === 'dev') expect(existsSync(join(ROOT, spec.coveredBy)), spec.coveredBy).toBe(true);
    }
  });

  // A handler that answers anything would turn a wrong path into a passing case.
  it('no fake host answers a path it does not know', () => {
    const request = { method: 'GET', path: '/gate-unknown-path', query: {}, headers: {}, body: '' };
    for (const { folder, spec } of plugins) {
      const hosts: GateHost[] = spec && 'hosts' in spec ? spec.hosts : [];
      for (const h of hosts) {
        expect(h.handle({ ...request, host: h.host }, {}), `${folder} ${h.host}`).toBeNull();
      }
    }
  });
});
