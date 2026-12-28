import type {
  RuleDto,
  RunDto,
  RunnerNetworkAccess,
  RunnerNetworkProfiles,
  RunnerSize,
  SetupTestStatus,
} from '@agentdesk/contracts';
import { ruleFixtures } from '@/mocks/dto/rules';
import { projectFixtures } from '@/mocks/dto/projects';
import { environmentFixtures, setupScriptFixtures } from '@/mocks/dto/setup';
import { ids, MOCK_NOW } from '@/mocks/dto/ids';

// Runner DTO fixtures (Runners spec, Architecture > API). The contract does not exist yet: these local types follow
// the spec's `RunnerDto`, `RuleDto.runnerId/runnerName` and `RunDto.runner` until `packages/contracts` has them.

/** The raw setup fields `setupWarningOf` reads, per runner (`RunnerDto.setupState`). */
export interface RunnerSetupStateFixture {
  /** null: no script, or an empty one. */
  version: number | null;
  lastTest: {
    status: SetupTestStatus;
    exitCode: number | null;
    finishedAt: string | null;
    matchesCurrentScript: boolean;
  } | null;
}

/** `RunnerDto` as the spec defines it: counts only, no spawner names. */
export interface RunnerDtoFixture {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  /** null: the platform default size. */
  size: RunnerSize | null;
  effectiveSize: RunnerSize;
  aboveMaximum: boolean;
  variables: number;
  secrets: number;
  exposedSecrets: number;
  setupState: RunnerSetupStateFixture;
  /** `rules`: spawners whose runs start on it (the default runner also counts the ones on Project default). */
  usage: { rules: number; blockingRuns: number };
  networkProfiles: RunnerNetworkProfiles;
  /** @deprecated Equals the agent profile. */
  networkAccess: RunnerNetworkAccess;
  createdAt: string;
  updatedAt: string;
}

/** `RuleDto` with the two fields Runners adds. */
export type RuleWithRunnerFixture = RuleDto & { runnerId: string | null; runnerName: string | null };

/** `RunDto.runner`: null for a run from before the upgrade, `id` null once its runner is deleted. */
export type RunRunnerFixture = { id: string | null; name: string } | null;

const uuid = (n: number) => `a9200000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const runnerIds = {
  default: uuid(1),
  largeBuild: uuid(2),
  triage: uuid(3),
  nightly: uuid(4),
  gpu: uuid(5),
  /** A runner deleted after its runs ended. */
  deleted: uuid(9),
} as const;

const CORE = 1000;
const GB = 1024;
const size = (cores: number, gb: number): RunnerSize => ({ cpuMillicores: cores * CORE, memoryMiB: gb * GB });
const network = (
  level: RunnerNetworkAccess['level'],
  allowedRules: string[] = [],
  allowPackageManagers = true,
): RunnerNetworkAccess => ({ level, allowedRules, allowPackageManagers });
const sameInBoth = (access: RunnerNetworkAccess): RunnerNetworkProfiles => ({ setup: access, agent: access });
/** A runner from before the release, as the migration leaves it. */
const FULL_NETWORK = sameInBoth(network('full'));

/** invoicer-api runners by network access case; every other seeded runner is Full. */
export const networkRunners = {
  none: runnerIds.triage,
  limited: runnerIds.largeBuild,
  full: runnerIds.default,
  withPaths: runnerIds.nightly,
  // The four below exist only in the mock scenario `network-profiles` (`profileRunnerFixtures`).
  differs: uuid(10),
  fullNone: uuid(11),
  fullLimited: uuid(12),
  oldLimited: uuid(13),
} as const;

/** The platform default size (a runner whose `size` is null). */
export const PLATFORM_DEFAULT_SIZE = size(1, 2);
/** invoicer-api's project maximum in these fixtures. */
export const PROJECT_MAXIMUM = size(8, 32);

const finished = (minutesAgo: number) => new Date(Date.parse(MOCK_NOW) - minutesAgo * 60_000).toISOString();
const passed = (version: number, matches = true): RunnerSetupStateFixture => ({
  version,
  lastTest: { status: 'passed', exitCode: 0, finishedAt: finished(90), matchesCurrentScript: matches },
});

const runner = ({
  networkProfiles = FULL_NETWORK,
  ...over
}: Partial<Omit<RunnerDtoFixture, 'networkAccess'>> & Pick<RunnerDtoFixture, 'id' | 'name'>): RunnerDtoFixture => ({
  projectId: ids.project.invoicerApi,
  description: null,
  isDefault: false,
  size: null,
  effectiveSize: over.size ?? PLATFORM_DEFAULT_SIZE,
  aboveMaximum: false,
  variables: 0,
  secrets: 0,
  // Every drawn secret is Exposed (saved before the upgrade) unless its runner says otherwise.
  exposedSecrets: over.secrets ?? 0,
  setupState: { version: null, lastTest: null },
  usage: { rules: 0, blockingRuns: 0 },
  networkProfiles,
  networkAccess: networkProfiles.agent,
  createdAt: '2026-11-01T09:00:00.000Z',
  updatedAt: '2026-11-10T09:00:00.000Z',
  ...over,
});

/** invoicer-api's runners in API order: the default first, then by name. */
export const runnerFixtures: RunnerDtoFixture[] = [
  runner({
    id: runnerIds.default,
    name: 'Default',
    isDefault: true,
    size: size(2, 4),
    effectiveSize: size(2, 4),
    variables: 3,
    secrets: 2,
    // NPM_TOKEN is a Gateway secret; SENTRY_DSN is Exposed.
    exposedSecrets: 1,
    setupState: passed(5),
    // 4 spawners on Project default (r3 to r6) and r2, which names it.
    usage: { rules: 5, blockingRuns: 1 },
  }),
  runner({
    id: runnerIds.gpu,
    name: 'GPU experiments',
    description: 'Model evaluation jobs. Larger than the project allows since the maximum was lowered.',
    size: size(12, 48),
    effectiveSize: size(12, 48),
    aboveMaximum: true,
    variables: 1,
    secrets: 1,
    setupState: { version: 1, lastTest: null },
  }),
  runner({
    id: runnerIds.largeBuild,
    name: 'Large build',
    description: 'Full .NET build and the e2e suite.',
    size: size(4, 8),
    effectiveSize: size(4, 8),
    variables: 2,
    secrets: 1,
    setupState: passed(2),
    usage: { rules: 1, blockingRuns: 0 },
    networkProfiles: sameInBoth(network('limited')),
  }),
  runner({
    id: runnerIds.nightly,
    name: 'Nightly dependency check',
    networkProfiles: sameInBoth(network('limited', ['example.com', 'api.example.com/repos/*/issues'], false)),
    variables: 1,
    secrets: 0,
    setupState: {
      version: 3,
      lastTest: { status: 'failed', exitCode: 1, finishedAt: finished(300), matchesCurrentScript: true },
    },
  }),
  runner({
    id: runnerIds.triage,
    name: 'Triage',
    networkProfiles: sameInBoth(network('none')),
    description: 'Light jobs that only read the ticket.',
    size: size(0.5, 1),
    effectiveSize: size(0.5, 1),
    setupState: { version: null, lastTest: null },
  }),
];

const agentSite = network('limited', ['agent.example.com'], false);

/** More network access cases, added by the mock scenario `network-profiles` only: other specs count the list above. */
export const profileRunnerFixtures: RunnerDtoFixture[] = [
  runner({
    id: networkRunners.differs,
    name: 'Phases differ',
    networkProfiles: { setup: network('limited', ['setup.example.com']), agent: agentSite },
  }),
  runner({
    id: networkRunners.fullNone,
    name: 'Setup only online',
    networkProfiles: { setup: network('full'), agent: network('none') },
  }),
  runner({
    id: networkRunners.fullLimited,
    name: 'Setup fully online',
    networkProfiles: { setup: network('full'), agent: agentSite },
  }),
  runner({
    id: networkRunners.oldLimited,
    name: 'Old allowed site',
    networkProfiles: sameInBoth(network('limited', ['old.example.com'], false)),
  }),
];

/** A runner with a name long enough to need an ellipsis in the list. */
export const longNameRunnerFixture: RunnerDtoFixture = runner({
  id: uuid(6),
  name: 'Nightly full regression with browser matrix and load',
  size: size(2, 4),
  effectiveSize: size(2, 4),
  variables: 12,
  secrets: 4,
  setupState: passed(14, false),
});

/** The rules of mocks/dto/rules.ts, which carry their runner: r1 on Large build, r2 naming the default runner, the rest on Project default. */
export const ruleRunnerFixtures: RuleWithRunnerFixture[] = ruleFixtures;

/**
 * invoicer-api's one Default runner as migration 0082 backfills today's fixtures (answers Gate C): the project's size
 * (4 cores / 16 GB), the entries of `environmentFixtures`, version 1 of `setupScriptFixtures`, every rule with
 * `runnerId` null. Served by the mock scenario `runners-migrated`; no story uses it.
 */
const invoicerProject = projectFixtures.find((p) => p.id === ids.project.invoicerApi);
const invoicerEnv = environmentFixtures[ids.project.invoicerApi] ?? [];
const invoicerScript = setupScriptFixtures[ids.project.invoicerApi]?.at(-1);
if (!invoicerProject?.runnerSize || !invoicerScript) throw new Error('invoicer-api fixtures lack a size or a script');
export const migratedRunnerFixtures: RunnerDtoFixture[] = [
  runner({
    id: runnerIds.default,
    name: 'Default',
    isDefault: true,
    size: invoicerProject.runnerSize,
    effectiveSize: invoicerProject.runnerSize,
    variables: invoicerEnv.filter((e) => e.kind === 'plain').length,
    secrets: invoicerEnv.filter((e) => e.kind === 'secret').length,
    exposedSecrets: invoicerEnv.filter((e) => e.mode === 'exposed').length,
    setupState: { version: invoicerScript.version, lastTest: null },
    usage: { rules: ruleFixtures.length, blockingRuns: 0 },
  }),
];

/** `RunDto.runner` for each run-detail case: linked, the runner since deleted, and a run from before the upgrade. */
export const runRunnerFixtures = {
  linked: { id: runnerIds.largeBuild, name: 'Large build' },
  deleted: { id: null, name: 'Old build box' },
  preUpgrade: null,
} satisfies Record<string, RunRunnerFixture>;

/** A run as the API will send it once `RunDto` carries `runner`. */
export type RunWithRunnerFixture = RunDto & { runner: RunRunnerFixture };
