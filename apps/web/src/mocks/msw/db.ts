import type {
  AgentDto,
  AgentTestStatus,
  AuditEntryDto,
  ConnectionDto,
  IgnoredEventDto,
  InvitationDto,
  MemberDto,
  OrgChecklistDto,
  OrgStatus,
  ProjectMemberDto,
  ProjectConnectionDto,
  EnvEntryDto,
  SecretPolicyDto,
  PluginsDto,
  PrState,
  ProjectDto,
  RepoDto,
  RuleDto,
  RunDto,
  RunnerDto,
  RunEventDto,
  SetupScriptDto,
  SetupTestDto,
  SkillDto,
} from '@agentdesk/contracts';
import { invitationFixtures, memberFixtures } from '../dto/access';
import { auditEntryFixtures, otherProjectAuditFixtures, projectAuditFixtures } from '../dto/audit';
import { agentFixtures } from '../dto/agents';
import type { StoredTranscriptEntry } from '../dto/sessionRuns';
import type { AgentModelsScenario } from './agentModels';
import { connectionFixtures, connectionOrg, repoFixtures } from '../dto/connections';
import { runEventFixtures } from '../dto/events';
import { ids } from '../dto/ids';
import { checklistFixtures } from '../dto/invitations';
import { ignoredFixtures, projectConnectionFixtures, projectFixtures, projectOrg } from '../dto/projects';
import { projectMemberFixtures } from '../dto/projectMembers';
import { ruleFixtures } from '../dto/rules';
import { longNameRunnerFixture, runnerFixtures, runnerIds } from '../dto/runners';
import { projectResourceFixtures } from '../dto/resources';
import { runFixtures, type MockRun } from '../dto/runs';
import { prStateFixtures } from '../dto/prStates';
import type { PrStatesScenario } from './prStates';
import { environmentFixtures, pluginFixtures, setupScriptFixtures } from '../dto/setup';
import { skillFixtures } from '../dto/skills';

// In-memory store behind every MSW handler (Vitest, Storybook and `dev:mock`). Rows carry their org so handlers can
// scope by the session's active org the way RLS does on the server. Responses are parsed through the contract
// schemas, which strip the extra row fields.

export interface MockUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  /** Additional user field (GitHub login) the API adds to the better-auth user. */
  handle: string;
  /** Whether `me.access` reports the user as a platform admin. */
  platformAdmin: boolean;
  createdAt: string;
  updatedAt: string;
}

/** The role key of a membership that holds no role: the org lists it, and its routes answer 403. */
export const NO_ROLE = 'none';

/** A user's seat in an org: the built-in role key, and the projects it is limited to (none means the whole org). */
export interface MockMembership {
  userId: string;
  orgId: string;
  roleKey: string;
  projectIds?: string[];
  /** One role per project when a seat holds different roles on different projects; `projectIds` still says which projects it reaches. */
  projectRoles?: { projectId: string; roleKey: string }[];
}

/** An invitation row; `status` is the stored one (a pending row past `expiresAt` reads as expired). */
export type InvitationRow = InvitationDto & { orgId: string };

export interface MockOrg {
  id: string;
  name: string;
  slug: string;
  logo: string | null;
  metadata: string | null;
  createdAt: string;
  /** Absent means active. A suspended org refuses its members (handlers.ts); `setPlatformOrgStatus` keeps it in step. */
  status?: OrgStatus;
}

export interface MockAuth {
  signedIn: boolean;
  activeOrganizationId: string | null;
}

export type ProjectRow = Omit<ProjectDto, 'counts' | 'lastRunAt'> & { orgId: string };
/**
 * A connection of the mock org. With `projectId` it belongs to that project alone (made through the project routes);
 * without it, it is an older seed every project of the org can use.
 */
export type ConnectionRow = ConnectionDto & { orgId: string; projectId?: string };
/** Per-project trigger state; `projects.connection` shows the half that matches the project's trigger mode. */
export interface TriggerState {
  webhook: NonNullable<ProjectConnectionDto['webhook']>;
  polling: Omit<NonNullable<ProjectConnectionDto['polling']>, 'intervalSeconds'>;
}

/** What the tenant-admin scenarios bend (tenantAdminScenarios.ts): reads that change the data, slow and failing lists. */
export interface TenantAdminState {
  /** After the first members list is read, drop this member or make them a viewer (the "meanwhile" scenarios). */
  afterFirstMembersList?: { userId: string; change: 'remove' | 'viewer' };
  membersListReads: number;
  /** How long each list holds its answer, in ms. */
  delayMs: { members: number; audit: number };
  /** Requests still to answer 500 with a request id. */
  failuresLeft: { members: number; audit: number };
}

export const freshTenantAdmin = (): TenantAdminState => ({
  membersListReads: 0,
  delayMs: { members: 0, audit: 0 },
  failuresLeft: { members: 0, audit: 0 },
});

/** What the project-space scenarios bend (projectSpaceScenarios.ts): the people with a project role, each project's audit, and the delays and failures. */
export interface ProjectSpaceState {
  /** The people with a project role, by project id. */
  members: Record<string, ProjectMemberDto[]>;
  /** Each project's audit entries, newest first. */
  audit: Record<string, AuditEntryDto[]>;
  delayMs: { members: number; audit: number };
  /** Requests still to answer 500: the project members list, the project audit, the picker (`members.list` with excludeProject). */
  failuresLeft: { members: number; audit: number; picker: number };
  /** The "meanwhile" scenario that fires once, after a first read (counted by `listReads` and `pickerReads`): `roleRemoved` applies after the first project members list is read; `roleAdded` and `demoted` after the first Add-dialog picker read. */
  meanwhile?: 'roleRemoved' | 'roleAdded' | 'demoted';
  listReads: number;
  pickerReads: number;
  /** People who left the org: adding one is 422 and drops them from the roster. */
  goneUserIds: string[];
}

export const freshProjectSpace = (): ProjectSpaceState => ({
  members: structuredClone(projectMemberFixtures),
  audit: structuredClone({
    [ids.project.invoicerApi]: projectAuditFixtures,
    [ids.project.invoicerWeb]: otherProjectAuditFixtures,
  }),
  delayMs: { members: 0, audit: 0 },
  failuresLeft: { members: 0, audit: 0, picker: 0 },
  listReads: 0,
  pickerReads: 0,
  goneUserIds: [],
});

/** Faults the Runners specs bend one at a time (handlers.ts reads them): each makes its write fail until the store resets. */
export interface RunnerFaults {
  /** A duplicate (create with `sourceRunnerId`) fails after the name checks: 500, nothing created. */
  copyFails: boolean;
  /** Make default answers 500 with a problem title and changes nothing. */
  makeDefaultFails: boolean;
  /** The next runner update answers a 409 problem with no field pointer. */
  updateFails: boolean;
}

export interface MockState {
  auth: MockAuth;
  users: MockUser[];
  orgs: MockOrg[];
  memberships: MockMembership[];
  invitations: InvitationRow[];
  /** Each org's members with their assignments, as `members.list` returns them. */
  members: Record<string, MemberDto[]>;
  /** Each org's audit entries, newest first. */
  audit: Record<string, AuditEntryDto[]>;
  tenantAdmin: TenantAdminState;
  projectSpace: ProjectSpaceState;
  /** The first-run checklist each org's owners and admins see. */
  checklists: Record<string, OrgChecklistDto>;
  /** How long `set-active` holds its answer, for the slow org switch. */
  setActiveDelayMs: number;
  /** The next invitation create answers 500 once, then the flag clears. */
  failNextOrgInvitationCreate: boolean;
  connections: ConnectionRow[];
  repos: Record<string, RepoDto[]>;
  projects: ProjectRow[];
  triggers: Record<string, TriggerState>;
  ignored: Record<string, IgnoredEventDto[]>;
  agents: AgentDto[];
  /** Model-list scenario per agent id (scenarios.agentModels), and the agents that had a credential saved since. */
  agentModelScenarios: Record<string, AgentModelsScenario>;
  agentCredentialSaved: string[];
  /** What `agents.test` answers for an agent with a credential (agentScenarios.ts); undefined is ok. */
  agentTestScenario?: AgentTestStatus;
  /** Deleting the wizard's placeholder agent (the credential-less "Claude") answers 500 (swapDeleteFails). */
  failPlaceholderDelete?: boolean;
  /** Live PR states per project id and ticket number (`tickets.prStates`), and the scenario that bends the answer. */
  prStates: Record<string, Record<string, PrState>>;
  prStatesScenario?: PrStatesScenario;
  skills: Record<string, SkillDto[]>;
  /** When set, skill writes and deletes answer with a pending change request instead of a commit (a protected default branch). */
  skillReviewRequired?: boolean;
  /**
   * Skills an agent provider has no symlink for yet, and the link paths that are taken by something else, per provider.
   * An agent whose provider is absent has every shared skill linked.
   */
  skillLinkGaps?: Partial<Record<string, { missing: string[]; conflicts: string[] }>>;
  rules: RuleDto[];
  runs: MockRun[];
  runEvents: Record<string, RunEventDto[]>;
  /** Saved transcript entries per run id, oldest first. */
  runTranscripts: Record<string, StoredTranscriptEntry[]>;
  /** Saved setup script versions per project, oldest first. */
  setupScripts: Record<string, SetupScriptDto[]>;
  /** Setup tests (oldest first); like the DTO they never carry the script text. */
  setupTests: SetupTestDto[];
  setupTestEvents: Record<string, RunEventDto[]>;
  /** The plugins panel per project; a project without an entry has none. */
  plugins: Record<string, PluginsDto>;
  /**
   * Environment entries per project (variables and secrets together); a secret entry never holds a value. These are the
   * project's default runner's entries (the project routes act on it); the other runners' are in `runnerEnv`.
   */
  environment: Record<string, EnvEntryDto[]>;
  /** The runners of each project, by project id, as stored; env, script and test fields are worked out on read. */
  runners: Record<string, RunnerDto[]>;
  /** Environment entries of the runners that are not their project's default, by runner id. */
  runnerEnv: Record<string, EnvEntryDto[]>;
  /** Saved setup script versions of the runners that are not their project's default, oldest first, by runner id. */
  runnerScripts: Record<string, SetupScriptDto[]>;
  runnerFaults: RunnerFaults;
  /** The org's exposed-secrets rule by org id; an org without an entry is `allowed` with no audit fields. */
  secretPolicies: Record<string, SecretPolicyDto>;
}

const SIZE_MAX = projectResourceFixtures.ready;

/** As `derivedMaxConcurrentRuns`: the floor of the maximum over the size for each dimension, the lower one wins. */
export const concurrencyFor = (size: { cpuMillicores: number; memoryMiB: number }): number =>
  Math.max(
    0,
    Math.min(
      Math.floor(SIZE_MAX.cpu.maximum / size.cpuMillicores),
      Math.floor(SIZE_MAX.memory.maximum / size.memoryMiB),
    ),
  );

const SEED_AT = '2026-11-01T09:00:00.000Z';

/** Entries for a runner that has counts but no stored list: VAR_1.., SECRET_1.. (a secret never holds a value). */
function syntheticEnv(variables: number, secrets: number): EnvEntryDto[] {
  const entry = (name: string, kind: EnvEntryDto['kind']): EnvEntryDto => ({
    name,
    kind,
    value: kind === 'plain' ? 'value' : null,
    mode: kind === 'plain' ? null : 'exposed',
    gateway: null,
    updatedAt: SEED_AT,
    updatedBy: 'kim-hale',
  });
  return [
    ...Array.from({ length: variables }, (_, i) => entry(`VAR_${i + 1}`, 'plain')),
    ...Array.from({ length: secrets }, (_, i) => entry(`SECRET_${i + 1}`, 'secret')),
  ];
}

/** Versions 1..n of a script (the project's own text), the last one carrying the note. */
function syntheticScript(n: number, body: string): SetupScriptDto[] {
  return Array.from({ length: n }, (_, i) => ({
    version: i + 1,
    body,
    note: i + 1 === n ? 'Saved for this runner' : null,
    createdBy: 'kim-hale',
    createdAt: SEED_AT,
  }));
}

/**
 * The last setup tests of three runners: Large build passed on its current script, Nightly dependency check failed,
 * and the long-name runner passed on a script that has changed since. The Default runner and the others have none.
 */
function seedSetupTests(): SetupTestDto[] {
  const test = (n: number, runnerId: string, status: SetupTestDto['status'], matchesCurrentScript: boolean) => ({
    id: `a9400000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    projectId: ids.project.invoicerApi,
    runnerId,
    status,
    agent: null,
    scriptSha256: `${n}`.repeat(64),
    matchesCurrentScript,
    checkoutSha: null,
    plugins: { installed: [], skipped: [], failed: [] },
    exitCode: status === 'passed' ? 0 : 1,
    startedBy: 'kim-hale',
    createdAt: '2026-11-10T09:00:00.000Z',
    finishedAt: '2026-11-10T09:02:00.000Z',
    endedAt: '2026-11-10T09:02:00.000Z',
  });
  return [
    test(1, runnerIds.largeBuild, 'passed', true),
    test(2, runnerIds.nightly, 'failed', true),
    test(3, longNameRunnerFixture.id, 'passed', false),
  ];
}

/**
 * The runner store: invoicer-api gets the drawn runners (its default runner holds the project-level env and script);
 * every other project gets one Default runner that mirrors the project, as migration 0082 backfills it. The project
 * keeps `runnerSize` and `maxConcurrentRuns` in step with its default runner.
 */
function seedRunners(state: MockState): void {
  const bodyOfScript =
    setupScriptFixtures[ids.project.invoicerApi]?.at(-1)?.body ?? '#!/usr/bin/env bash\nset -euo pipefail\n';
  state.runners = {};
  state.runnerEnv = {};
  state.runnerScripts = {};
  for (const project of state.projects) {
    if (project.id === ids.project.invoicerApi) {
      const drawn = [...runnerFixtures, longNameRunnerFixture];
      state.runners[project.id] = structuredClone(drawn);
      for (const r of drawn) {
        if (r.isDefault) continue;
        state.runnerEnv[r.id] = syntheticEnv(r.variables, r.secrets);
        if (r.setupState.version !== null)
          state.runnerScripts[r.id] = syntheticScript(r.setupState.version, bodyOfScript);
      }
      state.setupTests.push(...seedSetupTests());
      const def = runnerFixtures.find((r) => r.isDefault);
      if (def?.size) {
        project.runnerSize = structuredClone(def.size);
        project.maxConcurrentRuns = concurrencyFor(def.size);
      }
      continue;
    }
    const size = project.runnerSize;
    state.runners[project.id] = [
      {
        id: `a9200000-0000-4000-8000-${String(100 + state.projects.indexOf(project)).padStart(12, '0')}`,
        projectId: project.id,
        name: 'Default',
        description: null,
        isDefault: true,
        size,
        effectiveSize: size ?? project.defaultRunnerSize,
        aboveMaximum: false,
        variables: 0,
        secrets: 0,
        exposedSecrets: 0,
        setupState: { version: null, lastTest: null },
        usage: { rules: state.rules.filter((r) => r.projectId === project.id).length, blockingRuns: 0 },
        // Seeded runners are from before the release.
        networkProfiles: {
          setup: { level: 'full', allowedRules: [], allowPackageManagers: true },
          agent: { level: 'full', allowedRules: [], allowPackageManagers: true },
        },
        networkAccess: { level: 'full', allowedRules: [], allowPackageManagers: true },
        createdAt: project.createdAt,
        updatedAt: project.createdAt,
      },
    ];
  }
}

const emptyPolling: TriggerState['polling'] = {
  lastCheckedAt: null,
  lastError: null,
  pausedReason: null,
  nextPollAt: null,
};

function triggerStateOf(dto: ProjectConnectionDto): TriggerState {
  const p = dto.polling ?? emptyPolling;
  return {
    webhook: dto.webhook ?? { lastEventAt: null, lastEventAction: null },
    polling: {
      lastCheckedAt: p.lastCheckedAt,
      lastError: p.lastError,
      pausedReason: p.pausedReason,
      nextPollAt: p.nextPollAt,
    },
  };
}

function orgOf(map: Record<string, string>, id: string): string {
  const org = map[id];
  if (!org) throw new Error(`fixture ${id} has no org`);
  return org;
}

/** An org nobody is a member of, which owns the slug `taken`. */
export const TAKEN_ORG_ID = 'b6000000-0000-4000-8000-000000000009';

export function seedState(): MockState {
  const created = '2026-09-01T09:00:00.000Z';
  const state: MockState = {
    auth: { signedIn: true, activeOrganizationId: ids.org.alice },
    users: [
      {
        id: ids.user.alice,
        name: 'Alice',
        email: 'alice@example.com',
        emailVerified: true,
        image: null,
        handle: 'alice',
        platformAdmin: false,
        createdAt: created,
        updatedAt: created,
      },
    ],
    orgs: [
      { id: ids.org.alice, name: 'Alice', slug: 'alice', logo: null, metadata: null, createdAt: created },
      { id: ids.org.acme, name: 'Acme', slug: 'acme', logo: null, metadata: null, createdAt: created },
      // Nobody here belongs to it: it only holds the slug `taken` (orgs.update answers 409 for it).
      { id: TAKEN_ORG_ID, name: 'Taken', slug: 'taken', logo: null, metadata: null, createdAt: created },
    ],
    memberships: [
      { userId: ids.user.alice, orgId: ids.org.alice, roleKey: 'owner' },
      { userId: ids.user.alice, orgId: ids.org.acme, roleKey: 'owner' },
    ],
    invitations: invitationFixtures.map((i) => ({ ...i, orgId: ids.org.alice })),
    members: { [ids.org.alice]: structuredClone(memberFixtures), [ids.org.acme]: structuredClone(memberFixtures) },
    audit: { [ids.org.alice]: auditEntryFixtures, [ids.org.acme]: [] },
    tenantAdmin: freshTenantAdmin(),
    projectSpace: freshProjectSpace(),
    checklists: {
      [ids.org.alice]: checklistFixtures.complete,
      [ids.org.acme]: checklistFixtures.complete,
    },
    setActiveDelayMs: 0,
    failNextOrgInvitationCreate: false,
    connections: connectionFixtures.map((c) => ({ ...c, orgId: orgOf(connectionOrg, c.id) })),
    repos: repoFixtures,
    // counts and lastRunAt ride along unused: handlers recompute them from the runs.
    projects: projectFixtures.map((p) => ({ ...p, orgId: orgOf(projectOrg, p.id) })),
    triggers: Object.fromEntries(
      Object.entries(projectConnectionFixtures).map(([id, dto]) => [id, triggerStateOf(dto)]),
    ),
    ignored: ignoredFixtures,
    agents: agentFixtures,
    agentModelScenarios: {},
    agentCredentialSaved: [],
    prStates: prStateFixtures,
    skills: skillFixtures,
    rules: ruleFixtures,
    runs: runFixtures,
    runEvents: runEventFixtures,
    runTranscripts: {},
    setupScripts: setupScriptFixtures,
    setupTests: [],
    setupTestEvents: {},
    plugins: pluginFixtures,
    environment: environmentFixtures,
    runners: {},
    runnerEnv: {},
    runnerScripts: {},
    runnerFaults: { copyFails: false, makeDefaultFails: false, updateFails: false },
    secretPolicies: {},
  };
  seedRunners(state);
  // Every test and page load mutates its own copy, never the fixtures.
  return structuredClone(state);
}

export const defaultTriggerState = (): TriggerState => ({
  webhook: { lastEventAt: null, lastEventAction: null },
  polling: { ...emptyPolling },
});

let state = seedState();
let log: { method: string; path: string }[] = [];
let counter = 0;
let requestCounter = 0;
const resetHooks: (() => void)[] = [];

export const mockDb = {
  get state(): MockState {
    return state;
  },
  /** Back to the seed: signed in as alice, active org alice, every fixture present, request log empty. */
  reset(): void {
    state = seedState();
    log = [];
    counter = 0;
    for (const hook of resetHooks) hook();
  },
  /** Adds runs (and their events) to the store, for the browser mock's extra fixtures. A reset drops them. */
  addRuns(runs: RunDto[], events: Record<string, RunEventDto[]>): void {
    state.runs.push(...structuredClone(runs));
    Object.assign(state.runEvents, structuredClone(events));
  },
  /** Adds saved transcripts by run id, for the browser mock's extra fixtures. A reset drops them. */
  addTranscripts(byRunId: Record<string, StoredTranscriptEntry[]>): void {
    Object.assign(state.runTranscripts, structuredClone(byRunId));
  },
  /** Runs `hook` on every reset (live.ts stops scripted runs and drops stream listeners). */
  onReset(hook: () => void): void {
    resetHooks.push(hook);
  },
  /** A deep copy of the whole store (tests assert secrets never land in it). */
  snapshot(): MockState {
    return structuredClone(state);
  },
  get auth(): MockAuth {
    return state.auth;
  },
  restoreAuth(auth: MockAuth): void {
    state.auth = { ...auth };
  },
  signIn(): void {
    state.auth.signedIn = true;
    state.auth.activeOrganizationId ??= ids.org.alice;
  },
  signOut(): void {
    state.auth.signedIn = false;
  },
  setActiveOrg(orgId: string | null): void {
    state.auth.activeOrganizationId = orgId;
  },
  /** The signed-in user, or null when signed out. */
  currentUser(): MockUser | null {
    return state.auth.signedIn ? (state.users[0] ?? null) : null;
  },
  orgsOf(userId: string): MockOrg[] {
    const mine = new Set(state.memberships.filter((m) => m.userId === userId).map((m) => m.orgId));
    return state.orgs.filter((o) => mine.has(o.id));
  },
  logRequest(method: string, path: string): void {
    log.push({ method, path });
  },
  /** How many requests hit `method path` (pathname, no query) since the last reset. */
  requests(method: string, path: string): number {
    return log.filter((r) => r.method === method && r.path === path).length;
  },
  /** A fresh UUID for created records. */
  nextId(): string {
    counter += 1;
    return ids.created(counter);
  },
  /** Opaque `x-request-id` values; unique across resets so ids in a test run never repeat. */
  nextRequestId(): string {
    requestCounter += 1;
    return `req-mock-${String(requestCounter).padStart(6, '0')}`;
  },
};

/** The store's type, for helpers that seed it (tenantAdminScenarios.ts). */
export type MockDb = typeof mockDb;
