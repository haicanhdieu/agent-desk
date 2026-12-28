import type { RunnerSize } from '@agentdesk/contracts';
import { formatCores, formatGb } from '@/features/resources/format';
import { p, sentenceIn } from '@/mocks/audit';
import type { PackageManagerGroup } from '@/components/PackageManagerListDialog';
import type { NetworkDraft } from '../components/RunnerNetworkFields';
import type { RunnerListItem } from '@/components/RunnerList';
import type { RunnerWhereOption } from '@/components/RunnerWhere';
import { longNameRunnerFixture, runnerFixtures, runnerIds, type RunnerDtoFixture } from '@/mocks/dto/runners';
import type { AuditRowView } from '@/mocks/types';

// View fixtures of the Runners page, Where and the per-runner setup warning, worked out from mocks/dto/runners.ts.
// The real wording comes from features/runners/map.ts; these helpers give the stories the same words.

export type RunnerTab = 'general' | 'environment' | 'network' | 'script';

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
  networkChanged: {
    ...runnerAudit(5, '5 min ago', [
      p('Alice Doe', true),
      p(' updated network access for the '),
      p('Setup', true),
      p(' profile on runner '),
      p('Large build', true),
    ]),
    changes: [
      { label: 'Network access', from: 'Full', to: 'Limited' },
      { label: 'Allowed sites', from: null, to: 'example.com, *.example.org' },
      { label: 'Allow package managers', from: 'Off', to: 'On' },
    ],
  },
  networkChangedBeforeProfiles: {
    ...onRunner(120, '2 hours ago', 'updated the network access', 'Large build'),
    changes: [
      { label: 'Network access', from: 'Full', to: 'Limited' },
      { label: 'Allowed sites', from: null, to: 'example.com, *.example.org' },
      { label: 'Allow package managers', from: 'Off', to: 'On' },
    ],
  },
} satisfies Record<string, AuditRowView>;

/** The package manager list (the issue's snapshot). */
export const packageManagerGroups: PackageManagerGroup[] = [
  {
    name: 'Anthropic',
    sites:
      'api.anthropic.com docs.claude.com platform.claude.com code.claude.com claude.ai claude.com support.claude.com anthropic.com www.anthropic.com'.split(
        ' ',
      ),
  },
  {
    name: 'Version control',
    sites:
      'github.com www.github.com api.github.com npm.pkg.github.com raw.githubusercontent.com pkg-npm.githubusercontent.com objects.githubusercontent.com release-assets.githubusercontent.com codeload.github.com avatars.githubusercontent.com camo.githubusercontent.com gist.github.com gitlab.com www.gitlab.com registry.gitlab.com bitbucket.org www.bitbucket.org api.bitbucket.org'.split(
        ' ',
      ),
  },
  {
    name: 'Containers',
    sites:
      'registry-1.docker.io auth.docker.io index.docker.io hub.docker.com www.docker.com production.cloudflare.docker.com production.cloudfront.docker.com download.docker.com gcr.io *.gcr.io ghcr.io mcr.microsoft.com *.data.mcr.microsoft.com public.ecr.aws'.split(
        ' ',
      ),
  },
  {
    name: 'Cloud platforms',
    sites:
      'cloud.google.com accounts.google.com gcloud.google.com *.googleapis.com storage.googleapis.com compute.googleapis.com container.googleapis.com azure.com portal.azure.com microsoft.com www.microsoft.com *.microsoftonline.com packages.microsoft.com dotnet.microsoft.com dot.net visualstudio.com dev.azure.com *.amazonaws.com *.api.aws oracle.com www.oracle.com java.com www.java.com java.net www.java.net download.oracle.com yum.oracle.com *.r2.cloudflarestorage.com'.split(
        ' ',
      ),
  },
  {
    name: 'JavaScript',
    sites:
      'registry.npmjs.org www.npmjs.com www.npmjs.org npmjs.com npmjs.org yarnpkg.com registry.yarnpkg.com jsr.io npm.jsr.io'.split(
        ' ',
      ),
  },
  {
    name: 'Python',
    sites:
      'pypi.org www.pypi.org files.pythonhosted.org pythonhosted.org test.pypi.org pypi.python.org pypa.io www.pypa.io'.split(
        ' ',
      ),
  },
  {
    name: 'Ruby',
    sites:
      'rubygems.org www.rubygems.org api.rubygems.org index.rubygems.org ruby-lang.org www.ruby-lang.org rubyforge.org www.rubyforge.org rubyonrails.org www.rubyonrails.org rvm.io get.rvm.io'.split(
        ' ',
      ),
  },
  {
    name: 'Rust',
    sites:
      'crates.io www.crates.io index.crates.io static.crates.io rustup.rs static.rust-lang.org www.rust-lang.org'.split(
        ' ',
      ),
  },
  {
    name: 'Go',
    sites: 'proxy.golang.org sum.golang.org index.golang.org golang.org www.golang.org goproxy.io pkg.go.dev'.split(
      ' ',
    ),
  },
  {
    name: 'JVM',
    sites:
      'maven.org repo.maven.org central.maven.org repo1.maven.org repo.maven.apache.org maven.google.com jcenter.bintray.com gradle.org www.gradle.org services.gradle.org plugins.gradle.org plugins-artifacts.gradle.org kotlinlang.org www.kotlinlang.org spring.io repo.spring.io'.split(
        ' ',
      ),
  },
  {
    name: 'Other package managers',
    sites:
      'packagist.org www.packagist.org repo.packagist.org nuget.org www.nuget.org api.nuget.org pub.dev api.pub.dev hex.pm www.hex.pm cpan.org www.cpan.org metacpan.org www.metacpan.org api.metacpan.org cocoapods.org www.cocoapods.org cdn.cocoapods.org haskell.org www.haskell.org hackage.haskell.org swift.org www.swift.org'.split(
        ' ',
      ),
  },
  {
    name: 'Linux',
    sites:
      'archive.ubuntu.com security.ubuntu.com ubuntu.com www.ubuntu.com *.ubuntu.com ppa.launchpad.net launchpad.net www.launchpad.net *.nixos.org'.split(
        ' ',
      ),
  },
  {
    name: 'Developer tools',
    sites:
      'dl.k8s.io pkgs.k8s.io k8s.io www.k8s.io releases.hashicorp.com apt.releases.hashicorp.com rpm.releases.hashicorp.com archive.releases.hashicorp.com hashicorp.com www.hashicorp.com repo.anaconda.com conda.anaconda.org anaconda.org www.anaconda.com anaconda.com continuum.io apache.org www.apache.org archive.apache.org downloads.apache.org eclipse.org www.eclipse.org download.eclipse.org nodejs.org www.nodejs.org developer.apple.com developer.android.com pkg.stainless.com binaries.prisma.sh'.split(
        ' ',
      ),
  },
  {
    name: 'Monitoring',
    sites: 'http-intake.logs.datadoghq.com *.datadoghq.com *.datadoghq.eu api.honeycomb.io'.split(' '),
  },
  {
    name: 'Mirrors and CDNs',
    sites:
      'sourceforge.net *.sourceforge.net packagecloud.io *.packagecloud.io fonts.googleapis.com fonts.gstatic.com'.split(
        ' ',
      ),
  },
  { name: 'Schemas', sites: 'json-schema.org www.json-schema.org json.schemastore.org www.schemastore.org'.split(' ') },
  { name: 'Model Context Protocol', sites: '*.modelcontextprotocol.io'.split(' ') },
];

const rules = ['example.com', '*.example.org', 'example.com/my-team/*'].join('\n');
/** Drafts of the Network access tab. */
export const networkDrafts = {
  limited: { level: 'limited', rules, packageManagers: true },
  empty: { level: 'limited', rules: '', packageManagers: true },
  full: { level: 'full', rules: '', packageManagers: true },
  badLine: {
    level: 'limited',
    rules: ['example.com', '*.example.org', 'https://example.org'].join('\n'),
    packageManagers: true,
  },
  agent: { level: 'limited', rules: 'example.com/my-team/*', packageManagers: false },
} satisfies Record<string, NetworkDraft>;
