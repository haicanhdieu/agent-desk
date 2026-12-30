import { describe, expect, it } from 'vitest';
import {
  AgentConnectionStatusSchema,
  AgentManifestSchema,
  AgentModelOptionSchema,
  type AgentPackage,
  type AgentRuntime,
} from '../agent';
import type { PluginDeps } from '../plugins';
import { CONTRACT_VERSION } from '../version';
import type { RecordedExchange } from './transport';
import { recordedTransport } from './transport';

const major = (v: string): string => v.split('.')[0] ?? '';

type AgentTransport = ReturnType<typeof recordedTransport> | { fetch: typeof fetch };

export interface AgentContractFakes {
  /** The network the plugin may use: recorded exchanges or a fetch. */
  transport: AgentTransport | RecordedExchange[];
  /** A credential of a type the manifest declares; its value must be redacted from every error. */
  credential: { type: string; value: string };
  baseUrl: string | null;
}

/** The methods a sign-in file type needs and the runtime lacks. */
export function signInFileProblems(
  credentialTypes: { signInFile?: boolean }[],
  runtime: Partial<Pick<AgentRuntime, 'signInExpiresAt' | 'refreshSignIn'>>,
): string[] {
  if (!credentialTypes.some((t) => t.signInFile === true)) return [];
  return (['signInExpiresAt', 'refreshSignIn'] as const).filter((m) => runtime[m] === undefined);
}

/** Registers the vitest cases every agent plugin must pass. Call it at the top level of a test file. */
export function runAgentContractSuite(pkg: AgentPackage, fakes: AgentContractFakes): void {
  const transport = Array.isArray(fakes.transport) ? recordedTransport(fakes.transport) : fakes.transport;
  const deps = (fetchImpl: typeof fetch): PluginDeps => ({
    config: {},
    fetch: fetchImpl,
    now: () => new Date(0),
    publicOrigin: 'https://desk.example.com',
    log: { warn: () => undefined },
  });
  const runtime = (): AgentRuntime => pkg.create(deps(transport.fetch));
  const declared = pkg.manifest.capabilities.credentialTypes.map((c) => c.type);
  const credential = { type: fakes.credential.type as (typeof declared)[number], value: fakes.credential.value };

  describe(`agent contract: ${pkg.manifest.id}`, () => {
    it('manifest is valid', () => {
      expect(AgentManifestSchema.safeParse(pkg.manifest).success).toBe(true);
    });

    it('contractVersion major equals the SDK major', () => {
      expect(major(pkg.manifest.contractVersion)).toBe(major(CONTRACT_VERSION));
    });

    const { previewPlugins } = pkg;
    if (previewPlugins) {
      it('previewPlugins answers for files it cannot read, without throwing', () => {
        const paths = pkg.manifest.pluginConfigPaths ?? [pkg.manifest.agentPlugins?.settingsPath ?? ''];
        expect(paths.every((path) => path !== '')).toBe(true);
        const answer = previewPlugins(paths.map((path) => ({ path, text: '\u0000 {[ not a config' })));
        expect(answer.plugins).toEqual([]);
        expect(typeof answer.unreadable).toBe('boolean');
      });
    }

    it('the fake credential has a declared type', () => {
      expect(declared).toContain(credential.type);
    });

    it('a sign-in file type comes with the methods that read and refresh it', () => {
      expect(signInFileProblems(pkg.manifest.capabilities.credentialTypes, runtime())).toEqual([]);
    });

    it('credentialEnv returns an env name or null for each declared type', () => {
      for (const type of declared) {
        const env = runtime().credentialEnv(type);
        expect(env === null || /^[A-Z][A-Z0-9_]*$/.test(env)).toBe(true);
      }
    });

    it('launchEnv carries the model and no credential value', () => {
      const env = runtime().launchEnv({
        model: 'some-model',
        baseUrl: fakes.baseUrl,
        credentialType: credential.type,
        effort: null,
      });
      expect(env.length).toBeGreaterThan(0);
      for (const { name, value } of env) {
        expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
        expect(value).not.toContain(credential.value);
      }
    });

    it('listModels returns schema-valid options through the injected fetch', async () => {
      const models = await runtime().listModels({ credential, baseUrl: fakes.baseUrl });
      for (const m of models) expect(AgentModelOptionSchema.safeParse(m).success).toBe(true);
    });

    it('checkConnection returns a status word and never throws', async () => {
      const status = await runtime().checkConnection({ credential, baseUrl: fakes.baseUrl });
      expect(AgentConnectionStatusSchema.safeParse(status).success).toBe(true);
      const down = pkg.create(deps(() => Promise.reject(new Error('transport down'))));
      const failed = await down.checkConnection({ credential, baseUrl: fakes.baseUrl });
      expect(AgentConnectionStatusSchema.safeParse(failed).success).toBe(true);
    });

    it('a thrown error carries no credential value', async () => {
      const down = pkg.create(deps(() => Promise.reject(new Error('transport down'))));
      let message = '';
      try {
        await down.listModels({ credential, baseUrl: fakes.baseUrl });
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message).not.toContain(credential.value);
    });

    it('secretShapes match the fixture credential when declared', () => {
      const shapes = pkg.manifest.secretShapes;
      if (shapes.length === 0) return;
      expect(shapes.some((s) => new RegExp(s).test(credential.value))).toBe(true);
    });
  });
}
