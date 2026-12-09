import type { IgnoredEventDto, ProjectConnectionDto, ProjectDto } from '@agentdesk/contracts';
import { ids } from './ids';

// Mirrors mocks/projects.ts and mocks/connection.ts: invoicer-api (webhook, connected), invoicer-web (polling every
// 5 min), docs-site (webhook silent for 2 days), billing-jobs (polling rate limited), plus acme's storefront.
// `counts` and `lastRunAt` match mocks/dto/runs.ts; the MSW store recomputes them from the runs it holds.
const base = {
  maxConcurrentRuns: 2,
  maxRunsPerTicket: 10,
  // The five run limits every project carries (ADR 0021, 0022).
  timeoutSeconds: 86400,
  pausedKeepSeconds: 604800,
  doneKeepSeconds: 86400,
  idleEndSeconds: 1800,
  autoResumeMax: 5,
  setupStep: 'ready',
  // The size of one run; null until a project admin sets it (the default applies). `maxConcurrentRuns` above is derived.
  runnerSize: null,
  // Every fixture project reads its tickets from the code host's own board (GitHub today).
  boardProvider: 'github',
  codeHealth: 'working',
  boardHealth: 'working',
  boardAccountName: null,
  codeAccountName: null,
  boardConnectionMissing: false,
  codeConnectionMissing: false,
} as const;

export const projectFixtures: ProjectDto[] = [
  {
    ...base,
    runnerSize: { cpuMillicores: 4000, memoryMiB: 16384 },
    id: ids.project.invoicerApi,
    name: 'invoicer-api',
    repoPath: 'harbor-labs/invoicer-api',
    boardPath: 'harbor-labs/invoicer-api',
    repoUrl: 'https://github.com/harbor-labs/invoicer-api',
    skillFileBaseUrl: 'https://github.com/harbor-labs/invoicer-api/blob/main/',
    defaultBranch: 'main',
    codeProvider: 'github',
    codeConnectionId: ids.connection.harbor,
    boardConnectionId: ids.connection.harbor,
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
    createdAt: '2026-09-02T09:20:00.000Z',
    // Run 62 is idle, run 64 is paused: both need a person; only run 62 holds a pod.
    counts: { needsYou: 2, running: 2, queued: 1 },
    lastRunAt: '2026-11-12T14:12:00.000Z',
  },
  {
    ...base,
    id: ids.project.invoicerWeb,
    name: 'invoicer-web',
    repoPath: 'harbor-labs/invoicer-web',
    boardPath: 'harbor-labs/invoicer-web',
    repoUrl: 'https://github.com/harbor-labs/invoicer-web',
    skillFileBaseUrl: 'https://github.com/harbor-labs/invoicer-web/blob/main/',
    defaultBranch: 'main',
    codeProvider: 'github',
    codeConnectionId: ids.connection.harbor,
    boardConnectionId: ids.connection.harbor,
    triggerMode: 'polling',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'polling',
    codePollIntervalSeconds: 300,
    createdAt: '2026-09-10T09:00:00.000Z',
    counts: { needsYou: 0, running: 0, queued: 0 },
    lastRunAt: '2026-11-11T16:30:00.000Z',
  },
  {
    ...base,
    id: ids.project.docsSite,
    name: 'docs-site',
    repoPath: 'kim-hale/docs-site',
    boardPath: 'kim-hale/docs-site',
    repoUrl: 'https://github.com/kim-hale/docs-site',
    skillFileBaseUrl: 'https://github.com/kim-hale/docs-site/blob/main/',
    defaultBranch: 'main',
    codeProvider: 'github',
    codeConnectionId: ids.connection.kim,
    boardConnectionId: ids.connection.kim,
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
    createdAt: '2026-10-01T08:10:00.000Z',
    counts: { needsYou: 0, running: 0, queued: 0 },
    lastRunAt: '2026-10-12T10:00:00.000Z',
  },
  {
    ...base,
    id: ids.project.billingJobs,
    name: 'billing-jobs',
    repoPath: 'harbor-labs/billing-jobs',
    boardPath: 'harbor-labs/billing-jobs',
    repoUrl: 'https://github.com/harbor-labs/billing-jobs',
    skillFileBaseUrl: 'https://github.com/harbor-labs/billing-jobs/blob/main/',
    defaultBranch: 'main',
    codeProvider: 'github',
    codeConnectionId: ids.connection.harbor,
    boardConnectionId: ids.connection.harbor,
    triggerMode: 'polling',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'polling',
    codePollIntervalSeconds: 300,
    createdAt: '2026-09-20T09:00:00.000Z',
    counts: { needsYou: 0, running: 0, queued: 0 },
    lastRunAt: '2026-11-12T11:14:00.000Z',
  },
  {
    ...base,
    id: ids.project.storefront,
    name: 'storefront',
    repoPath: 'acme-co/storefront',
    boardPath: 'acme-co/storefront',
    repoUrl: 'https://github.com/acme-co/storefront',
    skillFileBaseUrl: 'https://github.com/acme-co/storefront/blob/main/',
    defaultBranch: 'main',
    codeProvider: 'github',
    codeConnectionId: ids.connection.acme,
    boardConnectionId: ids.connection.acme,
    triggerMode: 'webhook',
    pollIntervalSeconds: 300,
    codeTriggerMode: 'webhook',
    codePollIntervalSeconds: 300,
    createdAt: '2026-10-20T10:05:00.000Z',
    counts: { needsYou: 0, running: 0, queued: 0 },
    lastRunAt: null,
  },
];

/** Org that owns each project. */
export const projectOrg: Record<string, string> = {
  [ids.project.invoicerApi]: ids.org.alice,
  [ids.project.invoicerWeb]: ids.org.alice,
  [ids.project.docsSite]: ids.org.alice,
  [ids.project.billingJobs]: ids.org.alice,
  [ids.project.storefront]: ids.org.acme,
};

export const projectConnectionFixtures: Record<string, ProjectConnectionDto> = {
  [ids.project.invoicerApi]: {
    mode: 'webhook',
    modes: ['webhook'],
    registration: { status: 'not_applicable', reason: null, checkedAt: null },
    code: null,
    webhook: { lastEventAt: '2026-11-12T14:12:00.000Z', lastEventAction: 'issue_comment.created' },
    polling: null,
  },
  [ids.project.invoicerWeb]: {
    mode: 'polling',
    modes: ['polling'],
    registration: { status: 'not_applicable', reason: null, checkedAt: null },
    code: null,
    webhook: null,
    polling: {
      intervalSeconds: 300,
      lastCheckedAt: '2026-11-12T14:11:00.000Z',
      lastError: null,
      pausedReason: null,
      nextPollAt: '2026-11-12T14:16:00.000Z',
    },
  },
  [ids.project.docsSite]: {
    mode: 'webhook',
    modes: ['webhook'],
    registration: { status: 'not_applicable', reason: null, checkedAt: null },
    code: null,
    webhook: { lastEventAt: '2026-11-10T11:42:00.000Z', lastEventAction: 'issue_comment.created' },
    polling: null,
  },
  [ids.project.billingJobs]: {
    mode: 'polling',
    modes: ['polling'],
    registration: { status: 'not_applicable', reason: null, checkedAt: null },
    code: null,
    webhook: null,
    polling: {
      intervalSeconds: 300,
      lastCheckedAt: '2026-11-12T11:42:00.000Z',
      lastError: 'rate limited, retry in 5 min',
      pausedReason: null,
      nextPollAt: '2026-11-12T14:19:00.000Z',
    },
  },
  [ids.project.storefront]: {
    mode: 'webhook',
    modes: ['webhook'],
    registration: { status: 'not_applicable', reason: null, checkedAt: null },
    code: null,
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
  },
};

const hooked = { status: 'registered', reason: null, checkedAt: '2026-11-12T14:00:00.000Z' } as const;
const noHook = { status: 'not_applicable', reason: null, checkedAt: null } as const;
const polling = (intervalSeconds: 300 | 600 | 900 | 1800, lastError: string | null = null) => ({
  intervalSeconds,
  lastCheckedAt: '2026-11-12T14:11:40.000Z',
  lastError,
  pausedReason: null,
  nextPollAt: '2026-11-12T14:21:40.000Z',
});
const heard = { lastEventAt: '2026-11-12T14:10:00.000Z', lastEventAction: 'issue_comment.created' };

/**
 * The sides of a project as `ProjectConnectionDto` reads them for trigger mode per side (#434): a mixed project, a
 * Webhook side whose hook is gone, a hook still being checked, a Polling side whose last setup failed, a side that can
 * only poll, and an app-level side on Webhook and on Polling.
 */
export const triggerSideFixtures: Record<string, ProjectConnectionDto> = {
  mixed: {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    registration: hooked,
    webhook: heard,
    polling: null,
    code: {
      mode: 'polling',
      modes: ['webhook', 'polling'],
      registration: noHook,
      webhook: null,
      polling: polling(600),
    },
  },
  webhookMissing: {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    registration: { status: 'failed', reason: 'no_permission', checkedAt: '2026-11-12T14:00:00.000Z' },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    code: null,
  },
  checking: {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    registration: { status: 'pending', reason: null, checkedAt: null },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
    code: null,
  },
  lastFailure: {
    mode: 'polling',
    modes: ['webhook', 'polling'],
    registration: { status: 'failed', reason: 'rate_limited', checkedAt: '2026-11-12T14:00:00.000Z' },
    webhook: null,
    polling: polling(300),
    code: null,
  },
  pollingOnly: {
    mode: 'polling',
    modes: ['polling'],
    registration: { status: 'skipped', reason: 'secret_missing', checkedAt: '2026-11-12T14:00:00.000Z' },
    webhook: null,
    polling: polling(900),
    code: null,
  },
  appLevel: {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    delivery: 'app_level',
    registration: noHook,
    webhook: heard,
    polling: null,
    code: null,
  },
  // The default for an app-level connection (BR-6): saved on Polling, still delivered by the app.
  appLevelPolling: {
    mode: 'polling',
    modes: ['webhook', 'polling'],
    delivery: 'app_level',
    registration: noHook,
    webhook: null,
    polling: polling(300),
    code: null,
  },
};

// Mirrors mocks/ignored.ts (RunsProblems "Ignored commands"). `outcome` is the router's `ignored_*` value the mapper words.
const ignored = (
  n: number,
  receivedAt: string,
  ticket: { kind: 'issue' | 'pr'; number: number },
  command: string,
  author: string,
  outcome: string,
  detail: string,
): IgnoredEventDto => ({
  id: ids.ignored(n),
  receivedAt,
  ticketRef: String(ticket.number),
  ticketKind: ticket.kind,
  command,
  author,
  outcome,
  detail,
});

export const ignoredFixtures: Record<string, IgnoredEventDto[]> = {
  [ids.project.invoicerApi]: [
    ignored(
      1,
      '2026-11-12T14:16:00.000Z',
      { kind: 'issue', number: 160 },
      'code-build',
      'octo-visitor',
      'ignored_unauthorized',
      'octo-visitor is not a collaborator on the repo.',
    ),
    ignored(
      2,
      '2026-11-12T13:58:00.000Z',
      { kind: 'pr', number: 133 },
      'code-review',
      'agent-desk[bot]',
      'ignored_max_runs',
      'PR #133 already has 10 runs. Raise the limit or start a new ticket.',
    ),
    ignored(
      3,
      '2026-11-12T13:41:00.000Z',
      { kind: 'pr', number: 148 },
      'code-review',
      'kim-hale',
      'ignored_active_run',
      'Run 62 (code-review) is still active on this ticket.',
    ),
    ignored(
      4,
      '2026-11-12T12:07:00.000Z',
      { kind: 'issue', number: 158 },
      'code-build',
      'kim-hale',
      'ignored_labels',
      'Rule needs label user-story. The issue has: bug.',
    ),
    ignored(
      5,
      '2026-11-12T11:15:00.000Z',
      { kind: 'issue', number: 131 },
      'deploy',
      'kim-hale',
      'ignored_no_rule',
      'No enabled rule uses /deploy.',
    ),
  ],
};
