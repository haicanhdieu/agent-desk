import type { RunnerSize } from '@agentdesk/contracts';
import { formatCores, formatGb } from '@/features/resources/format';
import { p, sentenceIn } from '@/mocks/audit';
import type { RunnerListItem } from '@/components/RunnerList';
import type { RunnerWhereOption } from '@/components/RunnerWhere';
import { longNameRunnerFixture, runnerFixtures, runnerIds, type RunnerDtoFixture } from '@/mocks/dto/runners';
import type { AuditRowView } from './types';

// View fixtures of the Runners page, Where and the per-runner setup warning, worked out from mocks/dto/runners.ts.
// The real wording comes from features/runners/map.ts; these helpers give the stories the same words.

export type RunnerTab = 'general' | 'environment' | 'script';

/** "4 cores · 8 GB", "1 core · 2 GB". */
export const runnerSizeText = (size: RunnerSize) => {
  const cores = formatCores(size.cpuMillicores);
  return `${cores} ${cores === '1' ? 'core' : 'cores'} · ${formatGb(size.memoryMiB)} GB`;
};

/** The one "Used by" text of the list row and the General tab (BR-4, BR-52). */
export const runnerUsageText = (rules: number) =>
  rules === 0 ? 'Not used yet' : rules === 1 ? 'Used by 1 spawner' : `Used by ${rules} spawners`;

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "2 variables · 1 secret · setup v2" or "… · no setup script". */
export const runnerContentsText = (r: RunnerDtoFixture) =>
  [
    count(r.variables, 'variable', 'variables'),
    count(r.secrets, 'secret', 'secrets'),
    r.setupState.version === null ? 'no setup script' : `setup v${r.setupState.version}`,
  ].join(' · ');

/** The Runners page with one runner open on one tab. */
export const runnerHref = (id: string, tab: RunnerTab = 'general') =>
  `/o/harbor-labs/p/invoicer-api/desk/runners?runner=${id}&tab=${tab}`;

const listItem = (r: RunnerDtoFixture): RunnerListItem => ({
  id: r.id,
  name: r.name,
  isDefault: r.isDefault,
  aboveMaximum: r.aboveMaximum,
  size: runnerSizeText(r.effectiveSize),
  contents: runnerContentsText(r),
  usage: runnerUsageText(r.usage.rules),
  href: runnerHref(r.id),
});

/** invoicer-api's runner list, the default first, then by name. */
export const runnerListItems: RunnerListItem[] = runnerFixtures.map(listItem);
/** The list with a runner whose name needs an ellipsis. */
export const runnerListItemsLongName: RunnerListItem[] = [...runnerListItems, listItem(longNameRunnerFixture)];

/** The runner fixture by id (the stories pick the open one). */
export const runnerById = (id: string): RunnerDtoFixture => {
  const found = [...runnerFixtures, longNameRunnerFixture].find((r) => r.id === id);
  if (!found) throw new Error(`no runner fixture ${id}`);
  return found;
};

/** The runners as Where offers them. */
export const runnerWhereOptions: RunnerWhereOption[] = runnerFixtures.map((r) => ({
  id: r.id,
  name: r.name,
  ...(r.description !== null && { description: r.description }),
  size: runnerSizeText(r.effectiveSize),
  aboveMaximum: r.aboveMaximum,
  variables: r.variables,
  secrets: r.secrets,
  setupVersion: r.setupState.version,
  isDefault: r.isDefault,
  href: runnerHref(r.id),
}));

export { runnerIds };

/** The setup warning above the Desk pages, naming the first in-use runner in a warning state (BR-48). */
export const runnerSetupWarnings = {
  failed: {
    title: 'The last setup test of runner Default failed',
    detail: 'Runs on it still start, but setup may fail in them. Open the runner to see the log.',
    href: runnerHref(runnerIds.default, 'script'),
  },
  changed: {
    title: 'The setup script of runner Large build changed since the last passing test',
    detail: 'Runs on it use the saved script as it is. Test it again to be sure it still works.',
    href: runnerHref(runnerIds.largeBuild, 'script'),
  },
  untested: {
    title: 'The setup script of runner Large build has not passed a test yet',
    detail: 'Runs on it use the saved script as it is. Test it on its Setup script tab to be sure it works.',
    href: runnerHref(runnerIds.largeBuild, 'script'),
  },
} satisfies Record<string, { title: string; detail: string; href: string }>;

/** The spawners that pick Large build, as the rules list names them (the delete block). */
export const runnerSpawnerNames = [
  'Build user stories',
  'Review pull requests',
  'Nightly e2e',
  'Release notes',
  'Docs preview',
  'Flaky test hunt',
  'Weekly dependency bump',
];

const runnerAudit = sentenceIn('b5700000');
const onRunner = (minutesAgo: number, label: string, action: string, runner: string) =>
  runnerAudit(minutesAgo, label, [p('Alice Doe', true), p(` ${action} on runner `), p(runner, true)]);
const runnerRow = (minutesAgo: number, label: string, action: string, runner: string) =>
  runnerAudit(minutesAgo, label, [p('Alice Doe', true), p(` ${action} `), p(runner, true)]);

/** Project audit rows that name a runner (BR-42): one per new sentence shape, newest first. */
export const runnerAuditRows = {
  envChanged: onRunner(3, '3 min ago', 'updated an environment variable', 'Large build'),
  secretChanged: onRunner(8, '8 min ago', 'updated a secret', 'Large build'),
  scriptUpdated: onRunner(15, '15 min ago', 'updated the setup script', 'Large build'),
  setupTestStarted: onRunner(16, '16 min ago', 'started a setup test', 'Default'),
  sizeChanged: runnerAudit(30, '30 min ago', [
    p('Alice Doe', true),
    p(' changed the size of runner '),
    p('Large build', true),
    p(' for '),
    p('invoicer-api', true),
  ]),
  // The runner is gone; the row keeps the name stored with it.
  deleted: runnerRow(45, '45 min ago', 'removed runner', 'Old build box'),
  created: runnerRow(60, '1 hour ago', 'created runner', 'Large build'),
  madeDefault: runnerRow(90, '2 hours ago', 'set default runner', 'Large build'),
} satisfies Record<string, AuditRowView>;
