import {
  BUILTIN_AGENT_PACKAGES,
  GrantReader,
  GrantWriter,
  MemoryGrantBackend,
  MemorySecretStore,
  compileGrant,
  createRunCa,
  credentialSecretData,
  credentialSecretName,
  grantSecretName,
  type Grant,
} from '@agentdesk/core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  refreshAgentSignInFile,
  type AgentSignInRefreshDeps,
  type SignInRuntime,
} from '../src/activities/agent-signin-refresh.activity';
import { nextRefreshDelaySeconds } from '../src/workflows/token-refresh';

const ORG = '00000000-0000-4000-8000-000000000001';
const AGENT = '00000000-0000-4000-8000-000000000002';
const RUN_1 = '00000000-0000-4000-8000-000000000011';
const RUN_2 = '00000000-0000-4000-8000-000000000012';
const NOW = new Date('2026-01-01T00:00:00Z');
const at = (seconds: number): string => new Date(NOW.getTime() + seconds * 1000).toISOString();
const run = (runId: string) => ({ orgId: ORG, runId, agentId: AGENT, baseUrl: null });
const SECRET = credentialSecretName(ORG, AGENT);
const REFRESH = 'rt-invented-refresh';

/** A sign-in "file" is JSON with the token and its expiry; a refresh counts up. */
const file = (access: string, expiresAt: string | null) => JSON.stringify({ access, expiresAt, refresh: REFRESH });
const read = (value: string) => JSON.parse(value) as { access: string; expiresAt: string | null };

function stubRuntime(o: { refresh?: SignInRuntime['refreshSignIn'] } = {}) {
  let count = 0;
  const refreshSignIn = vi.fn(
    o.refresh ??
      (() => {
        count += 1;
        return Promise.resolve({ value: file(`access-${count}`, at(3600)), expiresAt: at(3600) });
      }),
  );
  const runtime: SignInRuntime = {
    signInExpiresAt: ({ value }) => read(value).expiresAt,
    refreshSignIn,
    podAccess: ({ credential }) => ({
      credentials: [{ id: 'access', value: read(credential.value).access }],
      routes: [
        {
          credentialId: 'access',
          hosts: ['llm.test'],
          methods: [],
          paths: ['/**'],
          attach: { kind: 'header', name: 'authorization', prefix: 'Bearer ' },
        },
      ],
      env: [{ name: 'AGENT_CREDENTIAL_FILE', template: '{"access":"{{placeholder:access}}"}' }],
    }),
  };
  return { runtime, refreshSignIn };
}

let ca: Grant['ca'];
beforeAll(async () => {
  ca = await createRunCa({ clock: { now: () => NOW }, validForMs: 60_000 });
});

async function setup(
  expiresAt: string | null,
  runIds = [RUN_1],
  signIn: { value: string; runtime: SignInRuntime } = {
    value: file('access-0', expiresAt),
    runtime: stubRuntime().runtime,
  },
) {
  const secrets = new MemorySecretStore();
  await secrets.put(SECRET, credentialSecretData('auth_json', signIn.value, null));
  const backend = new MemoryGrantBackend('broker');
  const grants = new GrantWriter(backend);
  const grantReader = new GrantReader(backend, { ttlMs: 0, clock: { now: () => NOW } });
  const warn = vi.fn();
  for (const runId of runIds) {
    const access = signIn.runtime.podAccess!({
      credential: { type: 'auth_json', value: signIn.value },
      baseUrl: null,
    });
    const compiled = compileGrant({
      parts: [{ partKey: 'agent', access: access! }],
      run: { repoPath: null, ticketRef: null, boardPath: null },
    });
    await grants.write({
      version: 1,
      orgId: ORG,
      projectId: ORG,
      subject: 'run',
      subjectId: runId,
      routes: compiled.routes,
      values: compiled.values,
      placeholders: compiled.placeholders,
      proxyKeySha256: 'a'.repeat(64),
      ca,
      createdAt: NOW.toISOString(),
    });
  }
  // One holder per key, as the database's advisory lock gives.
  const queues = new Map<string, Promise<unknown>>();
  const lock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const next = (queues.get(key) ?? Promise.resolve()).then(fn);
    queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  };
  const deps: AgentSignInRefreshDeps = { secrets, grants, grantReader, clock: { now: () => NOW }, warn, lock };
  const grant = (runId: string) => grantReader.readFresh(grantSecretName(ORG, 'run', runId));
  const stored = async () => read((await secrets.get(SECRET))!.value!);
  return { deps, secrets, warn, grant, stored, grants };
}

describe('refreshAgentSignInFile', () => {
  it('does not refresh a sign-in that is far from expiry, and plans the next one', async () => {
    const s = await setup(at(7200));
    const r = stubRuntime();
    const plan = await refreshAgentSignInFile(s.deps, run(RUN_1), r.runtime, 'codex-agent');
    expect(r.refreshSignIn).not.toHaveBeenCalled();
    expect(plan).toEqual({ nextRefreshSeconds: nextRefreshDelaySeconds(new Date(at(7200)), NOW) });
  });

  it('plans nothing when the expiry is unknown', async () => {
    const s = await setup(null);
    const r = stubRuntime();
    expect(await refreshAgentSignInFile(s.deps, run(RUN_1), r.runtime, 'codex-agent')).toEqual({});
    expect(r.refreshSignIn).not.toHaveBeenCalled();
  });

  it("refreshes near expiry, stores the file and swaps the grant's value under the same placeholder", async () => {
    const s = await setup(at(60));
    const before = await s.grant(RUN_1);
    const plan = await refreshAgentSignInFile(s.deps, run(RUN_1), stubRuntime().runtime, 'codex-agent');
    const after = await s.grant(RUN_1);
    expect(after?.values['agent:access']).toBe('access-1');
    expect(after?.placeholders).toEqual(before?.placeholders);
    expect((await s.stored()).access).toBe('access-1');
    expect((await s.secrets.get(SECRET))?.type).toBe('auth_json');
    expect(plan).toEqual({ nextRefreshSeconds: nextRefreshDelaySeconds(new Date(at(3600)), NOW) });
  });

  // A refresh token is used once: the second run must take the winner's token, not spend the old one again.
  it('rotates once for two runs of one agent', async () => {
    const s = await setup(at(60), [RUN_1, RUN_2]);
    const first = stubRuntime();
    const second = stubRuntime();
    await refreshAgentSignInFile(s.deps, run(RUN_1), first.runtime, 'codex-agent');
    await refreshAgentSignInFile(s.deps, run(RUN_2), second.runtime, 'codex-agent');
    expect(second.refreshSignIn).not.toHaveBeenCalled();
    expect((await s.grant(RUN_2))?.values['agent:access']).toBe('access-1');
  });

  it("takes the winner's token when another write beat this refresh", async () => {
    const s = await setup(at(60));
    const winner = credentialSecretData('auth_json', file('access-winner', at(3600)), null);
    const r = stubRuntime({
      refresh: async () => {
        await s.secrets.put(SECRET, winner);
        return { value: file('access-loser', at(3600)), expiresAt: at(3600) };
      },
    });
    await refreshAgentSignInFile(s.deps, run(RUN_1), r.runtime, 'codex-agent');
    expect((await s.stored()).access).toBe('access-winner');
    expect((await s.grant(RUN_1))?.values['agent:access']).toBe('access-winner');
  });

  it('on reauth changes nothing, warns once with the plugin id only and fails for good', async () => {
    const s = await setup(at(60));
    // A real plugin refused by its (fake) token endpoint: only a real plugin error counts.
    const codex = BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'codex')!.create({
      config: {},
      fetch: () => Promise.resolve(new Response('{}', { status: 401 })),
      now: () => NOW,
      publicOrigin: 'https://desk.example.com',
      log: { warn: () => undefined },
    });
    const vendor = JSON.stringify({ tokens: { access_token: 'x', refresh_token: REFRESH } });
    const r = stubRuntime({ refresh: () => codex.refreshSignIn!({ type: 'auth_json', value: vendor }) });
    const error = await refreshAgentSignInFile(s.deps, run(RUN_1), r.runtime, 'codex-agent').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ type: 'AgentSignInReauth', nonRetryable: true });
    expect((await s.stored()).access).toBe('access-0');
    expect((await s.grant(RUN_1))?.values['agent:access']).toBe('access-0');
    expect(s.warn.mock.calls).toEqual([[expect.any(String), { agentPlugin: 'codex-agent' }]]);
    expect(JSON.stringify([s.warn.mock.calls, String(error)])).not.toContain(REFRESH);
  });

  it('keeps any other failure retryable and free of values', async () => {
    const s = await setup(at(60));
    const r = stubRuntime({ refresh: () => Promise.reject(new Error(`boom ${REFRESH}`)) });
    const error = await refreshAgentSignInFile(s.deps, run(RUN_1), r.runtime, 'codex-agent').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ nonRetryable: false });
    expect(String(error)).not.toContain(REFRESH);
    expect(s.warn).not.toHaveBeenCalled();
  });
});

// The real Gemini package against a fake token endpoint. Every value here is made up.
describe('refreshAgentSignInFile with the Gemini CLI plugin (BR-14, BR-30)', () => {
  const gemini = (respond: () => Response) =>
    BUILTIN_AGENT_PACKAGES.find((p) => p.manifest.id === 'gemini-cli')!.create({
      config: {},
      fetch: () => Promise.resolve(respond()),
      now: () => NOW,
      publicOrigin: 'https://desk.example.com',
      log: { warn: () => undefined },
    });
  const signInFile = JSON.stringify({
    access_token: 'at-fake-0',
    refresh_token: REFRESH,
    expiry_date: NOW.getTime() + 60_000,
  });
  beforeEach(() => {
    vi.stubEnv('AGENTDESK_GEMINI_OAUTH_CLIENT_ID', 'fake-client-id');
    vi.stubEnv('AGENTDESK_GEMINI_OAUTH_CLIENT_SECRET', 'fake-client-secret');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('on invalid_grant fails for good and warns once with the plugin id only', async () => {
    const runtime = gemini(() => new Response('{"error":"invalid_grant"}', { status: 400 }));
    const s = await setup(null, [RUN_1], { value: signInFile, runtime });
    const error = await refreshAgentSignInFile(s.deps, run(RUN_1), runtime, 'gemini-cli-agent').then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ type: 'AgentSignInReauth', nonRetryable: true });
    expect((await s.secrets.get(SECRET))?.value).toBe(signInFile);
    expect((await s.grant(RUN_1))?.values['agent:access']).toBe('at-fake-0');
    expect(s.warn.mock.calls).toEqual([[expect.any(String), { agentPlugin: 'gemini-cli-agent' }]]);
    expect(JSON.stringify([s.warn.mock.calls, String(error)])).not.toContain(REFRESH);
  });

  it('near expiry changes the grant value under the same placeholder', async () => {
    const runtime = gemini(() => new Response('{"access_token":"at-fake-1","expires_in":3600}', { status: 200 }));
    const s = await setup(null, [RUN_1], { value: signInFile, runtime });
    const before = await s.grant(RUN_1);
    await refreshAgentSignInFile(s.deps, run(RUN_1), runtime, 'gemini-cli-agent');
    const after = await s.grant(RUN_1);
    expect(after?.values['agent:access']).toBe('at-fake-1');
    expect(after?.placeholders).toEqual(before?.placeholders);
    expect((await s.secrets.get(SECRET))?.value).toContain('"access_token":"at-fake-1"');
  });
});

const pause = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('two writers at once', () => {
  it('spends a single-use refresh token once when two runs refresh together', async () => {
    const s = await setup(at(60), [RUN_1, RUN_2]);
    let spent = 0;
    const r = stubRuntime({
      refresh: async () => {
        spent += 1;
        if (spent > 1) throw new Error('the vendor refuses a token used twice');
        await pause();
        return { value: file('access-once', at(3600)), expiresAt: at(3600) };
      },
    });
    await Promise.all(
      [RUN_1, RUN_2].map((runId) => refreshAgentSignInFile(s.deps, run(runId), r.runtime, 'codex-agent')),
    );
    expect(spent).toBe(1);
    expect((await s.grant(RUN_2))?.values['agent:access']).toBe('access-once');
  });

  it('does not undo what another refresh wrote to the grant meanwhile', async () => {
    const s = await setup(at(60));
    let read_: () => void = () => undefined;
    const hasRead = new Promise<void>((resolve) => (read_ = resolve));
    const other = s.deps.lock(`grant:${RUN_1}`, async () => {
      const grant = (await s.grant(RUN_1))!;
      read_();
      await pause();
      await s.grants.write({ ...grant, values: { ...grant.values, 'code:token': 'invented-newer-code-token' } });
    });
    await hasRead;
    await Promise.all([other, refreshAgentSignInFile(s.deps, run(RUN_1), stubRuntime().runtime, 'codex-agent')]);
    expect((await s.grant(RUN_1))?.values).toMatchObject({
      'agent:access': 'access-1',
      'code:token': 'invented-newer-code-token',
    });
  });
});
