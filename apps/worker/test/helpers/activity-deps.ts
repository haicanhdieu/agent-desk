import {
  FakePluginAvailability,
  GrantReader,
  GrantWriter,
  MemoryGrantBackend,
  MemorySecretStore,
  createPluginHost,
  createProviderRegistry,
  parseConfig,
  stubProviderPackage,
  type BoundCode,
  type BoundConnection,
  type Clock,
  type KubeGateway,
  type PluginHost,
  type SecretStore,
} from '@agentdesk/core';
import { createDb, type Db } from '@agentdesk/db';
import { createActivities } from '../../src/activities';

export const unused = async (): Promise<never> => {
  throw new Error('unused');
};

export const kube: KubeGateway = {
  ensureSecret: unused,
  replaceSecretData: unused,
  readSecret: async () => null,
  deleteSecret: unused,
  ensureJob: unused,
  keepsPodResources: async () => true,
  getRunPod: async () => null,
  setJobDeadline: unused,
  streamLogs: () => ({ [Symbol.asyncIterator]: () => ({ next: unused }) }),
  exec: unused,
  deleteJob: unused,
  listRunJobs: async () => [],
  listSetupTestJobs: async () => [],
  listRunSecrets: async () => [],
  listSetupTestSecrets: async () => [],
  ensureVolumeClaim: unused,
  deleteVolumeClaim: unused,
  listRunVolumeClaims: async () => [],
};

export interface Recorded {
  gate: unknown[][];
  /** Signals sent through `gate.getHandle(...).signal`, as `[workflowId, name, ...args]`. */
  handleSignals: unknown[][];
  schedules: string[];
}

export const newRecorded = (): Recorded => ({ gate: [], handleSignals: [], schedules: [] });

/** A plugin host over a stub `fake` provider with no runtime: tests that never reach the intake just need one to exist. */
export function stubPluginHost(db: Db, clock: Clock): PluginHost {
  const log = { warn: () => undefined };
  return createPluginHost({
    db,
    secrets: new MemorySecretStore(),
    registry: createProviderRegistry({
      enabled: ['fake-code', 'fake-board'],
      packages: [stubProviderPackage({ id: 'fake' })],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log,
      }),
      log,
    }),
    clock,
    log,
  });
}

type PodAccess = NonNullable<Awaited<ReturnType<BoundConnection['codePodAccess']>>>;
type CodePodAccessInput = Parameters<BoundConnection['codePodAccess']>[0];
type PodAccessRun = CodePodAccessInput['run'];

type Runtime = NonNullable<Parameters<typeof stubProviderPackage>[0]['runtime']>;

/** A comment a run posted through the stub host. */
export interface PostedComment {
  repoPath: string;
  ticketRef: string;
  body: string;
}

/** The comments a stub host received, in order; a test reads them to see what a run posted. */
export class PostedComments {
  private readonly posted: PostedComment[] = [];

  async postBotComment(repoPath: string, ticketRef: string, body: string): Promise<string> {
    this.posted.push({ repoPath, ticketRef, body });
    return String(this.posted.length);
  }

  async listPosted(): Promise<PostedComment[]> {
    return [...this.posted];
  }
}

export interface RunHostOptions {
  db: Db;
  secrets: SecretStore;
  clock: Clock;
  /** Where comments (board or change request) land, so a test can read what a run posted. */
  store: PostedComments;
  /** Mints the workspace token (default: a fixed token that lives an hour). */
  mint?: (connectionId: string, repoPath: string) => { token: string; expiresAt: string };
  /** The change request a pushed branch maps to (default: none). */
  findChangeRequest?: (connectionId: string, repoPath: string, branch: string) => { ref: string; url: string } | null;
  onBoardComment?: (c: { connectionId: string; boardPath: string; ref: string }) => void;
  onChangeRequestComment?: (c: { connectionId: string; repoPath: string; ref: string }) => void;
  /** Read when each connection is bound, so a test can change the answer between calls. */
  runnerTools?: () => unknown[];
  /** The CLI the plugin names in the prompt (default `gh`). */
  cliName?: () => string;
  /** What the board plugin hands the run pod for one board connection (default: nothing). */
  boardPodEnv?: (connectionId: string) => Record<string, string>;
  /** Where a change request's head lives (default: the same repository); null: the stub has no such method. */
  changeRequestSource?: ((connectionId: string, repoPath: string, ref: string) => 'same_repo' | 'fork') | null;
  /** What the code part lets a run pod reach (default: the part declares no podAccess). */
  codePodAccess?: (i: { connectionId: string; run: PodAccessRun; workspaceToken: string }) => PodAccess | null;
  /** The commands the code part declares as posting a comment (default: none). */
  commentCommands?: NonNullable<BoundCode['commentCommands']>;
  /** The code part's change-request line methods (default: the part has neither). */
  changeRequests?: {
    refOf(text: string, repoPath: string): string | null;
    ensureLine(i: {
      connectionId: string;
      repoPath: string;
      ref: string;
      prefix: string;
      line: string;
      onlyIfMissing: boolean;
    }): void | Promise<void>;
  };
  /** What the code part says about who created a change request (default: the part has no such method). */
  changeRequestOrigin?: NonNullable<BoundCode['changeRequestOrigin']>;
  /** What the board part lets a run pod reach (default: the part declares no podAccess). */
  boardPodAccess?: (i: { connectionId: string; run: PodAccessRun }) => PodAccess | null;
}

/** The namespace the worker tests' grants live in (the broker-only namespace). */
export const TEST_BROKER_NAMESPACE = 'agentdesk-broker';

/** A grant backend with its writer and a reader that never caches, the way the worker's activities get them. */
export function memoryGrants(clock: Clock = { now: () => new Date() }) {
  const backend = new MemoryGrantBackend(TEST_BROKER_NAMESPACE);
  return { backend, grants: new GrantWriter(backend), grantReader: new GrantReader(backend, { ttlMs: 0, clock }) };
}

/**
 * A real plugin host over a stub `fake` provider that behaves like the old fake code host: a fixed token and clone
 * URL, commit identity from the login, and comments written to the fake store.
 */
export function runPluginHost(o: RunHostOptions): PluginHost {
  const log = { warn: () => undefined };
  // The stub implements only the methods the run activities call; the cast stands for the rest of the part.
  const code = {
    mintWorkspaceToken: async (ctx: { connectionId: string }, i: { repoPath: string }) =>
      o.mint?.(ctx.connectionId, i.repoPath) ?? {
        token: 'fake-workspace-token',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    repoUrl: async (_ctx: unknown, i: { repoPath: string }) => `https://fake.invalid/${i.repoPath}.git`,
    gitCredentialUsername: () => 'x-access-token',
    cliTokenEnvName: () => 'GH_TOKEN',
    cliName: () => o.cliName?.() ?? 'gh',
    commitIdentity: (u: { login: string }) =>
      /^[A-Za-z0-9][A-Za-z0-9-]*$/.test(u.login)
        ? { name: u.login, email: `${u.login}@users.noreply.fake.invalid` }
        : null,
    findChangeRequest: async (ctx: { connectionId: string }, i: { repoPath: string; branch: string }) =>
      o.findChangeRequest?.(ctx.connectionId, i.repoPath, i.branch) ?? null,
    commentOnChangeRequest: async (
      ctx: { connectionId: string },
      i: { repoPath: string; ref: string; text: string },
    ) => {
      o.onChangeRequestComment?.({ connectionId: ctx.connectionId, repoPath: i.repoPath, ref: i.ref });
      return { commentId: await o.store.postBotComment(i.repoPath, i.ref, i.text) };
    },
    ...(o.commentCommands ? { commentCommands: o.commentCommands } : {}),
    ...(o.changeRequestOrigin
      ? {
          changeRequestOrigin: async (_ctx: unknown, i: { repoPath: string; ref: string }) =>
            o.changeRequestOrigin?.(i),
        }
      : {}),
    ...(o.changeRequests
      ? {
          changeRequestRefOf: (i: { repoPath: string; text: string }) => o.changeRequests?.refOf(i.text, i.repoPath),
          ensureChangeRequestLine: async (
            ctx: { connectionId: string },
            i: { repoPath: string; ref: string; prefix: string; line: string; onlyIfMissing: boolean },
          ) => o.changeRequests?.ensureLine({ connectionId: ctx.connectionId, ...i }),
        }
      : {}),
    get runnerTools() {
      return o.runnerTools?.() ?? [];
    },
    ...(o.codePodAccess
      ? {
          podAccess: async (ctx: { connectionId: string }, i: { run: PodAccessRun; workspaceToken: string }) =>
            o.codePodAccess?.({ connectionId: ctx.connectionId, ...i }) ?? null,
        }
      : {}),
    ...(o.changeRequestSource === null
      ? {}
      : {
          changeRequestSource: async (ctx: { connectionId: string }, i: { repoPath: string; ref: string }) =>
            o.changeRequestSource?.(ctx.connectionId, i.repoPath, i.ref) ?? 'same_repo',
        }),
  } as unknown as Runtime['code'];
  const board = {
    podEnv: (ctx: { connectionId: string }) => o.boardPodEnv?.(ctx.connectionId) ?? {},
    ...(o.boardPodAccess
      ? {
          podAccess: async (ctx: { connectionId: string }, i: { run: PodAccessRun }) =>
            o.boardPodAccess?.({ connectionId: ctx.connectionId, ...i }) ?? null,
        }
      : {}),
    comment: async (ctx: { connectionId: string }, i: { boardPath: string; ref: string; text: string }) => {
      o.onBoardComment?.({ connectionId: ctx.connectionId, boardPath: i.boardPath, ref: i.ref });
      return { commentId: await o.store.postBotComment(i.boardPath, i.ref, i.text) };
    },
  } as unknown as Runtime['board'];
  return createPluginHost({
    db: o.db,
    secrets: o.secrets,
    registry: createProviderRegistry({
      enabled: ['fake-code', 'fake-board'],
      packages: [stubProviderPackage({ id: 'fake', runtime: { code, board } })],
      deps: () => ({
        config: {},
        fetch: globalThis.fetch,
        now: () => new Date(),
        publicOrigin: 'http://localhost',
        log,
      }),
      log,
    }),
    clock: o.clock,
    log,
  });
}

export function build(warnings?: string[], rec: Recorded = newRecorded(), db?: Db) {
  const config = parseConfig({
    NODE_ENV: 'test',
    PUBLIC_ORIGIN: 'http://localhost:5173',
    DATABASE_APP_URL: 'x',
    DATABASE_OWNER_URL: 'x',
    DATABASE_ADMIN_URL: 'x',
    TEMPORAL_ADDRESS: 'x',
    TEMPORAL_NAMESPACE: 'default',
    BETTER_AUTH_SECRET: 'x'.repeat(32),
    RUNNER_IMAGE: 'img',
    PROVIDER_PLUGINS: 'fake-code,fake-board',
    FAKE_STATE_DIR: 'unused',
  });
  const clock = { now: () => new Date('2026-01-01T00:00:00Z') };
  // The default pool is lazy: nothing reads the database unless a test passes a real one.
  const pool = db ?? createDb('postgres://nobody@127.0.0.1:1/none');
  return createActivities({
    db: pool,
    kube,
    host: stubPluginHost(pool, clock),
    availability: new FakePluginAvailability(),
    secrets: {
      getVersioned: async () => null,
      replaceIfVersion: async () => 'conflict' as const,
      get: async () => null,
      put: async () => undefined,
      delete: async () => undefined,
    },
    ...memoryGrants(clock),
    signaller: { signalRun: async () => undefined },
    clock,
    priceSources: { source: () => undefined },
    config,
    starter: { start: unused, getHandle: () => ({ executeUpdate: unused }) },
    gate: {
      signalWithStart: async (...args: unknown[]) => {
        rec.gate.push(args);
        // requestSlot ignores the returned handle (it queries `getHandle`); there is no real one to build here.
        return undefined as never;
      },
      // requestSlot reads the gate's state after signalling; an empty settled gate says the run is not queued.
      getHandle: (workflowId: string) =>
        ({
          query: async () => ({ queue: [], failed: {}, settled: true }),
          signal: async (name: string, ...args: unknown[]) => void rec.handleSignals.push([workflowId, name, ...args]),
        }) as never,
    },
    temporal: {
      isWorkflowOpen: async () => false,
      listOpenGateProjectIds: async () => [],
      resourceGateRuns: async () => [],
      releaseResourceSlot: async () => undefined,
      gateRuns: async () => [],
      releaseSlot: async () => undefined,
    },
    pollSchedules: {
      pause: async (projectId, note) => void rec.schedules.push(`pause:${projectId}:${note}`),
      unpause: async () => undefined,
      remove: async () => undefined,
      startResume: async (input) => void rec.schedules.push(`resume:${input.projectId}:${input.until}`),
    },
    ...(warnings ? { log: { warn: (msg: string) => void warnings.push(msg), error: () => undefined } } : {}),
  });
}
