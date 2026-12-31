import { createHash, randomBytes, randomInt } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  expect,
  request,
  test,
  type APIRequestContext,
  type APIResponse,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from '@playwright/test';
import {
  AccessDto,
  AvailablePluginsDto,
  PluginSettingDto,
  type AllocationLimits,
  AgentDto,
  PlatformResourceAllocationsResponse,
  type PlatformOrgAllocationRow,
  PlatformResourcePoolSchema,
  type CreateRunnerRequest,
  RunnerDto,
  type RunnerSize,
  type RunnerNetworkAccess,
  NetworkProfile,
  type ProviderId,
  AssignmentDto,
  type CreateAgentRequest,
  ConnectionDto,
  type CreateProjectRequest,
  CreateOrgResponse,
  ConnectStartResponse,
  InvitationDto,
  LoginMethodDto,
  type CreateLoginMethodRequest,
  PlatformAdminDto,
  PlatformAuditEntryDto,
  PlatformMemberDto,
  PlatformOrgDto,
  PlatformRoleDto,
  type PrState,
  ProjectConnectionDto,
  ProjectDto,
  ProviderDto,
  RoleDto,
  RuleDto,
  RunDto,
  RunListResponse,
  RunLogResponse,
  RunTranscriptResponse,
  WebhookConfigurationDto,
  pageOf,
  type RunTranscriptEntryDto,
} from '@agentdesk/contracts';
import { z } from 'zod';
import { paneSelect } from '../select';

// Shared by the local e2e specs: the stack's addresses, the platform-admin org and invitation setup, the project setup, the fake board and fake pod
// helpers (the stack from `pnpm dev` with KUBE_MODE=fake).

export const API = 'http://localhost:3000';
export const REPO = 'dev/demo';
/** The repository radio of the setup: its name starts with the path, and the fake board also lists dev/demo-2 and dev/demo-3. */
export const REPO_RADIO = new RegExp(`^${REPO}(?![\\w-])`);
/** Where the stack keeps the fake cluster's state (E2E_FAKE_STATE_DIR when it is not the default); a run's pod dir is `<dir>/kube/run-<runId>`. */
export const FAKE_STATE_DIR =
  process.env['E2E_FAKE_STATE_DIR'] ?? fileURLToPath(new URL('../../../../.agentdesk/fake', import.meta.url));

/**
 * The platform has one resource pool that every org shares, and the resource specs measure it (what a run adds to
 * Running now) or fill it (a filler run holds all that is free). Two of them at the same time starve or skew each
 * other, so each resource spec file calls this once at its top, after setting its top-level mode to `default` or `serial` (the file's
 * tests run in order in one worker), and the file holds a lock on the stack (a directory in the temp folder, keyed by the stack's address and fake state) from its
 * first `beforeAll` to its last `afterAll`. A lock whose owner process is gone (or that never got an owner file) is taken over by an atomic rename. The lock only orders the
 * resource spec files among themselves; start no other spec that holds runs while they run.
 */
export function exclusivePlatform(): void {
  const key = createHash('sha1').update(`${API}|${FAKE_STATE_DIR}`).digest('hex').slice(0, 12);
  const dir = join(tmpdir(), `agentdesk-e2e-platform-${key}`);
  const owner = join(dir, 'owner');
  const ABANDONED_AFTER_MS = 5_000;
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // Only ESRCH says the process is gone; EPERM is a live process of another user.
      return (err as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  /** The owner file's text (`''` when it is missing). */
  const ownerText = async (): Promise<string> => (await readFile(owner, 'utf8').catch(() => '')).trim();
  /** The lock is abandoned when its owner process is gone, or when it has no owner file (a crash before it was written) and is older than a few seconds. */
  const abandoned = async (text: string): Promise<boolean> => {
    if (text === '') {
      const info = await stat(dir).catch(() => null);
      return info !== null && Date.now() - info.mtimeMs > ABANDONED_AFTER_MS;
    }
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 0 && !alive(pid);
  };
  /**
   * Take the lock: build a private directory that already holds the owner file, then rename it to the lock path. A
   * rename onto an existing non-empty directory fails, so only one waiter wins and the lock never exists without an owner.
   */
  const acquire = async (): Promise<boolean> => {
    const mine = `${dir}.new-${process.pid}-${randomBytes(4).toString('hex')}`;
    await mkdir(mine);
    await writeFile(join(mine, 'owner'), String(process.pid));
    try {
      await rename(mine, dir);
      return true;
    } catch {
      await rm(mine, { recursive: true, force: true });
      return false;
    }
  };
  /**
   * Take over an abandoned lock by renaming its directory away (only one waiter can win the rename), then remove it.
   * If the directory that was renamed turns out to be a live holder's (another waiter took over first and a new owner
   * arrived), it is put back. A put-back never replaces a lock that exists: when the path is taken again, the moved
   * directory is left where it is (a stray temp directory) and is not deleted.
   */
  const takeOver = async (seen: string): Promise<void> => {
    if ((await ownerText()) !== seen) return;
    const grave = `${dir}.stale-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      await rename(dir, grave);
    } catch {
      return;
    }
    const moved = (await readFile(join(grave, 'owner'), 'utf8').catch(() => '')).trim();
    if (moved !== seen) {
      await rename(grave, dir).catch(() => null);
      return;
    }
    await rm(grave, { recursive: true, force: true });
  };
  let held = false;
  test.beforeAll(async () => {
    // Waiting for the other resource spec files can take as long as they run.
    test.setTimeout(35 * 60_000);
    await expect
      .poll(
        async () => {
          if (await acquire()) return true;
          const seen = await ownerText();
          if (await abandoned(seen)) await takeOver(seen);
          return false;
        },
        {
          timeout: 29 * 60_000,
          intervals: [1_000, 2_000, 5_000],
          message: 'waiting for the other resource specs to end',
        },
      )
      .toBe(true);
    held = true;
  });
  test.afterAll(async () => {
    if (held && (await ownerText()) === String(process.pid)) await rm(dir, { recursive: true, force: true });
    held = false;
  });
}

/** `POST /dev/fake/comments` answer (dev route, not in the contracts; apps/api/src/dev/fake.controller.ts). */
export const CommentResult = z.object({ commentId: z.string(), outcome: z.string(), runId: z.string().optional() });

export async function ok(res: APIResponse, status: number, what: string): Promise<unknown> {
  const text = await res.text();
  expect(res.status(), `${what}: ${text}`).toBe(status);
  return text === '' ? null : (JSON.parse(text) as unknown);
}

/** The built-in role keys every org starts with. */
export type RoleKey = 'owner' | 'admin' | 'member' | 'viewer';
export type InviteScope = { type: 'org' } | { type: 'project'; projectIds: string[] };
export type GrantScope = { type: 'org' } | { type: 'project'; projectId: string };

/** The platform admin's dev-login handle: `admin@dev.local`, seeded by the local stack start. */
export const PLATFORM_ADMIN_HANDLE = 'admin';

/**
 * A request context (own cookie jar, straight to the api) signed in as the platform admin; callers `dispose()` it.
 * On a fresh database parallel workers all try the first sign-up: one wins and the others answer 401 (duplicate
 * email), so a 401 is retried a few times (the user exists by then) and the last failure is thrown.
 */
export async function asPlatformAdmin(): Promise<APIRequestContext> {
  const pa = await request.newContext({ baseURL: API });
  const attempts = 4;
  for (let attempt = 1; ; attempt++) {
    const res = await pa.get(`/auth/dev-login?handle=${PLATFORM_ADMIN_HANDLE}&redirect=/`, { maxRedirects: 0 });
    if (res.status() === 302) {
      // No account and no platform_admins entry: dev login refuses with a 302 to /sign-in?error=no_invitation and sets no cookie.
      const refused = (res.headers()['location'] ?? '').startsWith('/sign-in');
      const orgs = refused ? null : await pa.get('/api/platform/orgs?pageSize=1');
      if (refused || orgs?.status() === 401 || orgs?.status() === 403) {
        await pa.dispose();
        throw new Error(
          `${PLATFORM_ADMIN_HANDLE}@dev.local is not a platform admin on this stack: seed it (docs/runbooks/platform-setup.md, step 5)`,
        );
      }
      return pa;
    }
    if (res.status() === 401 && attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    const text = await res.text();
    await pa.dispose();
    throw new Error(`platform admin dev-login answered ${res.status()}: ${text}`);
  }
}

/** A new e2e-<rand> user invited (viewer, org scope) into orgId and signed in through dev login in its own context, not accepted (no org). */
export async function freshUser(
  pa: APIRequestContext,
  orgId: string,
): Promise<{ api: APIRequestContext; handle: string; email: string; userId: string }> {
  const handle = `e2e-${randomBytes(4).toString('hex')}`;
  const email = `${handle}@dev.local`;
  await inviteViaApi(pa, orgId, email, 'viewer', { type: 'org' });
  const api = await request.newContext({ baseURL: API });
  try {
    const login = await api.get(`/auth/dev-login?handle=${handle}&redirect=/`, { maxRedirects: 0 });
    expect(login.status(), `dev-login ${handle}: ${await login.text()}`).toBe(302);
    const access = AccessDto.parse(await ok(await api.get('/api/me/access'), 200, `access of ${handle}`));
    return { api, handle, email, userId: access.userId };
  } catch (error) {
    await api.dispose();
    throw error;
  }
}

/** Grants the platform admin role to an email through the platform route: 201 new or 200 existing, else throws. */
export async function grantPlatformAdmin(
  pa: APIRequestContext,
  email: string,
): Promise<{ status: number; entry: PlatformAdminDto }> {
  const res = await pa.post('/api/platform/admins', { data: { email } });
  const text = await res.text();
  if (res.status() !== 200 && res.status() !== 201) {
    throw new Error(`grant platform admin ${email}: ${res.status()} ${text}`);
  }
  return { status: res.status(), entry: PlatformAdminDto.parse(JSON.parse(text)) };
}

/**
 * A platform admin who has no membership or assignment anywhere, signed in on its own request context (an account made
 * by an invitation it never accepts, then granted the role). The shared `admin@dev.local` is not that when another spec
 * made it an owner (platform-suspend TC-51.2), and a tenant route then answers for the org it owns. `done()` revokes the
 * role and closes the context.
 */
export async function bareAdmin(
  pa: APIRequestContext,
  orgId: string,
): Promise<{ api: APIRequestContext; handle: string; done: () => Promise<void> }> {
  const person = await freshUser(pa, orgId);
  let adminId: string | undefined;
  try {
    adminId = (await grantPlatformAdmin(pa, person.email)).entry.id;
  } catch (error) {
    await person.api.dispose().catch(() => null);
    throw error;
  }
  return {
    api: person.api,
    handle: person.handle,
    done: async () => {
      if (adminId) await revokePlatformAdmin(pa, adminId).catch(() => null);
      await person.api.dispose().catch(() => null);
    },
  };
}

/** Removes a platform admin entry (exactly 204). */
export async function revokePlatformAdmin(pa: APIRequestContext, adminId: string): Promise<void> {
  await ok(await pa.delete(`/api/platform/admins/${adminId}`), 204, 'revoke platform admin');
}

/** Every platform admin entry (reads every page). */
export async function allPlatformAdmins(pa: APIRequestContext): Promise<PlatformAdminDto[]> {
  const entries: PlatformAdminDto[] = [];
  for (let page = 1; ; page++) {
    const body = pageOf(PlatformAdminDto).parse(
      await ok(await pa.get(`/api/platform/admins?pageSize=100&page=${page}`), 200, 'platform admins'),
    );
    entries.push(...body.items);
    if (body.items.length === 0 || entries.length >= body.total) return entries;
  }
}

/** Creates an org through `POST /api/platform/orgs` (its built-in roles are copied in). */
/** Limits no e2e run reaches: guaranteed 0, so nothing is reserved for the org, and a maximum equal to the whole example pool (.env.example). */
export const AMPLE_LIMITS: AllocationLimits = {
  cpu: { guaranteed: 0, maximum: 64_000 },
  memory: { guaranteed: 0, maximum: 131_072 },
};

/**
 * An org's row of the platform allocation list, or undefined when the org is not listed. The list is paged (sorted by
 * name) and has no read by org id, and a stack that has run many specs holds more orgs than one page: walk the pages.
 */
export async function findAllocationRow(
  pa: APIRequestContext,
  orgId: string,
): Promise<PlatformOrgAllocationRow | undefined> {
  const pageSize = 100;
  for (let page = 1; ; page++) {
    const list = PlatformResourceAllocationsResponse.parse(
      await ok(
        await pa.get(`/api/platform/resource-allocations?page=${page}&pageSize=${pageSize}`),
        200,
        'platform resource allocations',
      ),
    );
    const row = list.items.find((r) => r.orgId === orgId);
    if (row) return row;
    if (list.items.length < pageSize) return undefined;
  }
}

/** Sets an org's platform limits through the platform route (as a platform admin), reading its current version first. */
export async function seedOrgLimits(pa: APIRequestContext, orgId: string, limits: AllocationLimits): Promise<void> {
  const version = (await findAllocationRow(pa, orgId))?.version ?? 0;
  await ok(
    await pa.put('/api/platform/resource-allocations', {
      data: { rows: [{ orgId, version, limits }] },
    }),
    200,
    `set org limits ${orgId}`,
  );
}

/**
 * Makes the platform have `need` of guarantee left to give out, so a spec that hands a guarantee to an org proves its case
 * instead of skipping. Guarantees stay on the platform until an admin lowers them, so leftovers of earlier e2e runs fill it:
 * when it is short, the guarantee (not the maximum) of every `e2e-` org that holds nothing right now is set to 0, whoever
 * created it, so no other spec may run alongside the specs that call this (they hold `exclusivePlatform`). It throws
 * when that is not enough (a total that is too small, or a real org holding the rest) and when the total is not set.
 */
export async function ensureGuaranteeRoom(
  pa: APIRequestContext,
  need: { cpuMillicores: number; memoryMiB: number },
): Promise<void> {
  const room = async () => {
    const { cpu, memory } = PlatformResourcePoolSchema.parse(
      await ok(await pa.get('/api/platform/resource-pool'), 200, 'resource pool'),
    ).figures;
    if (cpu.maximum === null || memory.maximum === null) {
      throw new Error('the stack has no platform total: start it with both RESOURCE_POOL_* keys set');
    }
    return { cpu: cpu.maximum - cpu.guaranteed, memory: memory.maximum - memory.guaranteed };
  };
  const enough = (r: { cpu: number; memory: number }) => r.cpu >= need.cpuMillicores && r.memory >= need.memoryMiB;
  if (enough(await room())) return;

  const list = PlatformResourceAllocationsResponse.parse(
    await ok(await pa.get('/api/platform/resource-allocations?pageSize=100'), 200, 'platform resource allocations'),
  );
  const idle = (r: { cpu: number; memory: number } | null) => r !== null && r.cpu === 0 && r.memory === 0;
  const rows = list.items
    .filter(
      (r) =>
        r.orgName.startsWith('e2e-') &&
        (r.limits.cpu.guaranteed > 0 || r.limits.memory.guaranteed > 0) &&
        idle(r.reserved) &&
        idle(r.borrowed),
    )
    .map((r) => ({
      orgId: r.orgId,
      version: r.version,
      limits: {
        cpu: { guaranteed: 0, maximum: r.limits.cpu.maximum },
        memory: { guaranteed: 0, maximum: r.limits.memory.maximum },
      },
    }));
  if (rows.length > 0) {
    await ok(await pa.put('/api/platform/resource-allocations', { data: { rows } }), 200, 'reclaim e2e guarantees');
  }
  const after = await room();
  if (!enough(after)) {
    throw new Error(
      `the platform has ${after.cpu} millicores and ${after.memory} MiB of guarantee left; the spec needs ${need.cpuMillicores} and ${need.memoryMiB}, and no idle e2e org holds more to give back`,
    );
  }
}

/** Sets a project's limits through the org route; `api` is an org owner's or admin's client. */
export async function seedProjectLimits(
  api: APIRequestContext,
  orgId: string,
  projectId: string,
  limits: AllocationLimits,
): Promise<void> {
  await ok(
    await api.put(`/api/orgs/${orgId}/resource-allocations`, { data: { rows: [{ projectId, limits }] } }),
    200,
    `set project limits ${projectId}`,
  );
}

/** The default runner of a project (the one a spawner on Project default and the project-level routes act on). */
export async function defaultRunnerId(api: APIRequestContext, projectId: string): Promise<string> {
  const page = pageOf(RunnerDto).parse(
    await ok(await api.get(`/api/projects/${projectId}/runners`), 200, `list runners ${projectId}`),
  );
  const found = page.items.find((r) => r.isDefault);
  if (!found) throw new Error(`project ${projectId} has no default runner`);
  return found.id;
}

/** A setting that reaches everything: what the helpers save, so a run's pod can call the stack on `localhost`. */
export const FULL_NETWORK: RunnerNetworkAccess = { level: 'full', allowedRules: [], allowPackageManagers: true };

/** `'default'` keeps what the API stored for the new runner; left out, the helpers save `FULL_NETWORK`. */
export type NetworkOption = { network?: 'default' | RunnerNetworkAccess };

/**
 * Saves one network profile of a runner (`PUT /api/runners/:runnerId/network-profiles/:profile`); with no `profile`,
 * both, so the runner is held to `access` in every phase.
 */
export async function setRunnerNetworkById(
  api: APIRequestContext,
  runnerId: string,
  access: RunnerNetworkAccess,
  profile?: NetworkProfile,
): Promise<RunnerDto> {
  const put = async (name: NetworkProfile): Promise<RunnerDto> =>
    RunnerDto.parse(
      await ok(
        await api.put(`/api/runners/${runnerId}/network-profiles/${name}`, { data: access }),
        200,
        `set runner network access ${runnerId} ${name}`,
      ),
    );
  if (profile !== undefined) return put(profile);
  // One after the other: each answer holds the runner as saved so far, so the last one holds both.
  let saved: RunnerDto | undefined;
  for (const name of NetworkProfile.options) saved = await put(name);
  if (saved === undefined) throw new Error('there is no network profile');
  return saved;
}

/** Sets the network access of a project's default runner. */
export async function setRunnerNetwork(
  api: APIRequestContext,
  projectId: string,
  access: RunnerNetworkAccess,
  profile?: NetworkProfile,
): Promise<RunnerDto> {
  return setRunnerNetworkById(api, await defaultRunnerId(api, projectId), access, profile);
}

/**
 * Makes a runner in a project; the size is not set, so the runner follows the platform default until `setRunnerSizeById`.
 */
export async function createRunner(
  api: APIRequestContext,
  projectId: string,
  body: CreateRunnerRequest,
  { network = FULL_NETWORK }: NetworkOption = {},
): Promise<RunnerDto> {
  const runner = RunnerDto.parse(
    await ok(await api.post(`/api/projects/${projectId}/runners`, { data: body }), 201, `create runner ${body.name}`),
  );
  return network === 'default' ? runner : setRunnerNetworkById(api, runner.id, network);
}

/** Sets one runner's size (`PUT /api/runners/:runnerId/size`). */
export async function setRunnerSizeById(api: APIRequestContext, runnerId: string, size: RunnerSize): Promise<void> {
  await ok(await api.put(`/api/runners/${runnerId}/size`, { data: { size } }), 200, `set runner size ${runnerId}`);
}

/** Sets a project's runner size (what one run reserves): the size of its default runner. */
export async function setRunnerSize(api: APIRequestContext, projectId: string, size: RunnerSize): Promise<void> {
  await setRunnerSizeById(api, await defaultRunnerId(api, projectId), size);
}

/** What the fake cluster kept for a Job: its limits and when it was created (null while the Job does not exist yet). */
export async function podJob(
  id: string,
  kind: 'run' | 'setup-test' = 'run',
): Promise<{ limits: RunnerSize | null; createdAt: string } | null> {
  const raw = await readFile(`${FAKE_STATE_DIR}/kube/${kind}-${id}/job.json`, 'utf8').catch(() => null);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as { limits?: RunnerSize; createdAt: string };
  return { limits: parsed.limits ?? null, createdAt: parsed.createdAt };
}

/** The cpu and memory limits the fake cluster kept for the Job of a run (or of a setup test); null while it does not exist yet. */
export async function podLimits(id: string, kind: 'run' | 'setup-test' = 'run'): Promise<RunnerSize | null> {
  return (await podJob(id, kind))?.limits ?? null;
}

export async function createOrg(pa: APIRequestContext, name: string, slug: string): Promise<CreateOrgResponse> {
  return CreateOrgResponse.parse(
    await ok(await pa.post('/api/platform/orgs', { data: { name, slug } }), 201, `create org ${slug}`),
  );
}

/** The id of the org with `slug`, read from the platform directory (the slug search; throws when it is not there). */
export async function platformOrgIdBySlug(pa: APIRequestContext, slug: string): Promise<string> {
  const orgs = pageOf(PlatformOrgDto).parse(
    await ok(await pa.get(`/api/platform/orgs?pageSize=100&q=${encodeURIComponent(slug)}`), 200, 'platform orgs'),
  );
  const org = orgs.items.find((o) => o.slug === slug);
  if (!org) throw new Error(`org ${slug} is not in the platform directory`);
  return org.id;
}

/** Suspends an org through the platform route (exactly 200). Never call it on a shared org. */
export async function suspendOrg(pa: APIRequestContext, orgId: string, reason = 'e2e suspend'): Promise<void> {
  await ok(await pa.post(`/api/platform/orgs/${orgId}/suspend`, { data: { reason } }), 200, 'suspend org');
}

/** Reactivates an org through the platform route (exactly 200). */
export async function reactivateOrg(pa: APIRequestContext, orgId: string, reason = 'e2e reactivate'): Promise<void> {
  await ok(await pa.post(`/api/platform/orgs/${orgId}/reactivate`, { data: { reason } }), 200, 'reactivate org');
}

/** Every platform audit entry of one org, newest first (the audit route filtered by `orgId`, every page, exactly 200). */
export async function platformAuditFor(pa: APIRequestContext, orgId: string): Promise<PlatformAuditEntryDto[]> {
  const entries: PlatformAuditEntryDto[] = [];
  for (let page = 1; ; page++) {
    const body = pageOf(PlatformAuditEntryDto).parse(
      await ok(await pa.get(`/api/platform/audit?orgId=${orgId}&pageSize=100&page=${page}`), 200, 'platform audit'),
    );
    entries.push(...body.items);
    if (body.items.length === 0 || entries.length >= body.total) return entries;
  }
}

/** Where a plugin switch lives: the platform, or one organization (its own admin's request context reads and writes it). */
export type PluginScope = { type: 'platform' } | { type: 'org'; orgId: string };

const pluginsPath = (scope: PluginScope): string =>
  scope.type === 'platform' ? '/api/platform/plugins' : `/api/orgs/${scope.orgId}/plugins`;

/** The plugin rows a scope shows (platform: every installed plugin; org: the ones the platform allows). `who` is a platform admin for `platform`, an org admin for `org`. */
export async function listPlugins(who: APIRequestContext, scope: PluginScope): Promise<PluginSettingDto[]> {
  return z
    .array(PluginSettingDto)
    .parse(await ok(await who.get(pluginsPath(scope)), 200, `list ${scope.type} plugins`));
}

async function setPlugin(
  who: APIRequestContext,
  scope: PluginScope,
  pluginId: string,
  enabled: boolean,
): Promise<PluginSettingDto> {
  return PluginSettingDto.parse(
    await ok(
      await who.patch(`${pluginsPath(scope)}/${pluginId}`, { data: { enabled } }),
      200,
      `set ${scope.type} plugin ${pluginId} to ${enabled}`,
    ),
  );
}

/** Turns a plugin on or off for the whole platform (as a platform admin). */
export async function setPlatformPlugin(
  pa: APIRequestContext,
  pluginId: string,
  enabled: boolean,
): Promise<PluginSettingDto> {
  return setPlugin(pa, { type: 'platform' }, pluginId, enabled);
}

/** Turns a plugin on or off for one org (as that org's admin). */
export async function setOrgPlugin(
  admin: APIRequestContext,
  orgId: string,
  pluginId: string,
  enabled: boolean,
): Promise<PluginSettingDto> {
  return setPlugin(admin, { type: 'org', orgId }, pluginId, enabled);
}

/** What the project's add choices offer today (the plugins enabled at both levels). */
export async function availablePlugins(who: APIRequestContext, projectId: string): Promise<AvailablePluginsDto> {
  return AvailablePluginsDto.parse(
    await ok(await who.get(`/api/projects/${projectId}/available-plugins`), 200, 'available plugins'),
  );
}

/** Puts every platform plugin back to the state it had in `before` (a `listPlugins` read taken at the start of a spec). */
export async function restorePlatformPlugins(pa: APIRequestContext, before: PluginSettingDto[]): Promise<void> {
  for (const plugin of before) await setPlatformPlugin(pa, plugin.id, plugin.enabled);
}

export interface PluginOrg {
  handle: string;
  orgId: string;
  projectId: string;
  /** The org owner's signed-in page (an org admin and project admin for every plugin case). */
  page: Page;
  context: BrowserContext;
  close: () => Promise<void>;
}

/** A fresh org (random-suffix name) with a signed-in owner and one project, for a plugin case. `close` ends its browser context. */
export async function newPluginOrg(browser: Browser, pa: APIRequestContext): Promise<PluginOrg> {
  const handle = `e2e-${randomBytes(4).toString('hex')}`;
  const org = await createOrg(pa, `E2E ${handle}`, handle);
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await inviteAndSignIn(page, pa, org.id, handle, 'owner', { type: 'org' });
    await page.goto('/');
    await expect(page).toHaveURL(new RegExp(`/o/${handle}/projects$`), { timeout: 30_000 });
    const { projectId } = await createBareProject(page);
    return { handle, orgId: org.id, projectId, page, context, close: () => context.close() };
  } catch (error) {
    await context.close().catch(() => null);
    throw error;
  }
}

/** A signed-in user of `roleKey` (member or viewer) in `orgId`, in a context of its own. */
export async function newOrgUser(
  browser: Browser,
  pa: APIRequestContext,
  orgId: string,
  roleKey: RoleKey,
): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  try {
    await inviteAndSignIn(page, pa, orgId, `e2e-${randomBytes(4).toString('hex')}`, roleKey, { type: 'org' });
    return { page, close: () => context.close() };
  } catch (error) {
    await context.close().catch(() => null);
    throw error;
  }
}

async function roleIdOf(pa: APIRequestContext, orgId: string, roleKey: RoleKey): Promise<string> {
  const roles = z
    .array(PlatformRoleDto)
    .parse(await ok(await pa.get(`/api/platform/orgs/${orgId}/roles`), 200, 'platform roles'));
  const role = roles.find((r) => r.key === roleKey);
  expect(role, `org ${orgId} has no role ${roleKey}`).toBeTruthy();
  return role?.id ?? '';
}

/**
 * Invites `email` to the org with a built-in role and scope through the platform route (the default) or the org's own
 * route (`via: 'tenant'`, for the signed-in owner or admin `api`); returns the pending invitation's id.
 */
export async function inviteViaApi(
  api: APIRequestContext,
  orgId: string,
  email: string,
  roleKey: RoleKey,
  scope: InviteScope,
  via: 'tenant' | 'platform' = 'platform',
): Promise<{ id: string }> {
  const roleId =
    via === 'platform'
      ? await roleIdOf(api, orgId, roleKey)
      : z
          .array(RoleDto)
          .parse(await ok(await api.get(`/api/orgs/${orgId}/roles`), 200, 'org roles'))
          .find((r) => r.key === roleKey)?.id;
  expect(roleId, `org ${orgId} has no role ${roleKey}`).toBeTruthy();
  const path = via === 'platform' ? `/api/platform/orgs/${orgId}/invitations` : `/api/orgs/${orgId}/invitations`;
  const created = InvitationDto.parse(
    await ok(await api.post(path, { data: { email, roleId, scope } }), 201, `invite ${email}`),
  );
  return { id: created.id };
}

/** Accepts an invitation as the person `page` is signed in as (`POST /api/me/invitations/:id/accept`, exactly 200). */
export async function acceptViaApi(page: Page, invitationId: string): Promise<void> {
  await ok(await page.request.post(`/api/me/invitations/${invitationId}/accept`), 200, 'accept invitation');
}

/** Dev-logs `handle` in on a new page of `context` (no invitation is accepted) and returns the page. */
export async function signInAs(context: BrowserContext, handle: string, redirect = '/'): Promise<Page> {
  const page = await context.newPage();
  await page.goto(`/auth/dev-login?handle=${handle}&redirect=${encodeURIComponent(redirect)}`);
  return page;
}

/** A new browser context signed in as the platform admin (`admin@dev.local`); the caller closes it. */
export async function platformAdminContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext();
  try {
    const page = await signInAs(context, PLATFORM_ADMIN_HANDLE);
    await page.close();
    return context;
  } catch (error) {
    await context.close().catch(() => null);
    throw error;
  }
}

/**
 * Platform-invites `<handle>@dev.local` with a built-in role and scope, dev-logs `page` in as that handle, accepts the
 * invitation through the invitee route and signs in again (a new session starts in the oldest membership); returns the
 * new user's id. Ends on the dev-login redirect target (`/`).
 */
export async function inviteAndSignIn(
  page: Page,
  pa: APIRequestContext,
  orgId: string,
  handle: string,
  roleKey: RoleKey,
  scope: InviteScope,
): Promise<{ userId: string }> {
  const email = `${handle.toLowerCase()}@dev.local`;
  const invitation = await inviteViaApi(pa, orgId, email, roleKey, scope);
  await page.goto(`/auth/dev-login?handle=${handle}&redirect=/`);
  await acceptViaApi(page, invitation.id);
  await page.goto(`/auth/dev-login?handle=${handle}&redirect=/`);
  const members = pageOf(PlatformMemberDto).parse(
    await ok(await pa.get(`/api/platform/orgs/${orgId}/members?pageSize=100`), 200, 'platform members'),
  );
  const member = members.items.find((m) => m.email === email);
  expect(member, `${email} is not a member of org ${orgId} after sign-in`).toBeTruthy();
  return { userId: member?.userId ?? '' };
}

/** Grants a built-in role to a member of the org through the platform route; returns the assignment (200 for a repeat). */
export async function grant(
  pa: APIRequestContext,
  orgId: string,
  userId: string,
  roleKey: RoleKey,
  scope: GrantScope,
): Promise<AssignmentDto> {
  const res = await pa.post(`/api/platform/orgs/${orgId}/assignments`, {
    data: { userId, roleId: await roleIdOf(pa, orgId, roleKey), scope },
  });
  const text = await res.text();
  expect([200, 201], `grant ${roleKey}: ${res.status()} ${text}`).toContain(res.status());
  return AssignmentDto.parse(JSON.parse(text));
}

/** Removes an assignment through the platform route. */
export async function revoke(pa: APIRequestContext, orgId: string, assignmentId: string): Promise<void> {
  await ok(await pa.delete(`/api/platform/orgs/${orgId}/assignments/${assignmentId}`), 204, 'revoke assignment');
}

/**
 * A fresh user for one flow: a platform admin creates an org whose slug is the handle and invites the handle as
 * `owner` over the whole org, then `page` signs in as that handle, so the URLs stay `/o/<handle>/...`.
 */
async function newOwner(page: Page): Promise<string> {
  const handle = `e2e-${randomBytes(4).toString('hex')}`;
  const pa = await asPlatformAdmin();
  try {
    const org = await createOrg(pa, `E2E ${handle}`, handle);
    // A new org has no allocation (0/0), so its runs would wait at the resource gate (local-dev.md section 10, ADR-0109).
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    await inviteAndSignIn(page, pa, org.id, handle, 'owner', { type: 'org' });
  } finally {
    await pa.dispose();
  }
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/o/${handle}/projects$`), { timeout: 30_000 });
  return handle;
}

/** A new owner with a project whose one fake connection serves repository and board dev/demo, opened on the wizard's Agent step. */
async function startWizard(page: Page, opts: NetworkOption = {}): Promise<string> {
  const handle = await newOwner(page);
  // Step 1 only names the project now, so the project is made bare, then it gets the fake connection (through the
  // consent page) and its repository and board dev/demo, and the wizard is opened on its Agent step.
  // Each wizard gets its own provider account, so the project's connection (external id `fake-<n>`) is not shared with
  // the projects other specs left on the stack: a delivery for it reaches this org's project only.
  const { projectId } = await createBareProject(page, opts);
  const connection = await connectFake(page, projectId, 'app', randomInt(1000, 1_000_000));
  await setProjectSides(page, projectId, {
    repository: { connection, path: REPO },
    board: { connection, path: REPO },
  });
  await openAgentStepOfNewProject(page, handle, projectId);
  // A new project polls by default; the specs built on this wizard deliver webhooks for both sides (each has its own mode),
  // so the repository and the board are saved Webhook, which the API accepts only once the connection's webhook is
  // configured (BR-11).
  await configureFakeWebhook(page.request, projectId, connection);
  await ok(
    await page.request.patch(`/api/projects/${projectId}`, {
      data: { triggerMode: 'webhook', codeTriggerMode: 'webhook' },
    }),
    200,
    'save the wizard project as Webhook',
  );
  return handle;
}

/** The project id the wizard carries in its address once step 1 created the project. */
function wizardProjectId(page: Page): string {
  const projectId = /[?&]project=([0-9a-f-]+)/.exec(page.url())?.[1];
  expect(projectId, page.url()).toBeTruthy();
  return projectId ?? '';
}

/** Adds a login method through the platform route as `request` (a platform admin) and returns its id. */
export async function addLoginMethod(request: APIRequestContext, input: CreateLoginMethodRequest): Promise<string> {
  const created = LoginMethodDto.parse(
    await ok(await request.post('/api/platform/login-methods', { data: input }), 201, `add login method ${input.slug}`),
  );
  return created.id;
}

/** Removes a login method; one that is already gone (404) is fine, so a spec's cleanup can run twice. */
export async function removeLoginMethod(request: APIRequestContext, id: string): Promise<void> {
  const res = await request.delete(`/api/platform/login-methods/${id}`);
  expect([204, 404], `remove login method ${id}: ${await res.text()}`).toContain(res.status());
}

/** The first-run setup call: public, guarded by the `x-setup-code` header only. */
export async function postLoginSetup(
  request: APIRequestContext,
  code: string,
  body?: CreateLoginMethodRequest,
): Promise<APIResponse> {
  return request.post('/api/login-setup/login-methods', {
    headers: { 'x-setup-code': code },
    data: body ?? {
      pluginId: 'oidc',
      slug: 'oidc-e2e-setup',
      name: 'E2E setup',
      config: { issuer: 'http://localhost:3000/dev/oidc', clientId: 'dev-client' },
      secrets: { clientSecret: 'dev' },
    },
  });
}

/** Every login method the platform admin sees, across pages. */
export async function listLoginMethods(request: APIRequestContext): Promise<LoginMethodDto[]> {
  const items: LoginMethodDto[] = [];
  for (let page = 1; ; page++) {
    const body = pageOf(LoginMethodDto).parse(
      await ok(await request.get(`/api/platform/login-methods?pageSize=100&page=${page}`), 200, 'list login methods'),
    );
    items.push(...body.items);
    if (body.items.length === 0 || items.length >= body.total) return items;
  }
}

/** The fake issuer's address as the seeded dev methods use it (the stack's own origin plus `/dev/oidc`). */
export async function devIssuer(request: APIRequestContext): Promise<string> {
  const seeded = (await listLoginMethods(request)).find((m) => m.slug === 'oidc-dev');
  const issuer = seeded?.config['issuer'];
  expect(typeof issuer, 'the stack seeds the dev login method "oidc-dev" (docs/runbooks/platform-setup.md)').toBe(
    'string',
  );
  return String(issuer);
}

/**
 * A fake sign-in file for Codex. It has the fields a run needs (an access and a refresh token), so a run behind the
 * credential broker finds a route for it instead of failing at start.
 */
export const fakeAuthJson = () =>
  JSON.stringify({
    tokens: {
      access_token: `e2e-${randomBytes(8).toString('hex')}`,
      refresh_token: `e2e-${randomBytes(8).toString('hex')}`,
    },
  });

/**
 * A fake Google sign-in file for Gemini CLI (`oauth_creds.json`). `refreshToken: null` leaves the refresh token out,
 * which a run cannot use; `padToBytes` pads the file to that exact size.
 */
export function fakeGoogleSignIn(over: { refreshToken?: string | null; padToBytes?: number } = {}): string {
  const refreshToken = over.refreshToken === undefined ? `e2e-${randomBytes(8).toString('hex')}` : over.refreshToken;
  const file = {
    access_token: `e2e-${randomBytes(8).toString('hex')}`,
    ...(refreshToken === null ? {} : { refresh_token: refreshToken }),
    token_type: 'Bearer',
    expiry_date: Date.now() + 3_600_000,
  };
  if (over.padToBytes === undefined) return JSON.stringify(file);
  const empty = Buffer.byteLength(JSON.stringify({ ...file, padding: '' }));
  return JSON.stringify({ ...file, padding: 'x'.repeat(Math.max(0, over.padToBytes - empty)) });
}

/** Given: a credential of the kind's first type for the agent, through the credential route (an OpenCode agent needs none). */
export async function saveCredential(request: APIRequestContext, agentId: string, provider: ProviderId): Promise<void> {
  if (provider === 'opencode') return;
  await ok(
    await request.put(`/api/agents/${agentId}/credential`, {
      data:
        provider === 'claude'
          ? { type: 'oauth_token', value: newTokenValue() }
          : provider === 'gemini-cli'
            ? { type: 'api_key', value: `e2e-${randomBytes(8).toString('hex')}` }
            : provider === 'github-copilot-cli'
              ? { type: 'oauth_token', value: `github_pat_${randomBytes(20).toString('hex')}` }
              : { type: 'auth_json', value: fakeAuthJson() },
    }),
    200,
    'set credential',
  );
}

/** Given: the own-provider choice of a GitHub Copilot CLI agent ("API endpoint and key"), through the credential route. */
export async function saveOwnProvider(request: APIRequestContext, agentId: string, baseUrl: string): Promise<void> {
  await ok(
    await request.put(`/api/agents/${agentId}/credential`, {
      data: { type: 'api_key', value: `e2e-${randomBytes(8).toString('hex')}`, baseUrl },
    }),
    200,
    'set own provider',
  );
}

/**
 * The wizard's agent swap through the API, as the wizard does it: create the agent, make it the default, delete the
 * placeholder, save the credential (an OpenCode agent needs none; `withCredential: false` leaves any kind without).
 * Returns the new agent.
 */
export async function swapPlaceholder(
  request: APIRequestContext,
  handle: string,
  projectId: string,
  provider: ProviderId,
  withCredential = true,
): Promise<AgentDto> {
  const placeholder = AgentDto.parse(await ok(await request.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
  const agent = await createAgent(request, handle, projectId, {
    provider,
    name: `${provider}-${randomBytes(3).toString('hex')}`,
  });
  await setDefaultAgent(request, handle, agent.id);
  expect(await deleteAgent(request, handle, placeholder.id), 'delete the placeholder').toBe(204);
  if (withCredential) await saveCredential(request, agent.id, provider);
  return agent;
}

/**
 * Presses Continue on the wizard's agent step. The step saves the credential and tests it: a rejected or unreachable
 * test (a made-up token, or no network in the pod) keeps the step with a banner and a second button, which moves on
 * (BR-53); any other answer moves on at once. Ends on the workspace step.
 */
export async function continueAgentStep(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  const workspace = page.getByRole('heading', { name: 'Prepare the workspace', level: 1 });
  const anyway = page.getByRole('button', { name: 'Continue anyway', exact: true });
  await expect(workspace.or(anyway)).toBeVisible({ timeout: 60_000 });
  if (await anyway.isVisible()) await anyway.click();
  await expect(workspace).toBeVisible();
}

/**
 * A new owner (org created by the platform admin, owner invitation), then the five setup steps against the fake board;
 * ends on the project's Runs page. Step 2 picks Claude Code and pastes a token; with `provider` the agent is swapped
 * through the API instead (the step then shows that agent read-only and Continue needs no paste).
 */
export async function signInAndCreateProject(
  page: Page,
  provider?: ProviderId,
  opts: NetworkOption = {},
): Promise<{ handle: string; projectId: string }> {
  const handle = await startWizard(page, opts);

  // Step 2: any string as the credential.
  if (provider === undefined || provider === 'claude') {
    await page.getByRole('radio', { name: 'Claude Code', exact: true }).check();
    await page.getByRole('textbox', { name: 'Token' }).fill(`sk-ant-e2e-${randomBytes(8).toString('hex')}`);
  } else {
    await swapPlaceholder(page.request, handle, wizardProjectId(page), provider);
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible({ timeout: 30_000 });
  }
  await continueAgentStep(page);
  await walkSetupSteps(page);

  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  const projectId = /\/p\/([0-9a-f-]+)\/runs$/.exec(page.url())?.[1];
  expect(projectId, page.url()).toBeTruthy();
  return { handle, projectId: projectId ?? '' };
}

/**
 * From the workspace step (right after the Agent step) to the last step, "Trigger your first run". `onRulesStep` runs
 * on the rules step ("Add your first spawner") before the rules are saved.
 */
export async function walkSetupSteps(page: Page, onRulesStep?: (page: Page) => Promise<void>): Promise<void> {
  // Step 3: prepare the workspace. The test passes in the fake pod, then the starter script is saved as version 1.
  await expect(page.getByRole('heading', { name: 'Prepare the workspace', level: 1 })).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Test setup' }).click();
  await expect(page.getByText('Setup passed', { exact: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Save and continue' }).click();

  // Step 4: the skill templates, code-review among them (templates already on the shared board are skipped).
  await expect(page.getByRole('heading', { name: 'Start from skill templates', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: /^Commit \d+ skills? and continue$/ }).click();

  // Step 5: the prefilled /code-build rule and the /code-review follow-up (pull requests).
  await expect(page.getByRole('heading', { name: 'Add your first spawner', level: 1 })).toBeVisible();
  await onRulesStep?.(page);
  await page.getByRole('button', { name: 'Save spawners and finish' }).click();

  await expect(page).toHaveURL(/\/new\/ready\?project=/);
}

/**
 * Opens the wizard's Agent step (step 2) of the project `projectId` of org `slug`, with nothing picked. Returns the
 * project id the address carries.
 */
export async function openAgentStepOfNewProject(page: Page, slug: string, projectId: string): Promise<string> {
  await page.goto(`/o/${slug}/projects/new/agent?project=${projectId}`);
  await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible({ timeout: 30_000 });
  return wizardProjectId(page);
}

/**
 * A new owner (as above), then the wizard's first step only: a project whose agent has no credential and no address,
 * on the "Add your agent" step with nothing picked. With `provider` the agent is swapped through the API first.
 */
export async function signInAndStartProject(
  page: Page,
  provider?: ProviderId,
): Promise<{ handle: string; projectId: string }> {
  const handle = await startWizard(page);
  const projectId = wizardProjectId(page);
  if (provider !== undefined) await swapPlaceholder(page.request, handle, projectId, provider);
  return { handle, projectId };
}

/** A pull request on the fake board with a webhook comment; returns the run it created. The comment is from a provider user mapped to `author`, else to the signed-in user (see `mappedAuthor`). */
export async function commentOnNewTicket(
  page: Page,
  handle: string,
  projectId: string,
  body: string,
  author?: AuthorRef,
): Promise<string> {
  const ticketNumber = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: { repoPath: REPO, number: ticketNumber, kind: 'pr', title: `e2e ${handle}` },
    }),
    201,
    'fake ticket',
  );
  const as = await mappedAuthor(page, projectId, author);
  const comment = CommentResult.parse(
    await ok(
      await page.request.post('/dev/fake/comments', {
        data: {
          repoPath: REPO,
          ticketNumber,
          body,
          deliver: 'webhook',
          projectId,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  return comment.runId ?? '';
}

/** A fake ticket with a random number (or `number` to re-add one with a new link or `prState`, PRs only). Issues carry the user-story label
 *  the /code-build rule needs. `linked`: on a PR, the issues it closes; on an issue, its linked PRs. Returns its number. */
export async function addFakeTicket(
  page: Page,
  kind: 'issue' | 'pr',
  opts: { number?: number; linked?: number[]; prState?: PrState } = {},
): Promise<number> {
  const number = opts.number ?? randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: {
        repoPath: REPO,
        number,
        kind,
        title: `e2e ${kind} ${number}`,
        labels: kind === 'issue' ? ['user-story'] : [],
        ...(opts.linked ? { linked: opts.linked } : {}),
        ...(opts.prState ? { prState: opts.prState } : {}),
      },
    }),
    201,
    'fake ticket',
  );
  return number;
}

/** A webhook-delivered comment on an existing fake ticket of the project. From a provider user mapped to `author`, else to the signed-in user (see `mappedAuthor`). */
export async function commentOn(
  page: Page,
  projectId: string,
  ticketNumber: number,
  body: string,
  author?: AuthorRef,
): Promise<{ outcome: string; runId?: string }> {
  const as = await mappedAuthor(page, projectId, author);
  return CommentResult.parse(
    await ok(
      await page.request.post('/dev/fake/comments', {
        data: {
          repoPath: REPO,
          ticketNumber,
          body,
          deliver: 'webhook',
          projectId,
          author: as.providerLogin,
          authorId: as.providerUserId,
        },
      }),
      201,
      'fake comment',
    ),
  );
}

/** Cancels a run and waits for `cancelled` (a second run of one skill on a ticket is refused while one is active). */
export async function cancelRun(page: Page, runId: string): Promise<void> {
  await ok(await page.request.post(`/api/runs/${runId}/cancel`), 202, 'cancel');
  await waitForStatus(page, runId, 'cancelled');
}

const LIVE_RUN_STATUSES: ReadonlyArray<RunDto['status']> = ['queued', 'starting', 'running', 'idle', 'paused'];

/**
 * Ends every run of the signed-in org's projects that is still live (queued, starting, running, idle or paused) and waits until none is.
 * A spec calls it when it finishes, so the next case starts on a stack with no run left running behind it: a live run
 * keeps the worker and the fake pod busy and delays the next project's one-off catch-up poll, which then reads that
 * project's first webhook comments a second time (they show up as extra ignored commands).
 */
export async function endLiveRuns(page: Page): Promise<void> {
  const listed = await page.request.get('/api/projects?pageSize=100');
  // A test that ended signed out (or never signed in) has no project of its own to clean up.
  if (!listed.ok()) return;
  for (const project of pageOf(ProjectDto).parse(await listed.json()).items) await endLiveRunsOf(page, project.id);
}

async function endLiveRunsOf(page: Page, projectId: string): Promise<void> {
  const live = async () =>
    RunListResponse.parse(
      await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'),
    ).items.filter((r) => LIVE_RUN_STATUSES.includes(r.status));
  for (const run of await live()) {
    const res = await page.request.post(`/api/runs/${run.id}/cancel`);
    // 409: the run ended on its own between the list and the cancel.
    expect([202, 409], `cancel ${run.id}: ${await res.text()}`).toContain(res.status());
  }
  await expect.poll(async () => (await live()).length, { timeout: 60_000, intervals: [200, 500, 1000] }).toBe(0);
}

/** Creates `name` in the run's fake pod state dir (`release-start`, `release-end`, `hardkill`). */
export async function touchPodFile(runId: string, name: string): Promise<void> {
  const podDir = `${FAKE_STATE_DIR}/kube/run-${runId}`;
  await mkdir(podDir, { recursive: true });
  await writeFile(`${podDir}/${name}`, '');
}

const PostedComments = z.array(z.object({ ticketRef: z.string(), body: z.string() }));

/** Reads `GET /dev/fake/posted` (comments the app posted on the fake board). */
export async function postedComments(page: Page): Promise<{ ticketNumber: number; body: string }[]> {
  const res = await page.request.get(`/dev/fake/posted?repoPath=${encodeURIComponent(REPO)}`);
  return PostedComments.parse(await ok(res, 200, 'posted comments')).map((c) => ({
    ticketNumber: Number.parseInt(c.ticketRef.replace(/^#/, ''), 10),
    body: c.body,
  }));
}

/** Fetches every transcript entry of a run through `runs.transcript`, oldest first. */
export async function transcriptOf(page: Page, runId: string): Promise<RunTranscriptEntryDto[]> {
  const pages: RunTranscriptEntryDto[][] = [];
  let before: number | null = null;
  do {
    const query = before === null ? '?limit=500' : `?limit=500&before=${before}`;
    const res = RunTranscriptResponse.parse(
      await ok(await page.request.get(`/api/runs/${runId}/transcript${query}`), 200, 'run transcript'),
    );
    pages.unshift(res.items);
    before = res.nextBefore;
  } while (before !== null);
  return pages.flat();
}

/** The `text` of every `lifecycle` event of a run (`GET /api/runs/:runId/log`), oldest first; events without a text are left out. */
export async function lifecycleTexts(page: Page, runId: string): Promise<string[]> {
  const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
  return log.items.flatMap((e) => {
    if (e.type !== 'lifecycle') return [];
    const text = e.payload['text'];
    return typeof text === 'string' ? [text] : [];
  });
}

let shared: { handle: string; projectId: string } | undefined;

/** One dev-login user and project per worker: made on first use, signed in again on the next. */
export async function projectFor(page: Page): Promise<{ handle: string; projectId: string }> {
  if (shared === undefined) {
    const created = await signInAndCreateProject(page);
    // A new org has no allocation (0/0), so its runs wait at the resource gate (local-dev.md section 10, ADR-0109).
    const pa = await asPlatformAdmin();
    try {
      await seedOrgLimits(pa, await platformOrgIdBySlug(pa, created.handle), AMPLE_LIMITS);
    } finally {
      await pa.dispose();
    }
    shared = created;
  } else {
    await page.goto(`/auth/dev-login?handle=${shared.handle}&redirect=/`);
    await expect(page).toHaveURL(new RegExp(`/o/${shared.handle}/projects$`));
  }
  return shared;
}

export async function runOf(page: Pick<Page, 'request'>, runId: string): Promise<RunDto> {
  return RunDto.parse(await ok(await page.request.get(`/api/runs/${runId}`), 200, 'run'));
}

export async function waitForStatus(
  page: Pick<Page, 'request'>,
  runId: string,
  status: RunDto['status'],
  timeout = 60_000,
): Promise<void> {
  await expect
    .poll(async () => (await runOf(page, runId)).status, { timeout, intervals: [200, 500, 1000] })
    .toBe(status);
}

/** Everything the run's terminal has written into the fake pod so far (`<FAKE_STATE_DIR>/kube/run-<id>/input`; '' when none yet). */
export async function podInput(runId: string): Promise<string> {
  return readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/input`, 'utf8').catch(() => '');
}

/** Lines of the fake pod's log for a run ([] when none yet). */
export async function podLogLines(runId: string): Promise<string[]> {
  const log = await readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, 'utf8').catch(() => '');
  return log === '' ? [] : log.split('\n');
}

/**
 * Every line of a run's pod logs: the setup container's (`setup-log`), then the agent's. A Job with a setup container
 * writes its prepare lines (the checkout among them) to `setup-log`; a Job without one writes them to the agent's log.
 */
export async function runLogLines(runId: string): Promise<string[]> {
  const setup = await readFile(`${FAKE_STATE_DIR}/kube/run-${runId}/setup-log`, 'utf8').catch(() => '');
  return [...setup.split('\n').filter((line) => line !== ''), ...(await podLogLines(runId))];
}

/**
 * A fresh provider user for one spec or actor: a random id and login, so specs on the shared fake board never collide
 * (a provider user id maps to one person per connection).
 */
export function newProviderUser(): { providerUserId: string; providerLogin: string } {
  const tag = randomBytes(5).toString('hex');
  return { providerUserId: `fake-user-${tag}`, providerLogin: `pu-${tag}` };
}

/** The roster the fake provider starts with (`plugins/fake-scm` DEFAULT_MEMBERS); written first when no roster file exists. */
const FAKE_DEFAULT_ROSTER = [
  { providerUserId: 'fake-user-1', login: 'e2e-1', displayName: 'E2E One', kind: 'user' },
  { providerUserId: 'fake-user-2', login: 'e2e-2', displayName: 'E2E Two', kind: 'user' },
  { providerUserId: 'fake-bot-1', login: 'agentdesk[bot]', displayName: 'Agent Desk', kind: 'bot' },
];
const FakeRoster = z.object({
  members: z.array(
    z.object({ providerUserId: z.string(), login: z.string(), displayName: z.string(), kind: z.string() }),
  ),
});

/** Adds a `user` to the fake provider's roster (`<FAKE_STATE_DIR>/members.json`), so the directory can look it up. */
async function addFakeRosterUser(providerUserId: string, login: string): Promise<void> {
  const file = `${FAKE_STATE_DIR}/members.json`;
  const raw = await readFile(file, 'utf8').catch(() => null);
  const members = raw === null ? FAKE_DEFAULT_ROSTER : FakeRoster.parse(JSON.parse(raw)).members;
  if (members.some((m) => m.providerUserId === providerUserId)) return;
  await mkdir(FAKE_STATE_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(
    tmp,
    JSON.stringify({ members: [...members, { providerUserId, login, displayName: login, kind: 'user' }] }),
  );
  await rename(tmp, file);
}

/** The repository path of a project these specs set up with a repository; throws when it has none. */
export function repoPathOf(project: { id: string; repoPath: string | null }): string {
  if (project.repoPath === null) throw new Error(`project ${project.id} has no repository`);
  return project.repoPath;
}

/**
 * Maps a provider user on a connection to an Agent Desk user, as the caller (an admin who holds
 * `connection-user-mapping:create`). The provider user is first put on the fake provider's roster, which the API looks
 * it up in; a parallel spec may overwrite the roster file in between, so a "not found" answer is retried.
 */
export async function mapProviderUser(
  api: APIRequestContext,
  opts: { projectId: string; connectionId: string; providerUserId: string; login: string; userId: string },
): Promise<void> {
  const url = `/api/projects/${opts.projectId}/connections/${opts.connectionId}/user-mappings`;
  let last = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    await addFakeRosterUser(opts.providerUserId, opts.login);
    const res = await api.post(url, { data: { providerUserId: opts.providerUserId, userId: opts.userId } });
    if (res.status() === 201) return;
    last = `${res.status()} ${await res.text()}`;
    if (!last.includes('provider_user_not_found')) break;
  }
  throw new Error(`map provider user ${opts.providerUserId} on ${opts.connectionId}: ${last}`);
}

/** Who a helper comment is from: the signed-in user (omitted), or another person, named by their user id (`userId`). */
export type AuthorRef = string | { userId: string };

/** Provider users already mapped by `mappedAuthor`, keyed by connection and person: one provider user per person per connection. */
const mappedAuthors = new Map<string, { providerUserId: string; providerLogin: string }>();

/**
 * The provider user a helper comment is posted as. A comment starts a run only as a provider user mapped to a person
 * on the project's code connection, so the first comment of a person maps a new provider user to them (as the signed-in
 * caller, who holds `connection-user-mapping:create`); later ones reuse it. The person is the signed-in user, or `{ userId }`
 * for another member (the caller maps them); a plain string names the signed-in user (its handle).
 */
async function mappedAuthor(
  page: Page,
  projectId: string,
  author?: AuthorRef,
): Promise<{ providerUserId: string; providerLogin: string }> {
  return mappedAuthorOn(page.request, projectId, typeof author === 'object' ? author.userId : undefined);
}

/**
 * As `mappedAuthor`, for a caller that holds an API context instead of a page. The person is `userId`, else the user the
 * context is signed in as; the context's user maps them, so it needs `connection-user-mapping:create` on the connection.
 */
export async function mappedAuthorOn(
  api: APIRequestContext,
  projectId: string,
  userId?: string,
): Promise<{ providerUserId: string; providerLogin: string }> {
  const project = ProjectDto.parse(await ok(await api.get(`/api/projects/${projectId}`), 200, 'project'));
  const person = userId ?? AccessDto.parse(await ok(await api.get('/api/me/access'), 200, 'me access')).userId;
  const codeConnectionId = project.codeConnectionId;
  if (codeConnectionId === null)
    throw new Error(`project ${projectId} has no repository connection to map a person on`);
  const key = `${codeConnectionId}|${person}`;
  const known = mappedAuthors.get(key);
  if (known) return known;
  const made = newProviderUser();
  await mapProviderUser(api, {
    projectId,
    connectionId: codeConnectionId,
    providerUserId: made.providerUserId,
    login: made.providerLogin,
    userId: person,
  });
  mappedAuthors.set(key, made);
  return made;
}

/**
 * Posts a comment on the fake provider's `code` or `board` side as a provider user (`authorId`, shown as
 * `authorHandle`), as the caller. `repoPath` defaults to the shared fake repo; `deliver` to the webhook.
 */
export async function postFakeComment(
  api: APIRequestContext,
  opts: {
    side: 'code' | 'board';
    ticketRef: string;
    body: string;
    authorHandle: string;
    authorId?: string;
    authorKind?: 'user' | 'bot' | 'app' | 'ghost';
    repoPath?: string;
    projectId?: string;
    deliver?: 'webhook' | 'poll';
  },
): Promise<z.infer<typeof CommentResult>> {
  return CommentResult.parse(
    await ok(
      await api.post('/dev/fake/comments', {
        data: {
          provider: opts.side === 'board' ? 'fake-board' : 'fake',
          repoPath: opts.repoPath ?? REPO,
          ticketRef: opts.ticketRef,
          body: opts.body,
          author: opts.authorHandle,
          ...(opts.authorId === undefined ? {} : { authorId: opts.authorId }),
          authorKind: opts.authorKind ?? 'user',
          deliver: opts.deliver ?? 'webhook',
          ...(opts.projectId === undefined ? {} : { projectId: opts.projectId }),
        },
      }),
      201,
      'fake comment',
    ),
  );
}

/** Posts a comment by a bot, app or ghost author: it carries no provider user id, so it can never map to a person. */
export async function postBotComment(
  api: APIRequestContext,
  opts: {
    side: 'code' | 'board';
    ticketRef: string;
    body: string;
    authorHandle: string;
    authorKind: 'bot' | 'app' | 'ghost';
    repoPath?: string;
    projectId?: string;
    deliver?: 'webhook' | 'poll';
  },
): Promise<z.infer<typeof CommentResult>> {
  return postFakeComment(api, opts);
}

/**
 * The git identity a run's pod was given (the fake pod logs `agentdesk: git identity <name> <email>`); the last
 * such line, since a resume logs it again. The email is the last word, the name is the rest.
 */
export async function readIdentityLine(runId: string): Promise<{ name: string; email: string }> {
  const prefix = 'agentdesk: git identity ';
  const line = (await podLogLines(runId)).filter((l) => l.startsWith(prefix)).at(-1);
  expect(line, `run ${runId} logged a git identity line`).toBeTruthy();
  const text = (line ?? '').slice(prefix.length).trim();
  const at = text.lastIndexOf(' ');
  return { name: text.slice(0, at), email: text.slice(at + 1) };
}

// ---- Desk → Agent & settings: shared by the specs that drive the agent screen and its API ----

export type AgentTab = 'agents' | 'github' | 'limits' | 'danger';

/** The old Agents address, which only redirects to Connections. */
export const deskAgentUrl = (handle: string, projectId: string) => `/o/${handle}/p/${projectId}/desk/agent`;
export const deskUrl = (handle: string, projectId: string, page: 'sources' | 'limits' | 'advance') =>
  `/o/${handle}/p/${projectId}/desk/${page}`;
export const modelSelect = (page: Page) => page.getByRole('combobox', { name: 'Default model' });
export const addressInput = (page: Page) => page.getByRole('textbox', { name: 'API address' });
/** The pane's credential entry: its label is the authentication's name ("Subscription token" for Claude Code). */
export const newToken = (page: Page) => page.getByRole('textbox', { name: 'Subscription token', exact: true });
export const newTokenValue = () => `sk-ant-e2e-${randomBytes(8).toString('hex')}`;
/** The Edit agent pane (a side pane on the Agents destination). */
export const agentPane = (page: Page) => page.getByRole('complementary', { name: 'Edit agent' });

const DESTINATION_PATH = { github: 'sources', limits: 'limits', danger: 'advance' } as const;

/** One Desk destination, by its own address. */
export async function openAgent(page: Page, handle: string, projectId: string, tab: AgentTab = 'agents') {
  // The Agents destination is gone (its list is the Connections page): `agents` opens Connections.
  await page.goto(
    tab === 'agents' ? connectionsUrl(handle, projectId) : deskUrl(handle, projectId, DESTINATION_PATH[tab]),
  );
  const menu = page.getByRole('navigation', { name: 'Project menu' });
  const names = { agents: 'Connections', github: 'Sources', limits: 'Limits', danger: 'Advance' };
  // A project admin has no Advance item: the address falls back to Connections, and the menu marks Connections then.
  const current =
    tab === 'danger' && (await menu.getByRole('link', { name: 'Advance', exact: true }).count()) === 0
      ? 'Connections'
      : names[tab];
  await expect(page.getByRole('heading', { name: current, level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(menu.getByRole('link', { name: current, exact: true })).toHaveAttribute('aria-current', 'page');
}

// ---- Sources: one block and one Edit pane per side ----

export type BoardSide = 'Repository' | 'Board';

/** The content of Sources (the side menu repeats the status text, so status assertions start here). */
export const repositoryBoard = (page: Page) => page.getByRole('region', { name: 'Sources', exact: true });
export const sideBlock = (page: Page, side: BoardSide) =>
  page.getByRole('region', { name: `${side} settings`, exact: true });
export const sidePane = (page: Page, side: BoardSide) =>
  page.getByRole('complementary', { name: `Edit ${side.toLowerCase()}`, exact: true });
/** The trigger mode dropdown of a side's open pane: its text is the picked mode. */
export const paneMode = (page: Page, side: BoardSide) => paneSelect(sidePane(page, side), 'Trigger mode');
export const paneInterval = (page: Page, side: BoardSide) =>
  sidePane(page, side).getByRole('combobox', { name: 'Check every', exact: true });
export const isProjectPatch = (r: { url(): string; request(): { method(): string } }) =>
  r.request().method() === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(new URL(r.url()).pathname);

/** Opens the Edit pane of a side that has a choice. */
export async function openSidePane(page: Page, side: BoardSide): Promise<Locator> {
  await sideBlock(page, side)
    .getByRole('button', { name: `Edit ${side.toLowerCase()}`, exact: true })
    .click();
  await expect(sidePane(page, side)).toBeVisible();
  return sidePane(page, side);
}

/** Presses the pane's one Save and returns the answer to its PATCH. */
export async function saveSidePane(page: Page, side: BoardSide) {
  const answered = page.waitForResponse(isProjectPatch);
  await sidePane(page, side)
    .getByRole('button', { name: `Save ${side.toLowerCase()}`, exact: true })
    .click();
  return answered;
}

/** The Edit agent pane of one agent, opened by its address (`?agent=<id>`) once the model picker has its whole list. */
export async function openAgentPane(page: Page, handle: string, projectId: string, agentId: string) {
  await page.goto(`${connectionsUrl(handle, projectId)}?edit=${agentId}`);
  await expect(agentPane(page)).toBeVisible();
  await expect(modelSelect(page).locator('option')).toHaveText(['opus', 'sonnet', 'haiku', 'Other model…']);
}

/** The Connections page of a project: one list of its agents, repositories and boards. */
export const connectionsUrl = (handle: string, projectId: string) => `/o/${handle}/p/${projectId}/desk/connections`;

/** Opens Connections and waits for its heading and the list. */
export async function openConnections(page: Page, handle: string, projectId: string, search = ''): Promise<void> {
  await page.goto(`${connectionsUrl(handle, projectId)}${search}`);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1, exact: true })).toBeVisible({
    timeout: 30_000,
  });
}

/** The list of connectors on the Connections page. */
export const connectorsList = (page: Page) => page.getByRole('region', { name: 'Connectors list' });

/** The pane beside the list (the Add connector choices, or one connector's form). */
export const connectorPane = (page: Page) => page.getByRole('complementary');

/** Presses "Add connector" on an opened Connections page and waits for the choices. */
export async function openAddConnector(page: Page): Promise<Locator> {
  await page.getByRole('button', { name: 'Add connector', exact: true }).click();
  const choices = connectorPane(page);
  await expect(choices.getByRole('heading', { name: 'Add connector', level: 2, exact: true })).toBeVisible();
  return choices;
}

export async function readAgent(page: Page, projectId: string): Promise<AgentDto> {
  return AgentDto.parse(await ok(await page.request.get(`/api/projects/${projectId}/agent`), 200, 'agent'));
}

/** Given: a new agent configuration through the agents API (the route the Add agent pane uses). Returns it. */
export async function createAgent(
  request: APIRequestContext,
  handle: string,
  projectId: string,
  body: CreateAgentRequest,
): Promise<AgentDto> {
  return AgentDto.parse(
    await ok(await request.post(`/api/projects/${projectId}/agents`, { data: body }), 201, `create agent (${handle})`),
  );
}

/** Given: the agent becomes the project's default. */
export async function setDefaultAgent(request: APIRequestContext, handle: string, agentId: string): Promise<AgentDto> {
  return AgentDto.parse(
    await ok(await request.post(`/api/agents/${agentId}/default`), 200, `set default agent (${handle})`),
  );
}

/** Deletes an agent and returns the HTTP status (204 when it went, 409 when a rule or a run holds it). */
export async function deleteAgent(request: APIRequestContext, handle: string, agentId: string): Promise<number> {
  const res = await request.delete(`/api/agents/${agentId}`);
  expect([204, 404, 409], `delete agent (${handle}): ${res.status()} ${await res.text()}`).toContain(res.status());
  return res.status();
}

/** Given: a skill rule that names the agent (and `model` when given), through the rules API. Returns the rule. */
export async function ruleWithAgent(
  request: APIRequestContext,
  handle: string,
  projectId: string,
  body: {
    command: string;
    agentId?: string;
    model?: string | null;
    target?: Extract<RuleDto['trigger'], { type: 'command' }>['target'];
  },
): Promise<RuleDto> {
  const { items } = pageOf(RuleDto).parse(
    await ok(await request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
  );
  const skillName = items.find((r) => r.skillName !== null)?.skillName;
  expect(skillName, `a skill rule from the setup to borrow its skill (${handle})`).toBeTruthy();
  const { command, target, ...rest } = body;
  return RuleDto.parse(
    await ok(
      await request.post(`/api/projects/${projectId}/rules`, {
        data: {
          kind: 'skill',
          trigger: { type: 'command', command, labelFilter: [], target: target ?? 'issue' },
          enabled: true,
          skillName,
          model: null,
          ...rest,
        },
      }),
      201,
      'create rule',
    ),
  );
}

/** Given: the default agent's default model. */
export async function setDefaultModel(page: Page, projectId: string, model: string) {
  const agent = await readAgent(page, projectId);
  await ok(await page.request.patch(`/api/agents/${agent.id}`, { data: { model } }), 200, 'set default model');
}

/** Given: the project's automatic-resume limit (the Limits tab's field). 0 pins the "off" behaviour. */
export async function setAutoResumeMax(page: Page, projectId: string, value: number): Promise<void> {
  // The limit belongs to the project (the Limits tab saves it the same way).
  await ok(
    await page.request.patch(`/api/projects/${projectId}`, { data: { autoResumeMax: value } }),
    200,
    'set auto resume max',
  );
}

/** Given: a saved API address and a credential for it, through the agent API (the same route the screen uses). */
export async function setAddressAndCredential(page: Page, agentId: string, baseUrl: string) {
  await ok(
    await page.request.put(`/api/agents/${agentId}/credential`, {
      data: { type: 'oauth_token', value: newTokenValue(), baseUrl },
    }),
    200,
    'set address and credential',
  );
}

export const isAgentPut = (r: { url(): string; request(): { method(): string } }) =>
  /\/api\/agents\/[^/]+$/.test(new URL(r.url()).pathname) && r.request().method() === 'PATCH';
export const isCredentialPut = (r: { url(): string; request(): { method(): string } }) =>
  /\/api\/agents\/[^/]+\/credential$/.test(new URL(r.url()).pathname) && r.request().method() === 'PUT';

/** Opens the "More actions" menu of a platform org header and picks the item (status action or link). */
export async function chooseAction(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name }).click();
}

/** The side menu by its landmark name: the organization, project and platform menus and the wizard's stepper. */
const SIDE_MENU_NAME = /^(Organization menu|Project menu|Platform menu|Setup progress)$/;

/**
 * Opens the side menu and returns it: presses "Open menu" below 1024 px, or "Expand menu" when the menu is collapsed,
 * and gives back the visible side `navigation`.
 */
export async function openSideMenu(page: Page): Promise<Locator> {
  const open = page.getByRole('button', { name: 'Open menu' });
  const expand = page.getByRole('button', { name: 'Expand menu' });
  if (await open.isVisible()) await open.click();
  else if (await expand.isVisible()) await expand.click();
  return page.getByRole('navigation', { name: SIDE_MENU_NAME });
}

/** The page header of a run page (inside main): "Run N", the status, the ticket and the run actions. The top bar is `getByRole('banner')`. */
export function runHeader(page: Page): Locator {
  return page.getByRole('main').getByRole('heading', { level: 1 }).locator('xpath=ancestor::header[1]');
}

// ---- Connections and mixed-provider projects: the `fake` (code and board) and `fake-board` (board only) plugins ----

export const FAKE_BOARD_SITE = 'https://fake-board.example.test';

/** The external id the `fake-board` plugin gives the connection made with this site and email (what the dev revoke and restore routes take). */
export function fakeBoardExternalId(site: string, email: string): string {
  return `fake-board-${createHash('sha1').update(`${site}\n${email}`).digest('hex').slice(0, 8)}`;
}

/**
 * On the fake provider's consent page (where a redirect connect lands): continues as account `account` and waits for the
 * return to Connections. The plugin starts every redirect on account 1; another number is set on the page's address.
 */
export async function finishFakeAuthorize(page: Page, account = 1): Promise<void> {
  await page.waitForURL(/\/dev\/fake\/authorize\?/);
  const url = new URL(page.url());
  url.searchParams.set('account', String(account));
  await page.goto(url.toString());
  await page.getByRole('button', { name: `Continue as account ${account}`, exact: true }).click();
  await page.waitForURL(/\/desk\/connections/);
}

/** The connections of project `projectId` as the signed-in `page` sees them. */
export async function listConnections(page: Page, projectId: string): Promise<ConnectionDto[]> {
  return z
    .array(ConnectionDto)
    .parse(await ok(await page.request.get(`/api/projects/${projectId}/connections`), 200, 'connections'));
}

/**
 * Connects `fake` to project `projectId` the way `method` says, as the admin `page` is signed in as: `app` and `person` go through the fake
 * consent page as account `account` (its connection is "Fake account <n>"), `token` pastes a token. Returns the connection.
 */
export async function connectFake(
  page: Page,
  projectId: string,
  method: 'app' | 'token' | 'person',
  account = 1,
): Promise<ConnectionDto> {
  if (method === 'token') {
    const res = await page.request.post(`/api/projects/${projectId}/connections`, {
      data: { provider: 'fake', method, fields: { token: `fake-secret-${randomBytes(6).toString('hex')}` } },
    });
    const text = await res.text();
    expect([200, 201], `connect fake by token: ${res.status()} ${text}`).toContain(res.status());
    return ConnectionDto.parse(JSON.parse(text));
  }
  const start = ConnectStartResponse.parse(
    await ok(
      await page.request.post(`/api/projects/${projectId}/connection-requests`, {
        // The fake app method asks for an App ID and a private key before it starts (its manifest setup fields).
        data: {
          provider: 'fake',
          method,
          ...(method === 'app' ? { setup: { appId: '1', privateKey: 'fake-private-key' } } : {}),
        },
      }),
      201,
      `start fake ${method}`,
    ),
  );
  await page.goto(start.url);
  await finishFakeAuthorize(page, account);
  const made = (await listConnections(page, projectId)).find(
    (c) => c.provider === 'fake' && c.accountName === `Fake account ${account}`,
  );
  if (!made) throw new Error(`no "Fake account ${account}" connection after the ${method} connect`);
  return made;
}

/** Connects `fake-board` to project `projectId` with its one form (`site`, `email`, `apiKey`; defaults are made up), as the admin `page` is. */
export async function connectFakeBoard(
  page: Page,
  projectId: string,
  fields: Partial<Record<'site' | 'email' | 'apiKey' | 'apiSecret', string>> = {},
): Promise<ConnectionDto> {
  const form = {
    site: FAKE_BOARD_SITE,
    email: `e2e-${randomBytes(4).toString('hex')}@board.test`,
    apiKey: `fake-secret-${randomBytes(6).toString('hex')}`,
    apiSecret: `fake-secret-${randomBytes(6).toString('hex')}`,
    ...fields,
  };
  const res = await page.request.post(`/api/projects/${projectId}/connections`, {
    data: { provider: 'fake-board', method: 'key', fields: form },
  });
  const text = await res.text();
  expect([200, 201], `connect fake-board: ${res.status()} ${text}`).toContain(res.status());
  return ConnectionDto.parse(JSON.parse(text));
}

/** The connection's credential is rejected at the fake provider from now on (the stack's dev route, exactly 204). */
export async function revokeConnection(page: Page, externalId: string): Promise<void> {
  await ok(
    await page.request.post(`/dev/fake/connections/${encodeURIComponent(externalId)}/revoke`),
    204,
    'revoke fake connection',
  );
}

/** The connection's credential is accepted again at the fake provider (the stack's dev route, exactly 204). */
export async function restoreConnection(page: Page, externalId: string): Promise<void> {
  await ok(
    await page.request.post(`/dev/fake/connections/${encodeURIComponent(externalId)}/restore`),
    204,
    'restore fake connection',
  );
}

/**
 * A project of the org `page` is an admin of, made bare, then connected to `fake` (its own connection) with repository
 * `repo` on it and, when `board` is given, a `fake-board` connection with that board; else the `fake` connection is the
 * board too, at the repository path. Returns the project and its code and board connections (one when `fake` serves both).
 */
export async function createProjectWith(
  page: Page,
  opts: ProjectModes &
    NetworkOption & {
      /** How the project connects `fake` (code, and the board too unless `board` is given); defaults to `app`, account 1. */
      connect?: { method?: 'app' | 'token' | 'person'; account?: number };
      repo: string;
      /** A `fake-board` connection for the board at `path` (one of the `dev/demo*` paths); its form fields default to made-up values. */
      board?: { path: string; fields?: Partial<Record<'site' | 'email' | 'apiKey', string>> };
    },
): Promise<{ projectId: string; code: ConnectionDto; board: ConnectionDto; boardHookId: string | null }> {
  // A side left out is Polling (the API default); a webhook delivery needs its side saved Webhook here. Without a `board`
  // the one `fake` connection serves both sides, and `triggerMode` alone is then the mode of both.
  // A `fake-board` board cannot be saved as Webhook before its managed webhook exists (BR-11: the API answers
  // webhook_not_configured), so that side is created on Polling, gets its hook, then moves to Webhook.
  const hookFirst = opts.board !== undefined && opts.triggerMode === 'webhook';
  const modes =
    !opts.board && opts.triggerMode && !opts.codeTriggerMode ? { ...opts, codeTriggerMode: opts.triggerMode } : opts;
  const { triggerMode: wantedBoardMode, ...rest } = modes;
  const { projectId } = await createBareProject(page, hookFirst ? rest : modes);
  const code = await connectFake(page, projectId, opts.connect?.method ?? 'app', opts.connect?.account ?? 1);
  // The connection that serves the board: the `fake-board` one when asked for, else the `fake` one serves both.
  const board = opts.board ? await connectFakeBoard(page, projectId, opts.board.fields) : code;
  // A `fake` connection takes Webhook once its webhook is configured; do it when a side it serves is saved as Webhook.
  if (opts.codeTriggerMode === 'webhook' || (!opts.board && opts.triggerMode === 'webhook')) {
    await configureFakeWebhook(page.request, projectId, code);
  }
  await setProjectSides(page, projectId, {
    repository: { connection: code, path: opts.repo },
    board: { connection: board, path: opts.board?.path ?? opts.repo },
  });
  let boardHookId: string | null = null;
  if (hookFirst) {
    boardHookId = await createManagedWebhook(page, projectId, board);
    await ok(
      await page.request.patch(`/api/projects/${projectId}`, { data: { triggerMode: wantedBoardMode } }),
      200,
      'set the board to Webhook',
    );
  }
  return { projectId, code, board, boardHookId };
}

/**
 * Configures the webhook of a project's `fake` connection (`PUT .../webhook-configuration` with a secret). A side can be
 * saved as Webhook only on a connection whose webhook is configured (BR-11: the API answers webhook_not_configured).
 */
export async function configureFakeWebhook(
  api: APIRequestContext,
  projectId: string,
  connection: { id: string },
  headers?: Record<string, string>,
): Promise<void> {
  await ok(
    await api.put(`/api/projects/${projectId}/connections/${connection.id}/webhook-configuration`, {
      data: { secret: `e2e-webhook-secret-${randomBytes(8).toString('hex')}` },
      ...(headers ? { headers } : {}),
    }),
    200,
    'configure the webhook of the connection',
  );
}

/** Creates the managed webhook of a project's board connection through the API (`POST /api/projects/:id/webhooks`); returns its id. */
export async function createManagedWebhook(
  page: Pick<Page, 'request'>,
  projectId: string,
  connection: { id: string },
): Promise<string> {
  const res = await page.request.post(`/api/projects/${projectId}/webhooks`, { data: { connectionId: connection.id } });
  const dto = WebhookConfigurationDto.parse(await ok(res, 201, 'create the managed webhook'));
  const id = dto.managed?.webhooks[0]?.id;
  expect(id, 'the managed webhook was created').toBeTruthy();
  return id ?? '';
}

/** Opens a connection's webhook settings through the API (`GET .../webhook-configuration`): the read finds a hook gone at the provider and corrects the flag. */
export async function readWebhookConfiguration(
  page: Pick<Page, 'request'>,
  projectId: string,
  connection: { id: string },
): Promise<WebhookConfigurationDto> {
  return WebhookConfigurationDto.parse(
    await ok(
      await page.request.get(`/api/projects/${projectId}/connections/${connection.id}/webhook-configuration`),
      200,
      'read the webhook configuration',
    ),
  );
}

/** Deletes a managed webhook at the fake provider, as if someone removed it there (the stack's dev route, exactly 204). */
export async function deleteFakeManagedHook(
  page: Pick<Page, 'request'>,
  externalId: string,
  hookId: string,
): Promise<void> {
  await ok(
    await page.request.delete(
      `/dev/fake/connections/${encodeURIComponent(externalId)}/managed-hooks/${encodeURIComponent(hookId)}`,
    ),
    204,
    'delete the managed webhook at the fake provider',
  );
}

/** The settings a project is created with: its name and the trigger modes of its two sections. */
export type ProjectModes = Pick<
  CreateProjectRequest,
  'name' | 'triggerMode' | 'pollIntervalSeconds' | 'codeTriggerMode' | 'codePollIntervalSeconds'
>;

/** A project with no connections, repository or board, as the wizard's first step makes it (`POST /api/projects`). */
export async function createBareProject(
  page: Page,
  opts: ProjectModes & NetworkOption = {},
): Promise<{ projectId: string }> {
  const { network = FULL_NETWORK } = opts;
  const project = ProjectDto.parse(
    await ok(
      await page.request.post('/api/projects', {
        data: {
          ...(opts.name ? { name: opts.name } : {}),
          ...(opts.triggerMode ? { triggerMode: opts.triggerMode } : {}),
          ...(opts.pollIntervalSeconds ? { pollIntervalSeconds: opts.pollIntervalSeconds } : {}),
          ...(opts.codeTriggerMode ? { codeTriggerMode: opts.codeTriggerMode } : {}),
          ...(opts.codePollIntervalSeconds ? { codePollIntervalSeconds: opts.codePollIntervalSeconds } : {}),
        },
      }),
      201,
      'create project',
    ),
  );
  if (network !== 'default') await setRunnerNetwork(page.request, project.id, network);
  return { projectId: project.id };
}

/** Sets the repository and the board of a project from connections it already has (`PATCH /api/projects/:id`). */
export async function setProjectSides(
  page: Pick<Page, 'request'>,
  projectId: string,
  sides: {
    repository?: { connection: { id: string }; path: string };
    board?: { connection: { id: string }; path: string };
  },
): Promise<void> {
  const side = (s: { connection: { id: string }; path: string }) => ({ connectionId: s.connection.id, path: s.path });
  await ok(
    await page.request.patch(`/api/projects/${projectId}`, {
      data: {
        ...(sides.repository ? { repository: side(sides.repository) } : {}),
        ...(sides.board ? { board: side(sides.board) } : {}),
      },
    }),
    200,
    'set the repository and the board',
  );
}

/** Scripts what the fake provider answers to the next webhook registration of the connection (the stack's dev route, exactly 204). */
export async function scriptWebhookOutcome(
  page: Page,
  externalId: string,
  outcome: string,
  path?: string,
): Promise<void> {
  await ok(
    await page.request.post(`/dev/fake/connections/${encodeURIComponent(externalId)}/webhook-outcome`, {
      data: { outcome, ...(path === undefined ? {} : { path }) },
    }),
    204,
    'script webhook outcome',
  );
}

const FakeHooks = z.array(z.object({ path: z.string(), url: z.string() }));

/** The hooks the fake provider holds for the connection, one entry per registered target (the stack's dev route). */
export async function fakeHooks(page: Page, externalId: string): Promise<{ path: string; url: string }[]> {
  const res = await page.request.get(`/dev/fake/hooks?externalId=${encodeURIComponent(externalId)}`);
  return FakeHooks.parse(await ok(res, 200, 'fake hooks'));
}

/** What a local spec waits for on a side: a hook that works (`registered`, `not_applicable`) or one that does not. */
type SideRegistration = 'registered' | 'not_applicable' | 'skipped' | 'failed' | 'pending';

/** Waits until the project's side shows the webhook ready (or not) on `GET /api/projects/:id/connection`. */
export async function waitForSideRegistration(
  page: Page,
  projectId: string,
  side: 'board' | 'code',
  status: SideRegistration,
): Promise<void> {
  const ready = status === 'registered' || status === 'not_applicable';
  await expect
    .poll(
      async () => {
        const res = await page.request.get(`/api/projects/${projectId}/connection`);
        const dto = ProjectConnectionDto.parse(await ok(res, 200, 'project connection'));
        // `code` is null when one side covers both: the board side is then the answer for either.
        return (side === 'code' && dto.code ? dto.code.webhookReady : dto.webhookReady).ready;
      },
      { message: `${side} side webhook of ${projectId} is ${ready ? 'ready' : 'not ready'}`, timeout: 30_000 },
    )
    .toBe(ready);
}

/** An issue on the fake-board board at `boardPath`, shown as `FB-<n>`; returns that ref. */
export async function addFakeBoardTicket(page: Page, boardPath: string): Promise<string> {
  const number = randomInt(100_000, 1_000_000_000);
  await ok(
    await page.request.post('/dev/fake/tickets', {
      data: {
        repoPath: boardPath,
        number,
        kind: 'issue',
        title: `e2e board ticket ${number}`,
        labels: ['user-story'],
        refStyle: 'key',
      },
    }),
    201,
    'fake board ticket',
  );
  return `FB-${number}`;
}

/** A comment on a fake-board ticket of the project's board, delivered by `deliver`; `author` is the comment's account. */
export async function commentOnFakeBoard(
  page: Page,
  opts: {
    projectId: string;
    ticketRef: string;
    body: string;
    author: string;
    /** The author's provider user id: a command comment starts a run only from a provider user mapped to a person. */
    authorId?: string;
    deliver: 'webhook' | 'poll';
  },
): Promise<z.infer<typeof CommentResult>> {
  const project = ProjectDto.parse(await ok(await page.request.get(`/api/projects/${opts.projectId}`), 200, 'project'));
  return CommentResult.parse(
    await ok(
      await page.request.post('/dev/fake/comments', {
        data: {
          provider: 'fake-board',
          repoPath: project.boardPath,
          ticketRef: opts.ticketRef,
          body: opts.body,
          author: opts.author,
          ...(opts.authorId === undefined ? {} : { authorId: opts.authorId }),
          deliver: opts.deliver,
          projectId: opts.projectId,
        },
      }),
      201,
      'fake board comment',
    ),
  );
}

/** A provider's display name, as the screens show it. */
export async function providerNameOf(page: Page, provider: string): Promise<string> {
  const all = z.array(ProviderDto).parse(await ok(await page.request.get('/api/providers'), 200, 'providers'));
  const found = all.find((p) => p.id === provider);
  expect(found, `provider ${provider} is installed`).toBeTruthy();
  return found?.displayName ?? provider;
}

/** Lines of the fake pod's log of a setup test ([] when none yet). */
export async function setupTestLogLines(setupTestId: string): Promise<string[]> {
  const log = await readFile(`${FAKE_STATE_DIR}/kube/setup-test-${setupTestId}/log`, 'utf8').catch(() => '');
  return log === '' ? [] : log.split('\n');
}

/** Port of the dev fake code host and fake board over HTTPS on loopback (`FAKE_HOSTS_PORT`; `/scm/` and `/board/`). */
export const FAKE_HOSTS_PORT = process.env['FAKE_HOSTS_PORT'] ?? '3443';
/** Port of the dev Gateway host over HTTPS on loopback (`FAKE_GATEWAY_HOST_PORT`). */
export const FAKE_GATEWAY_HOST_PORT = process.env['FAKE_GATEWAY_HOST_PORT'] ?? '3444';
/** The one value the dev Gateway host accepts in `Authorization` (the same literal as `plugins/fake-scm/src/dev.ts`). */
export const FAKE_GATEWAY_SECRET_VALUE = 'test-token-not-real-gateway';
/** What the broker puts in a pod where a real value belongs, after any prefix. */
export const PLACEHOLDER_RE = /agentdesk-placeholder-[0-9a-f]{32}$/;

export const fakeHostsUrl = (path: string): string => `https://localhost:${FAKE_HOSTS_PORT}${path}`;
export const fakeGatewayHostUrl = (path: string): string => `https://localhost:${FAKE_GATEWAY_HOST_PORT}${path}`;

/** One request the fake pod makes through the broker (`--fake-broker-calls`). */
export interface BrokerCallSpec {
  name: string;
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
  /** The pod pads `body` with spaces to this length before it sends it. */
  padTo?: number;
  /** Calls of one list with the same `session` go in order over one TLS connection. */
  session?: string;
  /** Over HTTP/2, on a connection of its own, with no total time limit. */
  h2?: boolean;
  /** How long an HTTP/1.1 call waits without data before it gives up (default 5 s). */
  waitMs?: number;
}

const encodeBrokerCalls = (calls: BrokerCallSpec[]): string => Buffer.from(JSON.stringify(calls)).toString('base64');

/** The prompt flag that makes the fake pod send `calls` at its start (put it in the trigger comment). */
export const brokerCallsFlag = (calls: BrokerCallSpec[]): string => `--fake-broker-calls=${encodeBrokerCalls(calls)}`;

/** Which fake pod: a run's or a setup test's. */
export type PodKind = 'run' | 'setup-test';

/** Queues `calls` for a running fake pod: it reads the `broker-calls` file once, then removes it. */
export async function addBrokerCalls(id: string, calls: BrokerCallSpec[], kind: PodKind = 'run'): Promise<void> {
  const podDir = `${FAKE_STATE_DIR}/kube/${kind}-${id}`;
  await mkdir(podDir, { recursive: true });
  // Written aside and renamed in, so the pod never reads half a list.
  const tmp = `${podDir}/broker-calls.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, encodeBrokerCalls(calls));
  await rename(tmp, `${podDir}/broker-calls`);
}

export interface BrokerCallResult {
  name: string;
  /** The HTTP status the call got, or `error` when the request itself failed. */
  status: number | 'error';
  /** The answer body (or the error text), decoded. */
  body: string;
}

/** The `agentdesk: broker-call <name> <status|error> <b64 body>` lines of a pod's log, parsed. */
export async function brokerCalls(id: string, kind: PodKind = 'run'): Promise<BrokerCallResult[]> {
  const out: BrokerCallResult[] = [];
  for (const line of await (kind === 'run' ? podLogLines(id) : setupTestLogLines(id))) {
    const m = /^agentdesk: broker-call (\S+) (\d+|error) ?(\S*)$/.exec(line);
    if (!m) continue;
    out.push({
      name: m[1] ?? '',
      status: m[2] === 'error' ? 'error' : Number(m[2]),
      body: Buffer.from(m[3] ?? '', 'base64').toString('utf8'),
    });
  }
  return out;
}

const BrokerLogSchema = z.object({
  broker: z.object({
    subjectId: z.string().optional(),
    host: z.string().optional(),
    method: z.string().optional(),
    route: z.number().optional(),
    status: z.number().optional(),
    unmatched: z.enum(['path', 'method', 'route']).optional(),
  }),
});
export type BrokerLogLine = z.infer<typeof BrokerLogSchema>['broker'];

/** The broker's line in one line of a service log (the devbox log prefixes each with its process), or null. */
function parseBrokerLine(text: string): BrokerLogLine | null {
  const at = text.indexOf('{"broker":');
  if (at < 0) return null;
  try {
    const parsed = BrokerLogSchema.safeParse(JSON.parse(text.slice(at, text.lastIndexOf('}') + 1)));
    return parsed.success ? parsed.data.broker : null;
  } catch {
    return null;
  }
}

/** The broker's log lines of one run or setup test. Throws, naming the paths it tried, when no broker log exists. */
export async function brokerLogOf(subjectId: string): Promise<BrokerLogLine[]> {
  const root = fileURLToPath(new URL('../../../../', import.meta.url));
  const stackDir = process.env['RUNNER_STACK_DIR'] || '.agentdesk/runner-stack';
  // scripts/runner-stack.sh writes one log per service; the devbox stack writes all of them to compose.log.
  const paths = [resolve(root, stackDir, 'logs/broker.log'), resolve(root, '.devbox/compose.log')];
  const texts = await Promise.all(paths.map((path) => readFile(path, 'utf8').catch(() => null)));
  const found = texts.filter((text) => text !== null);
  if (found.length === 0) throw new Error(`no broker log: tried ${paths.join(' and ')}`);
  return found
    .flatMap((text) => text.split('\n'))
    .flatMap((text) => {
      const line = parseBrokerLine(text);
      return line !== null && line.subjectId === subjectId ? [line] : [];
    });
}

/** The first 12 hex of sha256(value) the fake pod logged for env variable `name` (null when it logged none). */
export async function envHash(runId: string, name: string): Promise<string | null> {
  const prefix = `agentdesk: env ${name} `;
  const line = (await podLogLines(runId)).find((l) => l.startsWith(prefix));
  return line === undefined ? null : line.slice(prefix.length);
}

/**
 * The raw value of env variable `name` the fake pod printed because the run's prompt held `--fake-echo-env=<name>`:
 * the first plain log line after the variable's hash line (null when there is none yet).
 */
export async function echoEnv(runId: string, name: string): Promise<string | null> {
  const lines = await podLogLines(runId);
  const at = lines.findIndex((l) => l.startsWith(`agentdesk: env ${name} `));
  if (at < 0) return null;
  return lines.slice(at + 1).find((l) => l !== '' && !l.startsWith('agentdesk: ')) ?? null;
}

/** The branches a pod pushed to repository `repo` of the dev fake code host, oldest first. */
export async function fakePushedBranches(page: Page, repo: string): Promise<string[]> {
  const res = await page.request.get(`/dev/fake/pushed-branches?repoPath=${encodeURIComponent(repo)}`);
  return z.array(z.string()).parse(await ok(res, 200, 'pushed branches'));
}

/** The comments posted on one card or ticket (by the desk or by a pod through the dev fake board), oldest first. */
export async function fakeCardComments(
  page: Page,
  card: { repoPath: string; ticketRef: string },
): Promise<{ ticketRef: string; body: string }[]> {
  const query = `repoPath=${encodeURIComponent(card.repoPath)}&ticketRef=${encodeURIComponent(card.ticketRef)}`;
  const res = await page.request.get(`/dev/fake/posted-comments?${query}`);
  return z.array(z.object({ ticketRef: z.string(), body: z.string() })).parse(await ok(res, 200, 'card comments'));
}

/**
 * What the real runner prints after a push (`agentdesk: pushed <b64 JSON list of branches>`, ADR 0108). The fake pod
 * makes its pushes through the broker but prints no such line, so a spec that needs the run to learn of the change
 * request appends it, as the runner would.
 */
export async function reportPushedBranches(runId: string, branches: string[]): Promise<void> {
  const body = Buffer.from(JSON.stringify(branches)).toString('base64');
  await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `agentdesk: pushed ${body}\n`);
}

/**
 * A change request on `branch` that did not go through the broker, by default opened by another account. Written to the
 * fake code host's own file, as a person opening it on the host would. Returns its id.
 */
export async function addOthersChangeRequest(
  repoPath: string,
  sourceBranch: string,
  author = 'someone-else',
): Promise<string> {
  const file = `${FAKE_STATE_DIR}/change-requests.jsonl`;
  const text = await readFile(file, 'utf8').catch(() => '');
  const id = String(text.split('\n').filter((l) => l.trim() !== '').length + 1);
  const row = {
    id,
    repoPath,
    sourceBranch,
    targetBranch: 'main',
    title: 'Someone else opened this',
    message: '',
    author,
    createdAt: new Date().toISOString(),
  };
  await appendFile(file, `${JSON.stringify(row)}\n`);
  return id;
}

/** The change requests opened on repository `repo` of the dev fake code host (its `change-requests.jsonl`), oldest first. */
export async function fakeChangeRequests(
  repo: string,
): Promise<{ sourceBranch: string; targetBranch: string; title: string; message: string }[]> {
  const text = await readFile(`${FAKE_STATE_DIR}/change-requests.jsonl`, 'utf8').catch(() => '');
  const Row = z.object({
    repoPath: z.string(),
    sourceBranch: z.string(),
    targetBranch: z.string(),
    title: z.string(),
    message: z.string(),
  });
  return text
    .split('\n')
    .filter((l) => l.trim() !== '')
    .flatMap((l) => {
      const row = Row.safeParse(JSON.parse(l));
      return row.success && row.data.repoPath === repo ? [row.data] : [];
    });
}

/** A card of the Limits page: the saved values as text. */
export const limitsCard = (page: Page, name: 'New runs' | 'Live runs' | 'Saved sessions') =>
  page.getByRole('region', { name, exact: true });

/** Opens one card's Edit pane on the Limits page. */
export async function editLimits(page: Page, card: 'new runs' | 'live runs' | 'saved sessions'): Promise<void> {
  await page.getByRole('button', { name: `Edit ${card}`, exact: true }).click();
  await expect(page.getByRole('complementary', { name: `Edit ${card}`, exact: true })).toBeVisible();
}

/** Types the idle time, in seconds, into the open Live runs pane. */
export async function fillIdleSeconds(page: Page, value: string): Promise<void> {
  await page.getByLabel('Pause after no activity unit', { exact: true }).selectOption('seconds');
  await page.getByLabel('Pause after no activity', { exact: true }).fill(value);
}

/** Saves the open Limits pane and waits for the toast. */
export async function saveLimitsPane(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save limits' }).click();
  await expect(page.getByText('Limits saved').first()).toBeVisible();
}
