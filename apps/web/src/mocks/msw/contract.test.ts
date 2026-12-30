import {
  AccessDto,
  AgentActivity,
  PROMPT_PREVIEW_VALUES,
  PromptPreviewResponse,
  PromptTemplateDto,
  AgentDto,
  AgentModelsDto,
  EnvEntryDto,
  AssignmentDto,
  AuditEntryDto,
  BoardDto,
  ConnectionDto,
  ProjectConnectionItemDto,
  InvitationDto,
  MemberDto,
  MyInvitationDto,
  OrgChecklistDto,
  PAGE_SIZE_DEFAULT,
  PlatformAdminDto,
  PlatformAuditAction,
  PlatformAuditEntryDto,
  PlatformAssignmentDto,
  PlatformMemberDto,
  PlatformOrgDetailDto,
  PlatformOrgDto,
  PlatformProjectDto,
  ProjectMemberDto,
  RoleDto,
  IgnoredEventDto,
  PluginsDto,
  PromptPreviewDto,
  PrStatesResponse,
  ProjectConnectionDto,
  ProjectDto,
  ProviderDto,
  RepoDto,
  RuleDto,
  RunDto,
  RunEventDto,
  RunListItem,
  WebhookNotReady,
  RunListResponse,
  RunStatusEvent,
  RunnerDto,
  SetupScriptDto,
  SkillDto,
  canResume,
  flattenRoutes,
  routes,
} from '@agentdesk/contracts';
// The contracts package's own default instance is what these tests exercise, so the restriction does not apply.
// eslint-disable-next-line no-restricted-imports
import { ApiError, api as defaultApi, createApi } from '@agentdesk/contracts/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyPluginsScenario } from './plugins';
import { z } from 'zod';
import {
  accessFixture,
  assignmentFixtures,
  invitationFixtures,
  memberFixtures,
  platformAdminFixtures,
  roleFixtures,
  tenantAccessFixtures,
  tenantMemberFixtures,
} from '../dto/access';
import { networkRunners, profileRunnerFixtures } from '../dto/runners';
import { blockedProfileRunFixtures, blockedSiteFixtures, blockedSitesRun } from '../dto/runs';
import { statusMessage } from './live';
import {
  platformAuditFixtures,
  platformMemberFixtures,
  platformOrgDtoFixtures,
  platformProjectFixtures,
} from '../dto/platform';
import { addPlatformOrg, getPlatformOrg, listPlatformOrgs, setPlatformOrgStatus } from './platformOrgs';
import { Problem } from './http';
import {
  auditEntryFixtures,
  runnerAuditFixtures,
  pagedAuditFixtures,
  pagedProjectAuditFixtures,
  otherProjectAuditFixtures,
  projectAuditFixtures,
} from '../dto/audit';
import { pickerCandidateFixtures, projectMemberFixtures } from '../dto/projectMembers';
import { checklistFixtures, myInvitationFixtures, orgInvitationFixtures } from '../dto/invitations';
import { agentFixtures } from '../dto/agents';
import { agentModelsFixtures } from '../dto/agentModels';
import { connectionFixtures, connectionShowcase, projectConnectionItems, repoFixtures } from '../dto/connections';
import { projectBoardLists, projectRepoLists } from '../dto/boards';
import { providerFixtures } from '../dto/providers';
import { runEventFixtures } from '../dto/events';
import { ids } from '../dto/ids';
import { ignoredFixtures, projectConnectionFixtures, projectFixtures, triggerSideFixtures } from '../dto/projects';
import { webhookReasonCopy } from '../connection';
import { applyManagedWebhookScenario, resetWebhookMock, webhookMock, type ManagedWebhookScenario } from './connections';
import { ruleFixtures, spawnerIds } from '../dto/rules';
import { longNameRunnerFixture, migratedRunnerFixtures, runnerFixtures, runnerIds } from '../dto/runners';
import { runFixtures, runnerRunFixtures, type MockRun } from '../dto/runs';
import { usageRunFixtures } from '../dto/usageRuns';
import { prStateFixtures } from '../dto/prStates';
import { environmentFixtures, pluginFixtures, setupScriptFixtures } from '../dto/setup';
import { skillFixtures } from '../dto/skills';
import { mockDb } from './db';
import { setRunStatus } from './live';
import { applyMockLists } from './e2eLists';
import { RUNNERS_SCENARIO_KEY, applyRunnersScenario, routeHandlers, setActivityScenario } from './handlers';
import { linkedTicketsFor } from './linkedTickets';
import { seedPlatformAdmins, withLastWorkingAdmin } from './platformAdmins';
import { scenarios } from './scenarios';
import {
  AgentPluginDto,
  AvailablePluginsDto,
  BlockedSite,
  LoginMethodDto,
  LoginPluginDto,
  PluginSettingDto,
  SignInMethodsDto,
  type NetworkProfile,
  type RunnerNetworkAccess,
} from '@agentdesk/contracts';
import { loginMethodDtos, loginPluginDtos } from '../dto/loginMethods';
import { agentPluginDtos, orgPluginDtos, platformPluginDtos } from '../dto/plugins';
import { signInMethodsGithubOnly, signInMethodsSeveral } from '../dto/signInMethods';
import { customTemplateText, promptTemplateDto, scheduledPromptTemplateDto } from '../dto/promptTemplates';
import { PROMPT_TEMPLATE_ROWS_KEY, setPromptTemplateScenario } from './promptTemplateScenarios';

const api = createApi({ baseUrl: 'http://localhost:3000', parse: true });
const P = ids.project.invoicerApi;

beforeEach(() => resetWebhookMock());

async function rejection(p: Promise<unknown>): Promise<ApiError> {
  try {
    await p;
  } catch (e) {
    if (e instanceof ApiError) return e;
    throw e;
  }
  throw new Error('expected the call to fail');
}

describe('MSW handlers cover the contract', () => {
  it('has a handler for every route key', () => {
    expect(Object.keys(routeHandlers).sort()).toEqual(Object.keys(flattenRoutes(routes)).sort());
  });

  it('every DTO fixture parses with its contracts schema', () => {
    const lists: [z.ZodType, unknown[]][] = [
      [ProjectDto, projectFixtures],
      [ProjectConnectionDto, Object.values(projectConnectionFixtures)],
      [ProjectConnectionDto, Object.values(triggerSideFixtures)],
      [IgnoredEventDto, Object.values(ignoredFixtures).flat()],
      [ConnectionDto, connectionFixtures],
      [ConnectionDto, Object.values(connectionShowcase)],
      [ProjectConnectionItemDto, Object.values(projectConnectionItems)],
      [RepoDto, Object.values(projectRepoLists).flatMap((list) => list ?? [])],
      [BoardDto, Object.values(projectBoardLists).flatMap((list) => list ?? [])],
      [ProviderDto, providerFixtures],
      [RepoDto, Object.values(repoFixtures).flat()],
      [AgentDto, agentFixtures],
      [AgentModelsDto, Object.values(agentModelsFixtures)],
      [SkillDto, Object.values(skillFixtures).flat()],
      [RuleDto, ruleFixtures],
      [RunDto, runFixtures],
      [RunEventDto, Object.values(runEventFixtures).flat()],
      [SetupScriptDto, Object.values(setupScriptFixtures).flat()],
      [PluginsDto, Object.values(pluginFixtures)],
      [EnvEntryDto, Object.values(environmentFixtures).flat()],
      [RoleDto, roleFixtures],
      [AssignmentDto, assignmentFixtures],
      [InvitationDto, invitationFixtures],
      [MemberDto, memberFixtures],
      [AccessDto, [accessFixture]],
      [PlatformOrgDto, platformOrgDtoFixtures],
      [PlatformAuditEntryDto, platformAuditFixtures],
      [PlatformProjectDto, platformProjectFixtures],
      [PlatformMemberDto, platformMemberFixtures],
      [PlatformAdminDto, platformAdminFixtures],
      [
        PrStatesResponse,
        Object.values(prStateFixtures).map((m) => ({
          items: Object.entries(m).map(([ref, prState]) => ({ ref, prState })),
        })),
      ],
      [MyInvitationDto, Object.values(myInvitationFixtures)],
      [InvitationDto, orgInvitationFixtures],
      [OrgChecklistDto, Object.values(checklistFixtures)],
      [MemberDto, Object.values(tenantMemberFixtures).flat()],
      [AuditEntryDto, auditEntryFixtures],
      [AuditEntryDto, pagedAuditFixtures(25)],
      [AuditEntryDto, projectAuditFixtures],
      [AuditEntryDto, pagedProjectAuditFixtures],
      [AuditEntryDto, otherProjectAuditFixtures],
      [ProjectMemberDto, Object.values(projectMemberFixtures).flat()],
      [MemberDto, pickerCandidateFixtures],
      [AccessDto, Object.values(tenantAccessFixtures)],
    ];
    for (const [schema, items] of lists) {
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(() => schema.parse(item)).not.toThrow();
    }
  });

  it('answers the default client, which calls relative /api paths', async () => {
    await expect(defaultApi.projects.list()).resolves.toMatchObject({ total: 4, page: 1, pageSize: 20 });
  });

  it('pages projects by creation order, then id, with the real total', async () => {
    const base = mockDb.state.projects.filter((p) => p.orgId === ids.org.alice);
    const [seed] = base;
    if (!seed) throw new Error('seed has no alice project');
    const extra = Array.from({ length: 22 }, (_, i) => ({
      ...seed,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      repoPath: `dev/paged-${i}`,
      name: `paged-${i}`,
    }));
    mockDb.state.projects = [...mockDb.state.projects, ...extra];
    const first = await api.projects.list({ query: { page: 1, pageSize: 20 } });
    const second = await api.projects.list({ query: { page: 2, pageSize: 20 } });
    expect(first).toMatchObject({ total: 26, page: 1, pageSize: 20 });
    expect(first.items).toHaveLength(20);
    expect(second.items).toHaveLength(6);
    expect(new Set([...first.items, ...second.items].map((p) => p.id)).size).toBe(26);
    await expect(api.projects.list({ query: { page: 3 } })).resolves.toMatchObject({ items: [], total: 26 });
  });

  it('serves every GET route through its response schema', async () => {
    const run = runFixtures.find((r) => r.projectId === P && r.number === 62);
    if (!run) throw new Error('fixture run 62 missing');
    expect((await api.projects.list()).items.map((p) => p.name)).toEqual([
      'invoicer-api',
      'invoicer-web',
      'billing-jobs',
      'docs-site',
    ]);
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      // Run 62 is idle and run 64 is paused: both need a person.
      counts: { needsYou: 2, running: 2, queued: 1 },
    });
    await expect(api.projects.connection({ params: { projectId: P } })).resolves.toMatchObject({ mode: 'webhook' });
    await expect(
      api.projects.ignored({ params: { projectId: P }, query: { page: 1, pageSize: 20 } }),
    ).resolves.toMatchObject({
      page: 1,
      pageSize: 20,
      total: 5,
      items: expect.arrayContaining([expect.objectContaining({ id: expect.any(String) })]),
    });
    await expect(api.agents.get({ params: { projectId: P } })).resolves.toMatchObject({ name: 'Claude' });
    await expect(api.skills.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 4 });
    await expect(api.skills.get({ params: { projectId: P, name: 'code-build' } })).resolves.toMatchObject({
      path: '.claude/skills/code-build/SKILL.md',
    });
    await expect(api.rules.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 12 });
    const list = await api.runs.list({ params: { projectId: P } });
    expect(list.items.map((r) => r.number)).toEqual([176, 175, 66, 65, 64, 63, 62, 61, 60, 57, 56, 55, 54, 52]);
    await expect(api.runs.byNumber({ params: { projectId: P, number: 62 } })).resolves.toMatchObject({
      status: 'idle',
    });
    await expect(api.runs.get({ params: { runId: run.id } })).resolves.toMatchObject({ number: 62 });
    await expect(api.runs.log({ params: { runId: run.id } })).resolves.toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ type: 'lifecycle' })]),
    });
  });

  it('filters and pages runs', async () => {
    const needsYou = await api.runs.list({ params: { projectId: P }, query: { filter: 'needs_you' } });
    // The list and the project's needsYou count hold idle and paused runs.
    expect(needsYou.items.map((r) => r.number)).toEqual([64, 62]);
    const ended = await api.runs.list({ params: { projectId: P }, query: { filter: 'ended' } });
    expect(ended.items.map((r) => r.number)).toEqual([176, 175, 66, 65, 60, 57, 56, 55, 54, 52]);
    const page1 = await api.runs.list({ params: { projectId: P }, query: { page: 1, pageSize: 4 } });
    expect(page1.items.map((r) => r.number)).toEqual([176, 175, 66, 65]);
    expect(page1).toMatchObject({ page: 1, pageSize: 4, total: 14 });
    const page2 = await api.runs.list({ params: { projectId: P }, query: { page: 2, pageSize: 4 } });
    expect(page2.items.map((r) => r.number)).toEqual([64, 63, 62, 61]);
    const past = await api.runs.list({ params: { projectId: P }, query: { page: 9, pageSize: 4 } });
    expect(past).toMatchObject({ items: [], total: 14 });
    const byTicket = await api.runs.list({
      params: { projectId: P },
      query: { q: '133' },
    });
    // PR #133 has runs 57 and 56; the issue it is linked to (run 55) is in the same group, so it is found too.
    expect(byTicket.items.map((r) => r.number)).toEqual([57, 56, 55]);
    expect(byTicket.total).toBe(3);
    // `ticket` and `q` combine (AND): the exact ticket 133 has runs 57 and 56, only 57 and 56 hold 133 in q too.
    const both = await api.runs.list({ params: { projectId: P }, query: { ticket: '133', q: '133' } });
    expect(both.items.map((r) => r.number)).toEqual([57, 56]);
    const none = await api.runs.list({ params: { projectId: P }, query: { ticket: '133', q: 'zzz-no-match' } });
    expect(none.items).toEqual([]);
    // Every item carries how many runs its ticket has had, whatever the filter.
    expect(byTicket.items.map((r) => r.ticketRunCount)).toEqual([2, 2, 1]);
  });

  it('serves the run list numbers from the store: counts, today, the idle run and the next queued run', async () => {
    const stats = await api.runs.stats({ params: { projectId: P }, query: { since: '2000-01-01T00:00:00.000Z' } });
    expect(stats.counts).toEqual({ needs_you: 2, active: 2, queued: 1, ended: 10, all: 14, ignored: 5 });
    expect(stats.today.total).toBe(14);
    expect(stats.idleRun).toMatchObject({ number: 62, ticketRunCount: expect.any(Number) });
    expect(stats.idleRun).not.toHaveProperty('prompt');
    expect(stats.nextQueuedNumber).toBe(63);
    expect(stats.capacity.cpuMillicores).toEqual({ used: 4000, total: 64000 });
    expect(stats.capacity.memoryMiB).toEqual({ used: 8192, total: 262144 });
    // code-build runs on a 4000 mCPU / 16384 MiB runner: min(floor(60000 / 4000), floor(253952 / 16384)) = 15.
    expect(stats.capacity.free.find((f) => f.name === 'code-build')?.count).toBe(15);
    const none = await api.runs.stats({ params: { projectId: P }, query: { since: '2999-01-01T00:00:00.000Z' } });
    expect(none.today).toEqual({ total: 0, failed: 0 });
    await expect(api.runs.byNumber({ params: { projectId: P, number: 62 } })).resolves.toMatchObject({ number: 62 });
  });
});

describe('providers and connections handlers (Connections page)', () => {
  it('lists the six providers with the connect methods the boards show', async () => {
    const list = await api.providers.list();
    expect(list.map((p) => p.id)).toEqual(['github', 'gitlab', 'jira', 'trello', 'fake', 'fake-board']);
    expect(list.find((p) => p.id === 'github')?.connect.map((m) => m.id)).toEqual(['app', 'pat']);
    expect(list.find((p) => p.id === 'jira')?.connect).toHaveLength(1);
  });

  it('the connections-uninstalled-provider scenario keeps a Trello connection while Trello is gone from the providers', async () => {
    scenarios.connectionsUninstalledProvider();
    expect(mockDb.state.connections.find((c) => c.provider === 'trello')).toMatchObject({ health: 'unavailable' });
    const providers = await api.providers.list();
    expect(providers.map((p) => p.id)).not.toContain('trello');
    expect(providers.map((p) => p.id)).toContain('github');
  });
});

describe('project connection handlers (project Connections page, Sources)', () => {
  const params = { projectId: P };
  const jira = projectConnectionItems.jiraBoardOnly;
  const github = projectConnectionItems.githubRepositoryOnly;

  it('lists the project connections with what each is used for, and every scenario shape parses', async () => {
    scenarios.projectConnections('github-and-jira');
    const listed = await api.projectConnections.list({ params });
    expect(listed.map((c) => [c.provider, c.usedBy])).toEqual([
      ['github', { code: true, board: false }],
      ['jira', { code: false, board: true }],
    ]);
    for (const name of [
      'no-plugin',
      'plugin-without-repositories',
      'repository-only',
      'board-only',
      'same-connection',
      'github-and-jira',
      'repository-needs-reconnect',
      'board-needs-reconnect',
      'platform-app-needs-reconnect',
      'webhook-ready',
      'webhook-not-ready',
    ] as const) {
      scenarios.projectConnections(name);
      for (const item of await api.projectConnections.list({ params })) {
        expect(() => ProjectConnectionItemDto.parse(item)).not.toThrow();
      }
      const project = await api.projects.get({ params });
      expect(Boolean(project.repoPath)).toBe(
        [
          'repository-only',
          'same-connection',
          'github-and-jira',
          'repository-needs-reconnect',
          'board-needs-reconnect',
          'platform-app-needs-reconnect',
          'webhook-ready',
          'webhook-not-ready',
        ].includes(name),
      );
    }
  });

  it('platform-app-needs-reconnect: an old platform-App connection serves both sides, beside a working token connection', async () => {
    scenarios.projectConnections('platform-app-needs-reconnect');
    const listed = await api.projectConnections.list({ params });
    expect(listed.map((c) => [c.provider, c.method?.id ?? null, c.health, c.usedBy])).toEqual([
      ['github', null, 'needs_reconnect', { code: true, board: true }],
      ['github', 'api-token', 'working', { code: false, board: false }],
    ]);
  });

  it('no plugin: the list is empty and the project has neither side', async () => {
    scenarios.projectConnections('no-plugin');
    await expect(api.projectConnections.list({ params })).resolves.toEqual([]);
    await expect(api.projects.get({ params })).resolves.toMatchObject({
      repoPath: null,
      boardPath: null,
      codeConnectionId: null,
      boardConnectionId: null,
    });
  });

  it('a plugin with no repositories lists none, and a failing list answers 500', async () => {
    scenarios.projectConnections('plugin-without-repositories');
    await expect(
      api.projectConnections.repos({ params: { ...params, connectionId: projectConnectionItems.githubNotUsed.id } }),
    ).resolves.toEqual([]);
    scenarios.projectConnections('repository-needs-reconnect');
    const failed = await rejection(
      api.projectConnections.repos({
        params: { ...params, connectionId: projectConnectionItems.githubNeedsReconnect.id },
      }),
    );
    expect(failed.status).toBe(500);
  });

  it('sets the repository and the board through PATCH, then clears them with null', async () => {
    scenarios.projectConnections('github-and-jira');
    // The scenario already set both; clear, then set again to cover each path.
    mockDb.state.runs = mockDb.state.runs.filter((r) => r.projectId !== P);
    const cleared = await api.projects.update({ params, body: { repository: null, board: null } });
    expect(cleared).toMatchObject({ repoPath: null, boardPath: null, codeConnectionId: null, boardConnectionId: null });
    const set = await api.projects.update({
      params,
      body: {
        repository: { connectionId: github.id, path: 'harbor-labs/invoicer-api' },
        board: { connectionId: jira.id, path: 'ACME' },
      },
    });
    expect(set).toMatchObject({
      repoPath: 'harbor-labs/invoicer-api',
      codeConnectionId: github.id,
      boardPath: 'ACME',
      boardConnectionId: jira.id,
    });
    const listed = await api.projectConnections.list({ params });
    expect(listed.find((c) => c.id === github.id)?.usedBy).toEqual({ code: true, board: false });
  });

  it('refuses a path the connection does not list: 400 on the side', async () => {
    scenarios.projectConnections('github-and-jira');
    const refused = await rejection(
      api.projects.update({ params, body: { repository: { connectionId: github.id, path: 'nobody/nothing' } } }),
    );
    expect(refused.status).toBe(400);
    expect(refused.errors?.[0]?.pointer).toBe('/repository');
  });

  it('BR-20: changing, clearing or disconnecting a set side with runs in progress is a 409 with the count', async () => {
    scenarios.projectConnections('github-and-jira');
    mockDb.state.runs = mockDb.state.runs.map((r) => (r.projectId === P ? { ...r, status: 'running' as const } : r));
    const count = mockDb.state.runs.filter((r) => r.projectId === P).length;
    for (const attempt of [
      api.projects.update({ params, body: { repository: null } }),
      api.projects.update({ params, body: { board: { connectionId: jira.id, path: 'OPS' } } }),
      api.projectConnections.remove({ params: { ...params, connectionId: github.id } }),
    ]) {
      const refused = await rejection(attempt);
      expect(refused.status).toBe(409);
      expect(refused.detail).toContain(`${count} runs are still in progress`);
    }
    // The problem body carries the count (the typed client keeps only its text).
    const raw = await fetch(`http://localhost:3000/api/projects/${P}/connections/${github.id}`, { method: 'DELETE' });
    expect(raw.status).toBe(409);
    expect(await raw.json()).toMatchObject({ runsInProgress: count });
  });

  it('disconnecting a connection that serves a side clears the side, then the row is gone', async () => {
    scenarios.projectConnections('github-and-jira');
    mockDb.state.runs = mockDb.state.runs.filter((r) => r.projectId !== P);
    await api.projectConnections.remove({ params: { ...params, connectionId: jira.id } });
    await expect(api.projects.get({ params })).resolves.toMatchObject({ boardPath: null, boardConnectionId: null });
    expect((await api.projectConnections.list({ params })).map((c) => c.id)).not.toContain(jira.id);
  });

  it('connects with a form and with the App method, which checks the setup fields it declares', async () => {
    scenarios.projectConnections('no-plugin');
    const made = await api.projectConnections.connect({
      params,
      body: {
        provider: 'jira',
        method: 'api-token',
        fields: { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev', apiToken: 'tok-1' },
      },
    });
    expect(JSON.stringify(made)).not.toContain('tok-1');
    const refused = await rejection(
      api.projectConnections.requestsCreate({
        params,
        body: { provider: 'github', method: 'app', setup: { appId: 'abc', slug: 'x', privateKey: '' } },
      }),
    );
    expect(refused.status).toBe(422);
    expect(refused.errors?.map((e) => e.pointer)).toEqual(['/setup/appId', '/setup/privateKey']);
    const mismatch = await rejection(
      api.projectConnections.requestsCreate({
        params,
        body: {
          provider: 'github',
          method: 'app',
          setup: {
            appId: '1234567',
            slug: 'someone-elses',
            privateKey: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
          },
        },
      }),
    );
    expect(mismatch.errors?.map((e) => [e.pointer, e.detail])).toEqual([
      ['/setup/slug', 'This slug does not match the App ID.'],
    ]);
    const started = await api.projectConnections.requestsCreate({
      params,
      body: {
        provider: 'github',
        method: 'app',
        setup: {
          appId: '1234567',
          slug: 'harbor-labs-desk',
          privateKey: '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----',
        },
      },
    });
    expect(started.url).toMatch(/^https:/);
    const listed = await api.projectConnections.list({ params });
    expect(listed.find((c) => c.provider === 'github')?.displayValues).toEqual([
      { label: 'App ID', value: '1234567' },
      { label: 'App slug', value: 'harbor-labs-desk' },
      { label: 'Private key', value: 'set' },
    ]);
  });

  it('another project does not see a connection of this one: 404', async () => {
    scenarios.projectConnections('github-and-jira');
    const other = ids.project.invoicerWeb;
    const made = await api.projectConnections.connect({
      params,
      body: {
        provider: 'jira',
        method: 'api-token',
        fields: { site: 'https://harbor-labs.atlassian.net', email: 'kim.hale@harborlabs.dev', apiToken: 'tok-2' },
      },
    });
    const refused = await rejection(
      api.projectConnections.remove({ params: { projectId: other, connectionId: made.id } }),
    );
    expect(refused.status).toBe(404);
  });

  it('no repository: skills and resume answer 409 when the project has none', async () => {
    scenarios.projectConnections('no-plugin');
    const refused = await rejection(
      api.skills.put({
        params: { projectId: P, name: 'code-build' },
        body: { body: 'x', message: 'Update code-build' },
      }),
    );
    expect(refused.status).toBe(409);
  });
});

describe('project space fixtures', () => {
  it('gives the owner and admin roles project-audit:read and nobody else', () => {
    const holders = roleFixtures
      .filter((r) => r.permissions.some((l) => l.permission === 'project-audit:read'))
      .map((r) => r.key);
    expect(holders).toEqual(['owner', 'admin']);
  });

  it("keeps another project's id out of P's audit except in the projects of a fully visible invitation", () => {
    const other = ids.project.invoicerWeb;
    for (const e of projectAuditFixtures) {
      const rest = JSON.stringify({ ...e, projects: [] });
      expect(rest).not.toContain(other);
      expect(rest).not.toContain('invoicer-web');
      if (e.projects.some((p) => p.id === other)) {
        expect(e.action.startsWith('invitation.')).toBe(true);
        expect(e.target.label).not.toBeNull();
      }
      if (e.action.startsWith('invitation.') && e.target.label === null) {
        expect(e.projects.every((p) => p.id === P)).toBe(true);
      }
    }
    expect(otherProjectAuditFixtures.length).toBeGreaterThan(0);
  });

  it('covers a full, a redacted and an expired invitation, and more than three projects', () => {
    const inv = projectAuditFixtures.filter((e) => e.action.startsWith('invitation.'));
    expect(inv.some((e) => e.target.label !== null && e.projects.length > 3)).toBe(true);
    expect(inv.some((e) => e.target.label === null)).toBe(true);
    expect(inv.some((e) => e.action === 'invitation.expired')).toBe(true);
    for (const e of projectAuditFixtures.filter((x) => !x.action.startsWith('invitation.'))) {
      expect(e.projects).toEqual([]);
    }
  });

  it('lists the projects of every audit entry sorted by name, then id, as the API sends them', () => {
    for (const e of [...auditEntryFixtures, ...projectAuditFixtures, ...otherProjectAuditFixtures]) {
      const sorted = [...e.projects].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      expect(e.projects).toEqual(sorted);
    }
  });

  it('uses fixed seed times, newest first', () => {
    const times = projectAuditFixtures.map((e) => Date.parse(e.at));
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect(pagedProjectAuditFixtures).toHaveLength(25);
  });

  it('lists 45 eligible people, with a null handle and LIKE wildcards in names', () => {
    expect(pickerCandidateFixtures).toHaveLength(45);
    expect(pickerCandidateFixtures.some((m) => m.handle === null)).toBe(true);
    expect(pickerCandidateFixtures.some((m) => m.name.includes('%'))).toBe(true);
    expect(pickerCandidateFixtures.some((m) => m.name.includes('_'))).toBe(true);
  });

  it('holds P and another project apart in the project member fixtures', () => {
    expect(Object.keys(projectMemberFixtures).sort()).toEqual(
      [ids.project.invoicerApi, ids.project.invoicerWeb].sort(),
    );
    expect(projectMemberFixtures[P]?.some((m) => m.projectRoles.length > 1)).toBe(true);
  });
});

describe('MSW handler semantics', () => {
  it('returns 404 problem+json with x-request-id for a missing record', async () => {
    const res = await fetch('http://localhost:3000/api/projects/' + ids.project.invoicerApi + '/runs/999');
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/problem+json');
    expect(res.headers.get('x-request-id')).toMatch(/^req-mock-/);
    const e = await rejection(api.runs.byNumber({ params: { projectId: P, number: 999 } }));
    expect(e.status).toBe(404);
    expect(e.requestId).toMatch(/^req-mock-/);
  });

  it('putCredential sets, keeps and clears the address; models of another org agent is 404', async () => {
    const agentId = ids.agent.invoicerApi;
    const address = (): Promise<string | null> => api.agents.get({ params: { projectId: P } }).then((a) => a.baseUrl);
    await expect(address()).resolves.toBeNull();
    await api.agents.putCredential({
      params: { agentId },
      body: { type: 'api_key', value: 'sk-test', baseUrl: 'https://gw.example.com/anthropic' },
    });
    await expect(address()).resolves.toBe('https://gw.example.com/anthropic');
    await api.agents.putCredential({ params: { agentId }, body: { type: 'api_key', value: 'sk-test-2' } });
    await expect(address()).resolves.toBe('https://gw.example.com/anthropic');
    await api.agents.putCredential({
      params: { agentId },
      body: { type: 'api_key', value: 'sk-test-3', baseUrl: null },
    });
    await expect(address()).resolves.toBeNull();
    expect(JSON.stringify(mockDb.snapshot())).not.toContain('sk-test');
    const other = await rejection(api.agents.models({ params: { agentId: ids.agent.storefront } }));
    expect(other.status).toBe(404);
  });

  it('agents.models answers the scenario set for the agent and drops beforeCredentialSave after a save', async () => {
    const agentId = ids.agent.invoicerApi;
    scenarios.agentModels(agentId, {
      kind: 'live',
      ids: ['m-1'],
      beforeCredentialSave: { kind: 'fallback', reason: 'rejected' },
    });
    await expect(api.agents.models({ params: { agentId } })).resolves.toMatchObject({ reason: 'rejected' });
    await api.agents.putCredential({ params: { agentId }, body: { type: 'api_key', value: 'x' } });
    await expect(api.agents.models({ params: { agentId } })).resolves.toEqual({
      source: 'live',
      reason: null,
      models: [{ id: 'm-1', label: 'm-1' }],
    });
    scenarios.agentModels(agentId, { kind: 'error' });
    expect((await rejection(api.agents.models({ params: { agentId } }))).status).toBe(500);
  });

  it('agents.models drops the provider text of a fallback scenario: it is not part of the contract', async () => {
    const agentId = ids.agent.invoicerApi;
    scenarios.agentModels(agentId, { kind: 'fallback', reason: 'rejected', providerText: 'invalid x-api-key sk-test' });
    const answer = await api.agents.models({ params: { agentId } });
    expect(answer).toEqual({ source: 'builtin', reason: 'rejected', models: expect.any(Array) });
    expect(JSON.stringify(answer)).not.toContain('invalid x-api-key');
  });

  it('every agent configuration handler answers with its contracts schema', async () => {
    scenarios.agents('perAgentModels');
    const check = <T>(schema: z.ZodType<T>, value: unknown) => expect(schema.safeParse(value).success).toBe(true);
    const page = await api.agents.list({ params: { projectId: P }, query: {} });
    check(routes.agents.list.response, page);
    const codex = page.items.find((a) => a.name === 'Codex');
    if (!codex) throw new Error('Codex fixture missing');
    const created = await api.agents.create({ params: { projectId: P }, body: { provider: 'opencode', name: 'New' } });
    check(AgentDto, created);
    check(AgentDto, await api.agents.update({ params: { agentId: created.id }, body: { name: 'New 2' } }));
    check(AgentDto, await api.agents.setDefault({ params: { agentId: codex.id } }));
    check(routes.agents.test.response, await api.agents.test({ params: { agentId: codex.id } }));
    check(AgentModelsDto, await api.agents.models({ params: { agentId: codex.id } }));
    check(
      routes.agents.putCredential.response,
      await api.agents.putCredential({
        params: { agentId: codex.id },
        body: { type: 'api_key', value: 'k' },
      }),
    );
    await expect(api.agents.remove({ params: { agentId: created.id } })).resolves.toBeNull();
  });

  it('hides projects of other orgs (RLS) and switches with the active org', async () => {
    const e = await rejection(api.projects.get({ params: { projectId: ids.project.storefront } }));
    expect(e.status).toBe(404);
    mockDb.setActiveOrg(ids.org.acme);
    expect((await api.projects.list()).items.map((p) => p.name)).toEqual(['storefront']);
  });

  it('tickets.prStates answers the known refs in request order, 404 for another org, 400 for a bad ref', async () => {
    const ok = await api.tickets.prStates({ params: { projectId: P }, query: { ref: ['148', '133', '999'] } });
    expect(ok.items).toEqual([
      { ref: '148', prState: 'merged' },
      { ref: '133', prState: 'open' },
    ]);
    const other = await rejection(
      api.tickets.prStates({ params: { projectId: ids.project.storefront }, query: { ref: ['148'] } }),
    );
    expect(other.status).toBe(404);
    const res = await fetch(`http://localhost:3000/api/projects/${P}/tickets/pr-states?ref=0`);
    expect(res.status).toBe(400);
  });

  it('creates, updates and deletes rules with a 409 on a duplicate command', async () => {
    const created = await api.rules.create({
      params: { projectId: P },
      body: {
        kind: 'skill',
        trigger: { type: 'command', command: 'docs-fix', labelFilter: [], target: 'any' },
        skillName: 'code-build',
        enabled: true,
      },
    });
    // As the API: no agent means the rule follows the project default agent.
    expect(created.agentId).toBeNull();
    const dup = await rejection(
      api.rules.create({
        params: { projectId: P },
        body: {
          kind: 'skill',
          trigger: { type: 'command', command: 'code-build', labelFilter: [], target: 'issue' },
          skillName: 'code-build',
          enabled: true,
        },
      }),
    );
    expect(dup.status).toBe(409);
    expect(dup.errors).toEqual([{ pointer: '/trigger/command', detail: expect.stringContaining('code-build') }]);
    const renamed = await rejection(
      api.rules.update({
        params: { ruleId: created.id },
        body: { trigger: { type: 'command', command: 'code-review', labelFilter: [], target: 'any' } },
      }),
    );
    expect(renamed.status).toBe(409);
    await expect(api.rules.update({ params: { ruleId: created.id }, body: { enabled: false } })).resolves.toMatchObject(
      {
        enabled: false,
      },
    );
    await expect(api.rules.remove({ params: { ruleId: created.id } })).resolves.toBeNull();
    expect((await rejection(api.rules.remove({ params: { ruleId: created.id } }))).status).toBe(404);
  });

  it('creates a prompt rule and serves the prompt preview', async () => {
    const created = await api.rules.create({
      params: { projectId: P },
      body: {
        kind: 'prompt',
        trigger: { type: 'command', command: 'sweep', labelFilter: [], target: 'issue' },
        prompt: 'Sweep it.',
        enabled: true,
      },
    });
    expect(created).toMatchObject({ kind: 'prompt', prompt: 'Sweep it.', skillName: null });
    const switched = await api.rules.update({
      params: { ruleId: created.id },
      body: { kind: 'skill', skillName: 'code-build' },
    });
    expect(switched).toMatchObject({ kind: 'skill', skillName: 'code-build', prompt: null });
    const preview = await api.rules.promptPreview({ params: { projectId: P } });
    expect(() => PromptPreviewDto.parse(preview)).not.toThrow();
    expect(preview.systemLines).toHaveLength(2);
    expect(preview.systemLines[0]).toContain('harbor-labs/invoicer-api');
  });

  it('serves the prompt preview of the trigger type', async () => {
    const schedule = await api.rules.promptPreview({ params: { projectId: P }, query: { triggerType: 'schedule' } });
    expect(schedule.systemLines).toEqual([
      'Repository: harbor-labs/invoicer-api. This run was started by a schedule and has no ticket. Work in the checked-out repository.',
    ]);
    const ticket = await api.rules.promptPreview({ params: { projectId: P } });
    expect(ticket.systemLines).toHaveLength(2);
  });

  it('lists spawners filtered by trigger type', async () => {
    const schedule = await api.rules.list({ params: { projectId: P }, query: { triggerType: 'schedule' } });
    expect(schedule.total).toBe(5);
    expect(schedule.items.every((r) => r.trigger.type === 'schedule')).toBe(true);
    const command = await api.rules.list({ params: { projectId: P }, query: { triggerType: 'command' } });
    expect(command.total).toBe(7);
    expect(command.items.every((r) => r.trigger.type === 'command')).toBe(true);
  });

  it('generates schedule spawners next to the generated rules', async () => {
    applyMockLists({ rules: 2, spawners: 3 });
    await expect(api.rules.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 5 });
    const schedule = await api.rules.list({ params: { projectId: P }, query: { triggerType: 'schedule' } });
    expect(schedule.items.map((r) => r.name)).toEqual(['Spawner 01', 'Spawner 02', 'Spawner 03']);
    expect(schedule.items.map((r) => r.enabled)).toEqual([true, true, false]);
  });

  it('creates a schedule spawner with a next run, and none while it is Off', async () => {
    const body = {
      kind: 'skill',
      name: 'Daily digest',
      trigger: { type: 'schedule', cron: '0 8 * * *', timeZone: 'Asia/Saigon' },
      skillName: 'code-build',
      enabled: true,
    } as const;
    const on = await api.rules.create({ params: { projectId: P }, body });
    expect(on).toMatchObject({ name: 'Daily digest', trigger: body.trigger, paused: null });
    expect(Date.parse(on.stats.nextRunAt ?? '')).toBeGreaterThan(Date.now());
    const off = await api.rules.create({
      params: { projectId: P },
      body: { ...body, name: 'Off digest', enabled: false },
    });
    expect(off.stats.nextRunAt).toBeNull();
  });

  it('answers 400 with the name and trigger pointers for an invalid schedule spawner', async () => {
    const post = async (body: Record<string, unknown>) => {
      const res = await fetch(`http://localhost:3000/api/projects/${P}/rules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'skill', skillName: 'code-build', enabled: true, ...body }),
      });
      expect(res.status).toBe(400);
      const parsed: { errors: { pointer: string }[] } = await res.json();
      return parsed.errors.map((e) => e.pointer);
    };
    const schedule = { type: 'schedule', cron: '0 8 * * *', timeZone: 'Asia/Saigon' };
    await expect(post({ trigger: schedule })).resolves.toContain('/name');
    await expect(post({ name: 'x', trigger: { ...schedule, cron: '*/5 * * * *' } })).resolves.toContain(
      '/trigger/cron',
    );
    await expect(post({ name: 'x', trigger: { ...schedule, timeZone: 'Mars/Base' } })).resolves.toContain(
      '/trigger/timeZone',
    );
  });

  it('answers 409 on a duplicate spawner name, and a PATCH trigger replaces the trigger whole', async () => {
    const body = {
      kind: 'skill',
      trigger: { type: 'schedule', cron: '0 8 * * *', timeZone: 'Asia/Saigon' },
      skillName: 'code-build',
      enabled: true,
    } as const;
    for (const name of ['Monday report', 'code-build']) {
      const dup = await rejection(api.rules.create({ params: { projectId: P }, body: { ...body, name } }));
      expect(dup.status).toBe(409);
      expect(dup.errors).toEqual([{ pointer: '/name', detail: expect.stringContaining(name) }]);
    }
    const moved = await api.rules.update({
      params: { ruleId: spawnerIds.s1 },
      body: { trigger: { type: 'command', command: 'monday', labelFilter: [], target: 'any' } },
    });
    expect(moved.trigger).toEqual({ type: 'command', command: 'monday', labelFilter: [], target: 'any' });
    expect(moved.stats.nextRunAt).toBeNull();
    const edited = await api.rules.update({
      params: { ruleId: spawnerIds.s2 },
      body: { enabled: true, trigger: { type: 'schedule', cron: '0 3 * * *', timeZone: 'UTC' } },
    });
    expect(edited.trigger).toEqual({ type: 'schedule', cron: '0 3 * * *', timeZone: 'UTC' });
    expect(edited.stats.nextRunAt).not.toBeNull();
  });

  it('answers 409 at /name for a spawner name that differs only in case (BR-8)', async () => {
    const body = {
      kind: 'skill',
      trigger: { type: 'schedule', cron: '0 8 * * *', timeZone: 'Asia/Saigon' },
      skillName: 'code-build',
      enabled: true,
    } as const;
    for (const name of ['MONDAY REPORT', 'monday report', 'Code-Build']) {
      const dup = await rejection(api.rules.create({ params: { projectId: P }, body: { ...body, name } }));
      expect(dup.status).toBe(409);
      expect(dup.errors).toEqual([{ pointer: '/name', detail: expect.stringContaining(name) }]);
    }
    const renamed = await rejection(
      api.rules.update({ params: { ruleId: spawnerIds.s2 }, body: { name: 'MONDAY report' } }),
    );
    expect(renamed.status).toBe(409);
    expect(renamed.errors?.[0]?.pointer).toBe('/name');
  });

  it('Run now answers 202 with a ticketless manual run, then 409 while it is active', async () => {
    const { runId } = await api.rules.runNow({ params: { ruleId: spawnerIds.s1 } });
    const run = await api.runs.get({ params: { runId } });
    expect(run).toMatchObject({
      ruleId: spawnerIds.s1,
      ticket: null,
      ruleName: 'Monday report',
      triggerSource: 'manual',
      ownerUserId: ids.user.alice,
      status: 'queued',
    });
    const again = await rejection(api.rules.runNow({ params: { ruleId: spawnerIds.s1 } }));
    expect(again.status).toBe(409);
    expect(again.title).toBe('A run from this spawner is still going.');
    const res = await fetch(`http://localhost:3000/api/rules/${spawnerIds.s1}/runs`, { method: 'POST' });
    expect(res.status).toBe(409);
  });

  it('Run now works on an Off spawner, is refused with the reason while Paused, and is 422 for a command spawner', async () => {
    await expect(api.rules.runNow({ params: { ruleId: spawnerIds.s2 } })).resolves.toMatchObject({
      runId: expect.any(String),
    });
    const paused = await rejection(api.rules.runNow({ params: { ruleId: spawnerIds.s3 } }));
    expect(paused.status).toBe(409);
    expect(paused.title).toBe('This spawner is paused.');
    expect(paused.detail).toContain('suspended');
    const command = await rejection(api.rules.runNow({ params: { ruleId: ids.rule.r1 } }));
    expect(command.status).toBe(422);
  });

  it('Run now is refused with 409 and the reason for a Paused spawner whose connection needs attention or whose owner cannot run (BR-28)', async () => {
    const connection = await rejection(api.rules.runNow({ params: { ruleId: spawnerIds.s4 } }));
    expect(connection.status).toBe(409);
    expect(connection.title).toBe('This spawner is paused.');
    expect(connection.detail).toBe("The project's connection needs attention.");
    const owner = await rejection(api.rules.runNow({ params: { ruleId: spawnerIds.s5 } }));
    expect(owner.status).toBe(409);
    expect(owner.title).toBe('This spawner is paused.');
    expect(owner.detail).toBe('The spawner owner can no longer start runs.');
  });

  it('rejects an invalid body with field pointers', async () => {
    const res = await fetch(`http://localhost:3000/api/projects/${P}/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        kind: 'skill',
        trigger: { type: 'command', command: 'Bad Command', labelFilter: [], target: 'any' },
        skillName: 'x',
        enabled: true,
      }),
    });
    expect(res.status).toBe(400);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ errors: [expect.objectContaining({ pointer: '/trigger/command' })] });
  });

  it('mints the first created project id, then its agent id (e2e/mock/mock.ts FIRST_CREATED_AGENT relies on it)', async () => {
    const p = await api.projects.create({
      body: { triggerMode: 'polling' },
    });
    expect(p.id).toBe(ids.created(1));
    const agent = await api.agents.get({ params: { projectId: p.id } });
    expect(agent.id).toBe(ids.created(2));
  });

  it('a project is created with neither a repository nor a board', async () => {
    const p = await api.projects.create({ body: { triggerMode: 'webhook' } });
    expect(p).toMatchObject({ repoPath: null, boardPath: null, codeConnectionId: null, boardConnectionId: null });
  });

  it('refuses a board path that the board connection does not list, as the API does', async () => {
    const p = await api.projects.create({ body: { triggerMode: 'webhook' } });
    const err = await rejection(
      api.projects.update({
        params: { projectId: p.id },
        body: { board: { connectionId: ids.connection.harbor, path: 'harbor-labs/no-such-board' } },
      }),
    );
    expect(err.status).toBe(400);
    expect(err.errors?.[0]?.pointer).toBe('/board');
  });

  it('creates a project at setup step agent with an agent and a connection', async () => {
    const p = await api.projects.create({
      body: {
        triggerMode: 'polling',
        pollIntervalSeconds: 600,
      },
    });
    expect(p).toMatchObject({
      name: 'New project',
      setupStep: 'agent',
      pollIntervalSeconds: 600,
      counts: { needsYou: 0 },
    });
    await expect(api.projects.connection({ params: { projectId: p.id } })).resolves.toMatchObject({
      mode: 'polling',
      polling: { intervalSeconds: 600 },
    });
    const agent = await api.agents.get({ params: { projectId: p.id } });
    expect(agent.credential.set).toBe(false);
    const cred = await api.agents.putCredential({
      params: { agentId: agent.id },
      body: { type: 'api_key', value: 'sk-test' },
    });
    expect(JSON.stringify(mockDb.snapshot())).not.toContain('sk-test');
    await expect(api.agents.get({ params: { projectId: p.id } })).resolves.toMatchObject({
      credential: { set: true, type: 'api_key', updatedAt: cred.updatedAt, setBy: 'alice' },
    });
    await expect(
      api.projects.update({ params: { projectId: p.id }, body: { setupStep: 'skills', triggerMode: 'webhook' } }),
    ).resolves.toMatchObject({ setupStep: 'skills', triggerMode: 'webhook' });
    await expect(api.projects.remove({ params: { projectId: p.id } })).resolves.toBeNull();
    expect((await rejection(api.projects.get({ params: { projectId: p.id } }))).status).toBe(404);
  });

  it('words every webhook reason with a reason and a fix, naming the side and the provider', () => {
    for (const reason of WebhookNotReady.options) {
      const copy = webhookReasonCopy(reason, 'board', 'Jira');
      expect(copy.reason.length, reason).toBeGreaterThan(0);
      expect(copy.fix.length, reason).toBeGreaterThan(0);
    }
    expect(webhookReasonCopy('no_permission', 'repository', 'GitHub')).toEqual({
      reason: 'the account cannot add webhooks to this repository',
      fix: 'Reconnect with an account that can, or use Polling.',
    });
    expect(webhookReasonCopy('not_found', 'board', 'Trello').reason).toBe('Trello could not find this board');
    expect(webhookReasonCopy('secret_missing', 'board', 'x')).toEqual(
      webhookReasonCopy('deployment_not_ready', 'board', 'x'),
    );
  });

  it('gives a mixed project a code side of its own, with its own mode and interval', async () => {
    const row = mockDb.state.projects.find((p) => p.id === P);
    if (!row) throw new Error('fixture project missing');
    Object.assign(row, {
      boardConnectionId: ids.connection.dev,
      triggerMode: 'webhook',
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 600,
    });
    const conn = await api.projects.connection({ params: { projectId: P } });
    expect(conn).toMatchObject({ mode: 'webhook', code: { mode: 'polling', polling: { intervalSeconds: 600 } } });
    expect(conn.code?.webhook).toBeNull();
  });

  it('refuses Webhook on a connection that is not ready with a 400 at the side, and keeps the saved mode', async () => {
    const row = mockDb.state.projects.find((p) => p.id === P);
    if (!row) throw new Error('fixture project missing');
    Object.assign(row, { triggerMode: 'polling', codeTriggerMode: 'polling' });
    webhookMock.notConfigured = true;
    const board = await rejection(api.projects.update({ params: { projectId: P }, body: { triggerMode: 'webhook' } }));
    expect(board.status).toBe(400);
    expect(board.errors?.[0]).toMatchObject({ pointer: '/triggerMode', detail: 'webhook_not_configured' });
    const code = await rejection(
      api.projects.update({ params: { projectId: P }, body: { codeTriggerMode: 'webhook' } }),
    );
    expect(code.errors?.[0]).toMatchObject({ pointer: '/codeTriggerMode', detail: 'webhook_not_configured' });
    const saved = await api.projects.get({ params: { projectId: P } });
    expect(saved).toMatchObject({ triggerMode: 'polling', codeTriggerMode: 'polling' });
  });

  it('takes Webhook once the connection is ready, and always lets a side leave it', async () => {
    await expect(
      api.projects.update({ params: { projectId: P }, body: { triggerMode: 'webhook' } }),
    ).resolves.toMatchObject({ triggerMode: 'webhook' });
    webhookMock.notConfigured = true;
    await expect(
      api.projects.update({ params: { projectId: P }, body: { triggerMode: 'polling' } }),
    ).resolves.toMatchObject({ triggerMode: 'polling' });
  });

  it('reads each side ready or not by its own connection', async () => {
    const row = mockDb.state.projects.find((p) => p.id === P);
    if (!row) throw new Error('fixture project missing');
    Object.assign(row, { boardConnectionId: ids.connection.dev, triggerMode: 'webhook' });
    expect(await api.projects.connection({ params: { projectId: P } })).toMatchObject({
      webhookReady: { ready: true, reason: null },
    });
    webhookMock.notConfigured = true;
    const conn = await api.projects.connection({ params: { projectId: P } });
    expect(conn.webhookReady).toEqual({ ready: false, reason: 'not_configured' });
    expect(conn.code?.webhookReady).toEqual({ ready: false, reason: 'not_configured' });
  });

  describe('webhook configuration', () => {
    const connectionId = () => {
      const row = mockDb.state.projects.find((p) => p.id === P);
      if (!row?.boardConnectionId) throw new Error('fixture project has no board connection');
      return row.boardConnectionId;
    };

    it('serves the values to copy and never the secret, then reads configured after a save', async () => {
      const params = { projectId: P, connectionId: connectionId() };
      const before = await api.projectConnections.webhookConfigurationGet({ params });
      expect(before).toMatchObject({ configured: false, configuredAt: null });
      expect(before.url).toContain(params.connectionId);
      const saved = await api.projectConnections.webhookConfigurationReplace({
        params,
        body: { secret: 'a-secret-of-16-chars' },
      });
      expect(saved.configured).toBe(true);
      expect(saved.configuredAt).not.toBeNull();
      expect(JSON.stringify(saved)).not.toContain('a-secret-of-16-chars');
      expect(await api.projectConnections.webhookConfigurationGet({ params })).toMatchObject({ configured: true });
    });

    it('a saved configuration makes the connection ready for Webhook', async () => {
      webhookMock.notConfigured = true;
      const params = { projectId: P, connectionId: connectionId() };
      await rejection(api.projects.update({ params: { projectId: P }, body: { triggerMode: 'webhook' } }));
      await api.projectConnections.webhookConfigurationReplace({ params, body: { secret: 'a-secret-of-16-chars' } });
      await expect(
        api.projects.update({ params: { projectId: P }, body: { triggerMode: 'webhook' } }),
      ).resolves.toMatchObject({ triggerMode: 'webhook' });
    });

    it('refuses a secret outside 16 to 256 characters with a 400 at /secret', async () => {
      const params = { projectId: P, connectionId: connectionId() };
      const err = await rejection(
        api.projectConnections.webhookConfigurationReplace({ params, body: { secret: 'x' } }),
      );
      expect(err.status).toBe(400);
    });

    it('answers 404 for a connection of another project', async () => {
      const err = await rejection(
        api.projectConnections.webhookConfigurationGet({ params: { projectId: P, connectionId: ids.connection.acme } }),
      );
      expect(err.status).toBe(404);
    });
  });

  describe('managed webhook scenarios', () => {
    const open = (scenario: ManagedWebhookScenario = {}) => {
      applyManagedWebhookScenario(scenario);
      scenarios.projectConnections('managed-board');
      const row = mockDb.state.connections.find((c) => c.provider === 'trello-managed');
      if (!row) throw new Error('managed connection missing');
      return { projectId: P, connectionId: row.id };
    };
    const hooksOf = async (params: { projectId: string; connectionId: string }) =>
      (await api.projectConnections.webhookConfigurationGet({ params })).managed?.webhooks ?? [];

    it('adds the managed providers to the catalog only when a managed scenario is on', async () => {
      expect((await api.providers.list()).map((p) => p.id)).not.toContain('example-board');
      open();
      const listed = (await api.providers.list()).map((p) => p.id);
      expect(listed).toEqual(expect.arrayContaining(['trello-managed', 'example-board', 'acme-board']));
    });

    it('creates the webhook for the board, then removes it and falls back to polling', async () => {
      const params = open();
      expect(await hooksOf(params)).toEqual([]);
      const created = await api.projectConnections.webhookCreate({
        params: { projectId: P },
        body: { connectionId: params.connectionId },
      });
      expect(created.configured).toBe(true);
      const [hook] = created.managed?.webhooks ?? [];
      expect(hook).toMatchObject({ current: true, board: { path: 'Roadmap' } });
      await api.projectConnections.webhookRemove({ params: { projectId: P, webhookId: hook?.id ?? '' } });
      expect(await hooksOf(params)).toEqual([]);
      expect((await api.projectConnections.webhookConfigurationGet({ params })).configured).toBe(false);
    });

    it('a managed board starts on Polling, Webhook is not ready until the webhook exists, and Create makes it ready', async () => {
      const params = open();
      expect(await api.projects.connection({ params: { projectId: P } })).toMatchObject({
        mode: 'polling',
        webhookReady: { ready: false, reason: 'not_configured' },
      });
      await api.projectConnections.webhookCreate({
        params: { projectId: P },
        body: { connectionId: params.connectionId },
      });
      expect(await api.projects.connection({ params: { projectId: P } })).toMatchObject({
        mode: 'polling',
        webhookReady: { ready: true, reason: null },
      });
    });

    it('a webhook deleted in Trello makes Webhook not ready and leaves a saved Webhook mode alone', async () => {
      const params = open({ status: 'gone' });
      scenarios.projectConnections('managed-board-webhook-mode');
      await hooksOf(params);
      expect(await hooksOf(params)).toEqual([]);
      expect(await api.projects.connection({ params: { projectId: P } })).toMatchObject({
        mode: 'webhook',
        webhookReady: { ready: false, reason: 'not_configured' },
      });
    });

    it('a remove answered not found on the current board keeps the saved mode and makes Webhook not ready', async () => {
      const params = open({ status: 'active', remove: 'not-found' });
      scenarios.projectConnections('managed-board-webhook-mode');
      const [hook] = await hooksOf(params);
      await rejection(api.projectConnections.webhookRemove({ params: { projectId: P, webhookId: hook?.id ?? '' } }));
      expect(await api.projects.connection({ params: { projectId: P } })).toMatchObject({
        mode: 'webhook',
        webhookReady: { ready: false, reason: 'not_configured' },
      });
    });

    it('reads an old-board row as not current, next to the active one', async () => {
      const params = open({ status: 'active-and-old-board' });
      const hooks = await hooksOf(params);
      expect(hooks.map((h) => [h.board.path, h.current])).toEqual([
        ['Roadmap', true],
        ['Backlog', false],
      ]);
    });

    it('fails the status read once, then answers', async () => {
      const params = open({ status: 'read-fails' });
      expect((await rejection(api.projectConnections.webhookConfigurationGet({ params }))).status).toBe(503);
      expect(await hooksOf(params)).toEqual([]);
    });

    it.each([
      ['key-refused', 409],
      ['secret-missing', 422],
      ['unreachable', 422],
      ['no-answer', 503],
    ] as const)('answers a create that ends %s with %i', async (create, status) => {
      const params = open({ create });
      const err = await rejection(
        api.projectConnections.webhookCreate({ params: { projectId: P }, body: { connectionId: params.connectionId } }),
      );
      expect(err.status).toBe(status);
    });

    it('a create that finds one already there still ends with exactly one', async () => {
      const params = open({ create: 'already-there', status: 'active' });
      const made = await api.projectConnections.webhookCreate({
        params: { projectId: P },
        body: { connectionId: params.connectionId },
      });
      expect(made.managed?.webhooks).toHaveLength(1);
    });

    it('a failed remove answers once and the next succeeds; a gone one answers 404', async () => {
      const params = open({ status: 'active', remove: 'fails' });
      const [hook] = await hooksOf(params);
      const call = () => api.projectConnections.webhookRemove({ params: { projectId: P, webhookId: hook?.id ?? '' } });
      expect((await rejection(call())).status).toBe(503);
      await expect(call()).resolves.toBeNull();
      expect((await rejection(call())).status).toBe(404);
    });

    it('refuses a connect with the key, the token or no field, once each', async () => {
      const body = { provider: 'trello-managed', method: 'api-key', fields: { key: 'k', secret: 's', token: 't' } };
      const run = async (connect: ManagedWebhookScenario['connect']) => {
        open({ connect });
        return rejection(api.projectConnections.connect({ params: { projectId: P }, body }));
      };
      const key = await run('refuses-key');
      expect([key.status, key.errors?.map((e) => e.pointer)]).toEqual([400, ['/fields/key']]);
      const token = await run('refuses-token');
      expect(token.errors?.map((e) => e.pointer)).toEqual(['/fields/token']);
      const none = await run('refuses-no-field');
      expect([none.status, none.errors]).toEqual([409, undefined]);
      expect((await run('unavailable')).status).toBe(503);
      open({ connect: 'refuses-key' });
      await rejection(api.projectConnections.connect({ params: { projectId: P }, body }));
      await expect(api.projectConnections.connect({ params: { projectId: P }, body })).resolves.toMatchObject({
        provider: 'trello-managed',
      });
    });

    it('reads a connection saved without its own key as needing a reconnect', async () => {
      applyManagedWebhookScenario({});
      scenarios.projectConnections('managed-board-needs-reconnect');
      const listed = await api.projectConnections.list({ params: { projectId: P } });
      expect(listed.map((c) => [c.provider, c.health])).toEqual([['trello-managed', 'needs_reconnect']]);
    });
  });

  it('shows the warning source when a saved Webhook sits on a connection that is not ready', async () => {
    const row = mockDb.state.projects.find((p) => p.id === P);
    if (!row) throw new Error('fixture project missing');
    row.triggerMode = 'webhook';
    webhookMock.notConfigured = true;
    const conn = await api.projects.connection({ params: { projectId: P } });
    expect(conn).toMatchObject({ mode: 'webhook', webhookReady: { ready: false, reason: 'not_configured' } });
  });

  it('lists boards for the repository-only GitHub connection', async () => {
    scenarios.projectConnections('repository-only');
    const boards = await api.projectConnections.boards({
      params: {
        projectId: P,
        connectionId: projectConnectionItems.githubRepositoryOnly.id,
      },
    });
    expect(boards.length).toBeGreaterThan(0);
  });

  it('Check now on a Webhook side has nothing to poll and registers nothing: 409', async () => {
    const row = mockDb.state.projects.find((p) => p.id === P);
    if (!row) throw new Error('fixture project missing');
    row.triggerMode = 'webhook';
    const err = await rejection(api.projects.pollNow({ params: { projectId: P } }));
    expect(err.status).toBe(409);
    expect(err.message).toContain('nothing to poll');
  });

  it('commits skills with a sha check', async () => {
    const skill = await api.skills.get({ params: { projectId: P, name: 'code-review' } });
    const stale = await rejection(
      api.skills.put({
        params: { projectId: P, name: 'code-review' },
        body: { body: 'x', message: 'edit', sha: 'not-the-sha' },
      }),
    );
    expect(stale.status).toBe(409);
    const put = await api.skills.put({
      params: { projectId: P, name: 'code-review' },
      body: { body: '---\nname: code-review\ndescription: New text\n---\n', message: 'edit', sha: skill.sha },
    });
    if (put.kind !== 'commit') throw new Error('expected a direct commit');
    const { commitSha } = put;
    await expect(api.skills.get({ params: { projectId: P, name: 'code-review' } })).resolves.toMatchObject({
      sha: commitSha,
      description: 'New text',
      lastCommit: { sha: commitSha, message: 'edit' },
    });
    await expect(
      api.skills.remove({ params: { projectId: P, name: 'code-review' }, query: {} }),
    ).resolves.toMatchObject({
      kind: 'commit',
      targetBranch: 'main',
    });
    await expect(api.skills.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 3 });
  });

  it('runs.transcript pages newest-first windows oldest first and runs.stop answers 202 on a live run', async () => {
    const live = await api.runs.byNumber({ params: { projectId: P, number: 61 } });
    const paused = await api.runs.byNumber({ params: { projectId: P, number: 64 } });
    const stored = mockDb.state.runs.find((r) => r.id === live.id);
    if (!stored) throw new Error('run 61 missing');
    stored.status = 'idle';
    stored.sessionEndingAt = null;
    mockDb.state.runTranscripts[live.id] = [1, 2, 3, 4, 5, 6].map((seq) => ({
      seq,
      at: '2026-11-19T14:00:00.000Z',
      kind: 'agent' as const,
      tool: null,
      text: `message ${seq}`,
      truncated: false,
      callId: null,
      failed: false,
      format: null,
      moreLines: null,
      note: null,
      subagentEntries: 0,
      parent: seq === 6 ? 'call-1' : null,
    }));
    const page = async (query: { before?: number; limit?: number; parent?: string }) => {
      const r = await api.runs.transcript({ params: { runId: live.id }, query: { limit: 200, ...query } });
      return { seqs: r.items.map((i) => i.seq), nextBefore: r.nextBefore };
    };
    await expect(page({ limit: 2 })).resolves.toEqual({ seqs: [4, 5], nextBefore: 4 });
    await expect(page({ before: 4, limit: 2 })).resolves.toEqual({ seqs: [2, 3], nextBefore: 2 });
    await expect(page({ before: 2 })).resolves.toEqual({ seqs: [1], nextBefore: null });
    await expect(page({ parent: 'call-1' })).resolves.toEqual({ seqs: [6], nextBefore: null });
    await expect(api.runs.stop({ params: { runId: live.id } })).resolves.toBeNull();
    const refused = await rejection(api.runs.stop({ params: { runId: paused.id } }));
    expect(refused).toMatchObject({ status: 409, title: 'Only a live session can be stopped' });
  });

  it('cancels and finishes runs with 202 and 409 when already ended', async () => {
    const run61 = await api.runs.byNumber({ params: { projectId: P, number: 61 } });
    const run62 = await api.runs.byNumber({ params: { projectId: P, number: 62 } });
    const res = await fetch(`http://localhost:3000/api/runs/${run61.id}/cancel`, { method: 'POST' });
    expect(res.status).toBe(202);
    await expect(api.runs.get({ params: { runId: run61.id } })).resolves.toMatchObject({ status: 'cancelled' });
    await expect(api.runs.finish({ params: { runId: run62.id } })).resolves.toBeNull();
    await expect(api.runs.get({ params: { runId: run62.id } })).resolves.toMatchObject({
      status: 'succeeded',
      exitCode: 0,
    });
    const again = await rejection(api.runs.cancel({ params: { runId: run62.id } }));
    expect(again).toMatchObject({ status: 409, title: 'Run already ended' });
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      // Run 64 is still paused, so it still needs a person.
      counts: { needsYou: 1, running: 0, queued: 1 },
    });
  });

  it('withLastWorkingAdmin flags only the sole verified entry, none when two are verified', () => {
    const [first, second, third] = platformAdminFixtures;
    if (!first || !second || !third) throw new Error('fixtures');
    const flagged = (verified: string[]) =>
      withLastWorkingAdmin([first, second, third], new Set(verified)).map((a) => a.lastWorkingAdmin);
    expect(flagged([first.email])).toEqual([true, false, false]);
    expect(flagged([first.email, second.email])).toEqual([false, false, false]);
    expect(flagged([])).toEqual([false, false, false]);
    expect(flagged([third.email])).toEqual([false, false, true]);
  });

  it('serves me.platform from the session user flag', async () => {
    const me = mockDb.state.users[0];
    if (!me) throw new Error('no user');
    me.platformAdmin = false;
    const read = async () => (await fetch('http://localhost:3000/api/me/platform')).json();
    expect(await read()).toEqual({ platformAdmin: false });
    me.platformAdmin = true;
    expect(await read()).toEqual({ platformAdmin: true });
  });

  it('flags the sole working admin in the served list once the others are revoked', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const base = 'http://localhost:3000/api/platform/admins';
    const read = async () =>
      PlatformAdminDto.array().parse(((await (await fetch(base)).json()) as { items: unknown[] }).items);
    const before = await read();
    expect(before.every((a) => !a.lastWorkingAdmin)).toBe(true);
    const second = before.filter((a) => a.userId !== null)[1];
    if (!second) throw new Error('no second working entry');
    expect((await fetch(`${base}/${second.id}`, { method: 'DELETE' })).status).toBe(204);
    const after = await read();
    expect(after.filter((a) => a.lastWorkingAdmin).map((a) => a.userId !== null)).toEqual([true]);
  });

  it('answers 201 with the new org when a platform admin creates one', async () => {
    const admin = mockDb.state.users[0];
    if (admin) admin.platformAdmin = true;
    const res = await fetch('http://localhost:3000/api/platform/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Globex', slug: 'globex' }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ name: 'Globex', slug: 'globex' });
  });

  it('grants and revokes platform admins: repeat 200, unknown 404, last-admin 409', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const base = 'http://localhost:3000/api/platform/admins';
    const post = (email: string) =>
      fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
    const granted = platformAdminFixtures.find((a) => a.grantedBy !== null);
    if (!granted) throw new Error('no granted fixture');

    const repeat = await post(granted.email);
    expect(repeat.status).toBe(200);
    expect(await repeat.json()).toMatchObject({ id: granted.id });

    const unknown = await post('nobody@example.org');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ errors: [{ pointer: '/email' }] });

    const created = await post('alice@example.com');
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ email: 'alice@example.com', userId: ids.user.alice });

    const listed = PlatformAdminDto.array().parse(((await (await fetch(base)).json()) as { items: unknown[] }).items);
    expect(listed).toHaveLength(platformAdminFixtures.length + 1);
    let remaining = listed;
    while (remaining.filter((a) => a.userId !== null).length > 1) {
      const target = remaining.find((a) => a.userId === null) ?? remaining.find((a) => a.userId !== null);
      if (!target) throw new Error('empty');
      // Revoking the signed-in user's own row clears their flag (as the API does); sign them back in as admin.
      if (me) me.platformAdmin = true;
      expect((await fetch(`${base}/${target.id}`, { method: 'DELETE' })).status).toBe(204);
      remaining = remaining.filter((a) => a.id !== target.id);
    }
    const last = remaining.find((a) => a.userId !== null);
    if (!last) throw new Error('no working entry');
    expect((await fetch(`${base}/${last.id}`, { method: 'DELETE' })).status).toBe(409);
    const random = await fetch(`${base}/${crypto.randomUUID()}`, { method: 'DELETE' });
    expect(random.status).toBe(404);
  });

  it('answers 404 on /email when granting a seeded email that has no account, entry unchanged', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const base = 'http://localhost:3000/api/platform/admins';
    const seeded = platformAdminFixtures.find((a) => a.userId === null);
    if (!seeded) throw new Error('no accountless fixture');
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: seeded.email }),
    });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ errors: [{ pointer: '/email' }] });
    const listed = PlatformAdminDto.array().parse(((await (await fetch(base)).json()) as { items: unknown[] }).items);
    expect(listed.find((a) => a.id === seeded.id)).toMatchObject({ userId: null, email: seeded.email });
    expect(listed).toHaveLength(platformAdminFixtures.length);
  });

  it('answers 422 on /email for an unverified account, after the 404 check, and adds nothing', async () => {
    const me = mockDb.state.users[0];
    if (!me) throw new Error('no user');
    me.platformAdmin = true;
    mockDb.state.users.push({
      ...me,
      id: 'user-unverified',
      name: 'Unverified',
      email: 'unverified@example.test',
      emailVerified: false,
      handle: 'unverified',
      platformAdmin: false,
    });
    const base = 'http://localhost:3000/api/platform/admins';
    const post = (email: string) =>
      fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
    const res = await post('unverified@example.test');
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ errors: [{ pointer: '/email' }] });
    const listed = PlatformAdminDto.array().parse(((await (await fetch(base)).json()) as { items: unknown[] }).items);
    expect(listed).toHaveLength(platformAdminFixtures.length);
    expect((await post('nobody@example.org')).status).toBe(404);
  });

  it('revoking an admin row clears the platform flag of the user with that email', async () => {
    const me = mockDb.state.users[0];
    if (!me) throw new Error('no user');
    me.platformAdmin = true;
    const base = 'http://localhost:3000/api/platform/admins';
    seedPlatformAdmins([
      {
        id: crypto.randomUUID(),
        email: me.email.toLowerCase(),
        userId: me.id,
        name: me.name,
        handle: me.handle,
        grantedAt: me.createdAt,
        grantedBy: null,
        lastWorkingAdmin: false,
      },
      ...platformAdminFixtures.filter((a) => a.userId !== null),
    ]);
    const listed = PlatformAdminDto.array().parse(((await (await fetch(base)).json()) as { items: unknown[] }).items);
    const mine = listed.find((a) => a.userId === me.id);
    if (!mine) throw new Error('own row missing');
    expect((await fetch(`${base}/${mine.id}`, { method: 'DELETE' })).status).toBe(204);
    expect(me.platformAdmin).toBe(false);
  });

  it('finishes a done run, and answers 409 for a run that is only running', async () => {
    const run61 = await api.runs.byNumber({ params: { projectId: P, number: 61 } });
    const run62 = await api.runs.byNumber({ params: { projectId: P, number: 62 } });
    const row = mockDb.state.runs.find((r) => r.id === run62.id);
    if (!row) throw new Error('run 62 missing');
    row.status = 'done';
    row.agentNote = 'Export is ready';
    const done = await api.runs.get({ params: { runId: run62.id } });
    expect(done).toMatchObject({ status: 'done', agentNote: 'Export is ready', waitingOn: null });

    const notFinishable = await rejection(api.runs.finish({ params: { runId: run61.id } }));
    expect(notFinishable.status).toBe(409);
    await expect(api.runs.get({ params: { runId: run61.id } })).resolves.toMatchObject({ status: 'running' });

    await expect(api.runs.finish({ params: { runId: run62.id } })).resolves.toBeNull();
    await expect(api.runs.get({ params: { runId: run62.id } })).resolves.toMatchObject({ status: 'succeeded' });
  });

  describe('resume', () => {
    const runOf = (n: number) => api.runs.byNumber({ params: { projectId: P, number: n } });
    const resume = async (n: number) => api.runs.resume({ params: { runId: (await runOf(n)).id } });

    it('resumes a paused run: 204, queued again, pause and expiry cleared', async () => {
      const run = await runOf(64);
      expect(run).toMatchObject({ status: 'paused' });
      const res = await fetch(`http://localhost:3000/api/runs/${run.id}/resume`, { method: 'POST' });
      expect(res.status).toBe(204);
      await expect(api.runs.get({ params: { runId: run.id } })).resolves.toMatchObject({
        status: 'queued',
        pausedAt: null,
        sessionExpiresAt: null,
        finishedAt: null,
      });
      await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
        counts: { queued: 2 },
      });
    });

    it('re-opens a succeeded run whose session is still kept', async () => {
      await expect(resume(65)).resolves.toBeNull();
      await expect(runOf(65)).resolves.toMatchObject({ status: 'queued', finishedAt: null });
    });

    it('a reopened session is a flag on a succeeded run: Cancel, Stop and Finish are 409, Close session saves it with a fresh keep time', async () => {
      const before = await runOf(65);
      await resume(65);
      const row = mockDb.state.runs.find((r) => r.id === before.id);
      if (!row) throw new Error('run 65 missing');
      row.status = 'done';
      await expect(api.runs.get({ params: { runId: before.id } })).resolves.toMatchObject({
        status: 'done',
        reopenedAt: expect.any(String),
      });
      for (const call of [api.runs.cancel, api.runs.stop, api.runs.finish]) {
        expect(await rejection(call({ params: { runId: before.id } }))).toMatchObject({ status: 409 });
      }
      await expect(api.runs.closeSession({ params: { runId: before.id } })).resolves.toBeNull();
      const after = await api.runs.get({ params: { runId: before.id } });
      expect(before.sessionExpiresAt).not.toBeNull();
      expect(after).toMatchObject({ status: 'succeeded', reopenedAt: null });
      expect(Date.parse(after.sessionExpiresAt ?? '')).toBeGreaterThan(Date.parse(before.sessionExpiresAt ?? ''));
      expect(canResume(after, new Date())).toBe(true);
      // And it can be reopened and closed again.
      await expect(resume(65)).resolves.toBeNull();
    });

    it('serves an idle deadline and 2 extensions for waiting and done runs, none for the others', async () => {
      const idle = await runOf(62);
      expect(idle.sessionExtensionsLeft).toBe(2);
      expect(Date.parse(idle.idleEndsAt ?? '')).toBe(Date.parse(idle.idleSince ?? '') + idle.idleEndSeconds * 1000);
      await expect(runOf(64)).resolves.toMatchObject({ idleEndsAt: null, sessionExtensionsLeft: 0 });
    });

    it('Keep session moves the deadline to now plus the idle time, twice, then is a 409', async () => {
      const run = await runOf(62);
      const before = Date.now();
      await expect(api.runs.extendSession({ params: { runId: run.id } })).resolves.toBeNull();
      const once = await api.runs.get({ params: { runId: run.id } });
      expect(once.sessionExtensionsLeft).toBe(1);
      expect(Date.parse(once.idleEndsAt ?? '')).toBeGreaterThanOrEqual(before + once.idleEndSeconds * 1000);
      await api.runs.extendSession({ params: { runId: run.id } });
      expect(await rejection(api.runs.extendSession({ params: { runId: run.id } }))).toMatchObject({ status: 409 });
    });

    it('a started run keeps its own idle time when the project changes it, also for Keep session', async () => {
      const run = await runOf(62);
      await api.projects.update({ params: { projectId: P }, body: { idleEndSeconds: 600, pausedKeepSeconds: 7200 } });
      const kept = { idleEndSeconds: 300, pausedKeepSeconds: 7200 };
      await expect(runOf(62)).resolves.toMatchObject(kept);
      await expect(api.runs.get({ params: { runId: run.id } })).resolves.toMatchObject(kept);
      const list = await api.runs.list({ params: { projectId: P }, query: {} });
      expect(list.items.find((r) => r.id === run.id)).toMatchObject(kept);
      const before = Date.now();
      await api.runs.extendSession({ params: { runId: run.id } });
      const deadline = Date.parse((await runOf(62)).idleEndsAt ?? '');
      expect(deadline).toBeGreaterThanOrEqual(before + 300_000);
      expect(deadline).toBeLessThan(before + 600_000);
    });

    it('a queued run keeps the idle time it was created with, also once it starts', async () => {
      await api.projects.update({ params: { projectId: P }, body: { idleEndSeconds: 120 } });
      await expect(runOf(63)).resolves.toMatchObject({ startedAt: null, idleEndSeconds: 300 });
      const row = mockDb.state.runs.find((r) => r.projectId === P && r.number === 63);
      if (!row) throw new Error('run 63 missing');
      setRunStatus(row, 'starting');
      setRunStatus(row, 'idle');
      const idle = await runOf(63);
      expect(idle.idleEndSeconds).toBe(300);
      expect(Date.parse(idle.idleEndsAt ?? '')).toBe(Date.parse(idle.idleSince ?? '') + 300_000);
    });

    it('Keep session is a 409 on a run that is neither waiting nor done', async () => {
      const run = await runOf(64);
      expect(await rejection(api.runs.extendSession({ params: { runId: run.id } }))).toMatchObject({ status: 409 });
    });

    it('Close session is a 409 on a run that is not reopened', async () => {
      const run = await runOf(65);
      expect(await rejection(api.runs.closeSession({ params: { runId: run.id } }))).toMatchObject({ status: 409 });
    });

    it('Finish on a fresh Done run keeps the disk for the normal keep time', async () => {
      const row = mockDb.state.runs.find((r) => r.number === 61);
      if (!row) throw new Error('run 61 missing');
      row.status = 'done';
      await expect(api.runs.finish({ params: { runId: row.id } })).resolves.toBeNull();
      const after = await api.runs.get({ params: { runId: row.id } });
      expect(after.status).toBe('succeeded');
      expect(canResume(after, new Date())).toBe(true);
    });

    it('finishing a paused run that was resumed ends it for good, with no kept session', async () => {
      const before = await runOf(64);
      await resume(64);
      const row = mockDb.state.runs.find((r) => r.id === before.id);
      if (!row) throw new Error('run 64 missing');
      row.status = 'done';
      await expect(api.runs.finish({ params: { runId: before.id } })).resolves.toBeNull();
      const after = await api.runs.get({ params: { runId: before.id } });
      expect(after).toMatchObject({ status: 'succeeded', sessionExpiresAt: null });
      expect(canResume(after, new Date())).toBe(false);
    });

    it('a second resume is a 409 saying it is already being resumed', async () => {
      await resume(64);
      expect(await rejection(resume(64))).toMatchObject({ status: 409, title: 'This run is already being resumed' });
    });

    it('409 for an expired run, a succeeded run without a kept session and a running run', async () => {
      const message = 'Only a paused run, or a finished run whose session is still kept, can be resumed';
      expect(await rejection(resume(66))).toMatchObject({ status: 409, title: message });
      expect(await rejection(resume(60))).toMatchObject({ status: 409, title: message });
      expect(await rejection(resume(61))).toMatchObject({ status: 409, title: message });
      const kept = mockDb.state.runs.find((r) => r.number === 65);
      if (!kept) throw new Error('run 65 missing');
      kept.sessionExpiresAt = new Date(Date.now() - 1000).toISOString();
      expect(await rejection(resume(65))).toMatchObject({ status: 409, title: message });
    });

    it('409 when the project has no agent credential', async () => {
      const agent = mockDb.state.agents.find((a) => a.projectId === P);
      if (!agent) throw new Error('agent missing');
      agent.credential = { set: false, type: null, updatedAt: null, setBy: null };
      expect(await rejection(resume(64))).toMatchObject({
        status: 409,
        title: 'This project has no agent credential, so the run cannot be resumed',
      });
      await expect(runOf(64)).resolves.toMatchObject({ status: 'paused' });
    });

    it('a run of another org is not found', async () => {
      const res = await fetch('http://localhost:3000/api/runs/00000000-0000-4000-8000-00000000dead/resume', {
        method: 'POST',
      });
      expect(res.status).toBe(404);
    });
  });

  it('serves waitingOn on a running run', async () => {
    const run61 = await api.runs.byNumber({ params: { projectId: P, number: 61 } });
    const row = mockDb.state.runs.find((r) => r.id === run61.id);
    if (!row) throw new Error('run 61 missing');
    row.waitingOn = 'background';
    await expect(api.runs.get({ params: { runId: run61.id } })).resolves.toMatchObject({ waitingOn: 'background' });
  });

  describe('workspace setup', () => {
    const EMPTY = ids.project.docsSite;
    const sha256 = async (text: string) =>
      [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');

    it('serves the saved script, its versions (newest first) and the plugins; a project without a script gets null', async () => {
      await expect(api.setupScript.get({ params: { projectId: P } })).resolves.toMatchObject({ version: 1 });
      await expect(api.setupScript.get({ params: { projectId: EMPTY } })).resolves.toBeNull();
      await expect(
        api.setupScript.versions({ params: { projectId: P }, query: { page: 1, pageSize: 20 } }),
      ).resolves.toMatchObject({
        total: 1,
        items: [expect.objectContaining({ version: 1, createdBy: 'kim-hale' })],
      });
      await expect(api.setupScript.version({ params: { projectId: P, version: 1 } })).resolves.toMatchObject({
        version: 1,
        body: expect.stringContaining('set -euo pipefail'),
      });
      expect((await rejection(api.setupScript.version({ params: { projectId: P, version: 9 } }))).status).toBe(404);
      await expect(api.setup.plugins({ params: { projectId: P } })).resolves.toMatchObject({
        plugins: [{ state: 'will_install' }, { state: 'will_install' }, { state: 'will_install' }],
      });
      await expect(api.setup.plugins({ params: { projectId: EMPTY } })).resolves.toMatchObject({ plugins: [] });
      // The top-level fields follow the default agent, and only an agent that names a settings file fills them.
      const lead = mockDb.state.agents.find((a) => a.projectId === P && a.isDefault);
      if (!lead) throw new Error('the seeded project has no default agent');
      const kind = lead.provider;
      lead.provider = 'codex';
      const codexLed = await api.setup.plugins({ params: { projectId: P } });
      expect(codexLed).toMatchObject({ plugins: [], settingsPath: null, settingsError: null });
      // One entry per configured kind, the default's first, each previewed from its own config.
      expect(codexLed.agents[0]).toMatchObject({
        kind: 'codex',
        isDefault: true,
        status: 'listed',
        plugins: [{ id: 'linear@openai-curated', state: 'will_install' }],
      });
      expect(new Set(codexLed.agents.map((a) => a.kind)).size).toBe(codexLed.agents.length);
      lead.provider = kind;
      await expect(api.setupTests.latest({ params: { projectId: P } })).resolves.toBeNull();
    });

    it('puts a new version against baseVersion; a stale or wrong base is a 409; the body limit is in bytes', async () => {
      const first = await api.setupScript.put({ params: { projectId: EMPTY }, body: { body: 'a', baseVersion: null } });
      expect(first).toMatchObject({ version: 1, note: null, createdBy: 'alice' });
      const second = await api.setupScript.put({
        params: { projectId: EMPTY },
        body: { body: 'b', note: 'Second', baseVersion: 1 },
      });
      expect(second).toMatchObject({ version: 2, note: 'Second' });
      expect(
        (await rejection(api.setupScript.put({ params: { projectId: EMPTY }, body: { body: 'c', baseVersion: 1 } })))
          .status,
      ).toBe(409);
      expect(
        (await rejection(api.setupScript.put({ params: { projectId: EMPTY }, body: { body: 'c', baseVersion: null } })))
          .status,
      ).toBe(409);
      const tooBig = await rejection(
        api.setupScript.put({ params: { projectId: EMPTY }, body: { body: 'é'.repeat(32768) + 'a', baseVersion: 2 } }),
      );
      expect(tooBig).toMatchObject({
        status: 400,
        errors: [{ pointer: '/body', detail: 'Setup script is larger than 64 KiB' }],
      });
      await expect(
        api.setupScript.versions({ params: { projectId: EMPTY }, query: { page: 1, pageSize: 20 } }),
      ).resolves.toMatchObject({
        total: 2,
        items: [expect.objectContaining({ version: 2 }), expect.objectContaining({ version: 1 })],
      });
      // Page 2 of size 1 is version 1; past the end is empty with the real total.
      await expect(
        api.setupScript.versions({ params: { projectId: EMPTY }, query: { page: 2, pageSize: 1 } }),
      ).resolves.toMatchObject({ total: 2, items: [expect.objectContaining({ version: 1 })] });
      await expect(
        api.setupScript.versions({ params: { projectId: EMPTY }, query: { page: 3, pageSize: 1 } }),
      ).resolves.toMatchObject({ total: 2, items: [] });
    });

    it('state is part of the store: it does not survive a reset (no leak between tests)', async () => {
      await expect(api.setupScript.get({ params: { projectId: EMPTY } })).resolves.toBeNull();
      await expect(api.setupTests.latest({ params: { projectId: P } })).resolves.toBeNull();
      expect(mockDb.snapshot().setupScripts[EMPTY]).toBeUndefined();
    });

    it('a test carries the real sha-256 of the script and matches the current script by hash, never the text', async () => {
      const current = await api.setupScript.get({ params: { projectId: P } });
      if (!current) throw new Error('fixture script missing');
      const same = await api.setupTests.create({ params: { projectId: P }, body: { script: current.body } });
      expect(same).toMatchObject({ status: 'queued', matchesCurrentScript: true, startedBy: 'alice', exitCode: null });
      expect(same.scriptSha256).toBe(await sha256(current.body));
      expect(JSON.stringify(same)).not.toContain('set -euo');
      const draft = await api.setupTests.create({ params: { projectId: P }, body: { script: 'echo draft' } });
      expect(draft).toMatchObject({ matchesCurrentScript: false, scriptSha256: await sha256('echo draft') });
      // Creating a test ends the previous one; latest is the newest.
      expect(mockDb.state.setupTests.find((t) => t.id === same.id)?.status).toBe('ended');
      await expect(api.setupTests.latest({ params: { projectId: P } })).resolves.toMatchObject({ id: draft.id });
      // Saving the draft makes the test match the current script.
      await api.setupScript.put({ params: { projectId: P }, body: { body: 'echo draft', baseVersion: 1 } });
      await expect(api.setupTests.latest({ params: { projectId: P } })).resolves.toMatchObject({
        matchesCurrentScript: true,
      });
    });

    it('end answers 202 and marks the test ended; a missing test is a 404', async () => {
      const t = await api.setupTests.create({ params: { projectId: P }, body: { script: 'x' } });
      const res = await fetch(`http://localhost:3000/api/setup-tests/${t.id}/end`, { method: 'POST' });
      expect(res.status).toBe(202);
      await expect(api.setupTests.latest({ params: { projectId: P } })).resolves.toMatchObject({
        status: 'ended',
        endedAt: expect.any(String),
      });
      const missing = await rejection(api.setupTests.end({ params: { setupTestId: ids.created(999) } }));
      expect(missing.status).toBe(404);
    });

    it("hides other orgs' projects", async () => {
      const e = await rejection(api.setupScript.get({ params: { projectId: ids.project.storefront } }));
      expect(e.status).toBe(404);
    });
  });

  describe('project environment', () => {
    const EMPTY = ids.project.docsSite;
    const SECRET_VALUE = 'test-token-not-real-123456';
    const list = (projectId: string, kind: 'plain' | 'secret', page = 1, pageSize = 20) =>
      api.projectEnv.list({ params: { projectId }, query: { kind, page, pageSize } });
    const addVar = (name: string, value = 'v', projectId = EMPTY) =>
      api.projectEnv.createVar({ params: { projectId }, body: { name, value } });
    const addSecret = (name: string, value = SECRET_VALUE, projectId = EMPTY) =>
      api.projectEnv.createSecret({ params: { projectId }, body: { name, value, mode: 'exposed' } });
    const EXISTS = (name: string) => `${name} already exists. A name can be used once, as a variable or a secret.`;

    it('serves the fixtures per kind, secrets without a value; other projects are empty', async () => {
      const vars = await list(P, 'plain');
      expect(vars).toMatchObject({ total: 3, page: 1, pageSize: 20 });
      expect(vars.items.map((e) => e.name)).toContain('DB_HOST');
      expect(vars.items.every((e) => e.kind === 'plain' && e.value !== null)).toBe(true);
      const secrets = await list(P, 'secret');
      expect(secrets.items.map((e) => e.name)).toContain('NPM_TOKEN');
      expect(secrets).toMatchObject({ total: 2 });
      expect(secrets.items.every((e) => e.kind === 'secret' && e.value === null)).toBe(true);
      await expect(list(EMPTY, 'plain')).resolves.toMatchObject({ items: [], total: 0 });
      await expect(list(EMPTY, 'secret')).resolves.toMatchObject({ items: [], total: 0 });
    });

    it('lists in byte order of the name and pages with the real total', async () => {
      for (const name of ['abc', '_x', 'Zed', 'ABC', 'db_host']) await addVar(name);
      expect((await list(EMPTY, 'plain')).items.map((e) => e.name)).toEqual(['ABC', 'Zed', '_x', 'abc', 'db_host']);
      const second = await list(EMPTY, 'plain', 2, 2);
      expect(second).toMatchObject({ total: 5, page: 2, pageSize: 2 });
      expect(second.items.map((e) => e.name)).toEqual(['_x', 'abc']);
      await expect(list(EMPTY, 'plain', 4, 2)).resolves.toMatchObject({ items: [], total: 5 });
    });

    it('creates a variable (201) with who and when, and lists it; names are case-sensitive', async () => {
      const res = await fetch(`http://localhost:3000/api/projects/${EMPTY}/env-vars`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'DB_HOST', value: 'localhost' }),
      });
      expect(res.status).toBe(201);
      const lower = await addVar('db_host', 'lower');
      expect(lower).toMatchObject({ name: 'db_host', kind: 'plain', value: 'lower', updatedBy: expect.any(String) });
      expect((await list(EMPTY, 'plain')).items.map((e) => e.name)).toEqual(['DB_HOST', 'db_host']);
    });

    it('answers 409 with the name error when the name exists in either kind, and changes nothing', async () => {
      await addVar('DB_HOST', 'first');
      await addSecret('NPM_TOKEN');
      const cases = [
        () => addVar('DB_HOST', 'other'),
        () => addVar('NPM_TOKEN', 'x'),
        () => addSecret('DB_HOST', 'test-token-not-real-5'),
        () => addSecret('NPM_TOKEN', 'test-token-not-real-6'),
      ];
      for (const call of cases) {
        const e = await rejection(call());
        expect(e.status).toBe(409);
        expect(e.errors).toHaveLength(1);
        expect(e.errors?.[0]).toMatchObject({ pointer: '/name' });
      }
      expect((await rejection(addVar('NPM_TOKEN'))).errors?.[0]?.detail).toBe(EXISTS('NPM_TOKEN'));
      expect((await rejection(addSecret('DB_HOST'))).errors?.[0]?.detail).toBe(EXISTS('DB_HOST'));
      expect((await list(EMPTY, 'plain')).items).toMatchObject([{ name: 'DB_HOST', value: 'first' }]);
      expect((await list(EMPTY, 'secret')).items.map((e) => e.name)).toEqual(['NPM_TOKEN']);
    });

    it('answers 400 with the schema pointer for an invalid or reserved name and a short or empty secret', async () => {
      const name = await rejection(addVar('1BAD'));
      expect(name.status).toBe(400);
      expect(name.errors?.[0]?.pointer).toBe('/name');
      expect((await rejection(addVar('PATH'))).errors?.[0]).toMatchObject({
        pointer: '/name',
        detail: 'PATH is reserved: Agent Desk sets it for every run.',
      });
      expect((await rejection(addSecret('OK_NAME', '12345'))).errors?.[0]).toMatchObject({
        pointer: '/value',
        detail: 'Too short to hide in logs.',
      });
      expect((await rejection(addSecret('OK_NAME', ''))).errors?.[0]?.detail).toBe('Enter a value.');
      await expect(addSecret('OK_NAME', '123456')).resolves.toMatchObject({ name: 'OK_NAME', value: null });
    });

    it('updates a variable value; an update never creates (404 for a missing name or the other kind)', async () => {
      await addVar('DB_HOST', 'old');
      await addSecret('NPM_TOKEN');
      const put = (kind: 'Var' | 'Secret', name: string, value: string) =>
        kind === 'Var'
          ? api.projectEnv.updateVar({ params: { projectId: EMPTY, name }, body: { value } })
          : api.projectEnv.updateSecret({ params: { projectId: EMPTY, name }, body: { value } });
      await expect(put('Var', 'DB_HOST', 'new')).resolves.toMatchObject({ name: 'DB_HOST', value: 'new' });
      expect((await list(EMPTY, 'plain')).items).toMatchObject([{ name: 'DB_HOST', value: 'new' }]);
      expect((await rejection(put('Var', 'MISSING', 'x'))).status).toBe(404);
      expect((await rejection(put('Var', 'NPM_TOKEN', 'x'))).status).toBe(404);
      expect((await rejection(put('Secret', 'DB_HOST', SECRET_VALUE))).status).toBe(404);
      expect((await rejection(put('Secret', 'MISSING', SECRET_VALUE))).status).toBe(404);
      expect((await list(EMPTY, 'plain')).total).toBe(1);
      expect((await list(EMPTY, 'secret')).total).toBe(1);
    });

    it('removes by kind; a missing name or the other kind is 404', async () => {
      await addVar('DB_HOST');
      await addSecret('NPM_TOKEN');
      const p = (name: string) => ({ projectId: EMPTY, name });
      expect((await rejection(api.projectEnv.removeVar({ params: p('NPM_TOKEN') }))).status).toBe(404);
      expect((await rejection(api.projectEnv.removeSecret({ params: p('DB_HOST') }))).status).toBe(404);
      expect((await rejection(api.projectEnv.removeVar({ params: p('MISSING') }))).status).toBe(404);
      await api.projectEnv.removeVar({ params: p('DB_HOST') });
      await api.projectEnv.removeSecret({ params: p('NPM_TOKEN') });
      expect((await list(EMPTY, 'plain')).total).toBe(0);
      expect((await list(EMPTY, 'secret')).total).toBe(0);
    });

    it('never echoes or keeps a secret value: not in a response, an error, the store or its snapshot', async () => {
      const created = await addSecret('NPM_TOKEN');
      expect(created.value).toBeNull();
      const replaced = await api.projectEnv.updateSecret({
        params: { projectId: EMPTY, name: 'NPM_TOKEN' },
        body: { value: 'test-token-not-real-replaced' },
      });
      expect(replaced.value).toBeNull();
      const dup = await rejection(addSecret('NPM_TOKEN', 'test-token-not-real-dup'));
      const wire = JSON.stringify([
        created,
        replaced,
        dup.title,
        dup.detail,
        dup.errors,
        dup.message,
        await list(EMPTY, 'secret'),
      ]);
      const store = JSON.stringify(mockDb.snapshot()) + JSON.stringify(mockDb.state);
      for (const v of [SECRET_VALUE, 'test-token-not-real-replaced', 'test-token-not-real-dup']) {
        expect(wire).not.toContain(v);
        expect(store).not.toContain(v);
      }
    });

    it("answers 404 for another org's project and for an unknown one", async () => {
      expect((await rejection(list(ids.project.storefront, 'plain'))).status).toBe(404);
      expect((await rejection(addVar('X_ONE', 'v', ids.project.storefront))).status).toBe(404);
    });

    it('refuses an add at the entry cap (409) while edit and remove still work', async () => {
      applyMockLists({ env: { variables: 500, secrets: 0 } });
      const e = await rejection(addVar('ONE_MORE', 'v', P));
      expect(e.status).toBe(409);
      expect(e.title).toBe('Conflict');
      expect(e.detail).toContain('500');
      expect((await list(P, 'plain')).total).toBe(500);
      await expect(
        api.projectEnv.updateVar({ params: { projectId: P, name: 'VAR_001' }, body: { value: 'edited' } }),
      ).resolves.toMatchObject({ value: 'edited' });
      await api.projectEnv.removeVar({ params: { projectId: P, name: 'VAR_001' } });
      await expect(addVar('ONE_MORE', 'v', P)).resolves.toMatchObject({ name: 'ONE_MORE' });
    });

    it('refuses a write that would pass 256 KiB of names and values together (409 Too large)', async () => {
      const big = 'x'.repeat(8192);
      for (let i = 1; i <= 31; i += 1) await addVar(`E2E_FILL_${String(i).padStart(2, '0')}`, big);
      const e = await rejection(addVar('NEWVAR', big));
      expect(e.status).toBe(409);
      expect(e.title).toBe('Conflict');
      await addVar('SMALL', 'x');
      await addVar('GROW', 'short');
      const grow = await rejection(
        api.projectEnv.updateVar({ params: { projectId: EMPTY, name: 'GROW' }, body: { value: big } }),
      );
      expect(grow.status).toBe(409);
      expect((await list(EMPTY, 'plain', 1, 100)).items.find((x) => x.name === 'GROW')?.value).toBe('short');
    });
  });

  describe('secret modes and the exposed-secrets policy', () => {
    const EMPTY = ids.project.docsSite;
    const VALUE = 'test-token-not-real-123456';
    const gateway = { hosts: ['api.example.com'], attach: { kind: 'header' as const, name: 'Authorization' } };
    const secrets = async (projectId: string) =>
      (await api.projectEnv.list({ params: { projectId }, query: { kind: 'secret', page: 1, pageSize: 20 } })).items;
    const setPolicy = (policy: 'allowed' | 'owner_only' | 'forbidden') => {
      mockDb.state.secretPolicies[ids.org.alice] = {
        policy,
        updatedAt: '2026-12-01T09:00:00.000Z',
        updatedBy: 'alice',
      };
    };

    it('draws the invoicer secrets with their modes, a Gateway among them', async () => {
      const rows = await secrets(P);
      expect(rows.map((e) => [e.name, e.mode])).toEqual([
        ['NPM_TOKEN', 'gateway'],
        ['SENTRY_DSN', 'exposed'],
      ]);
      expect(rows[0]?.gateway?.hosts.length).toBeGreaterThan(0);
    });

    it('creates a secret with its mode and Gateway, and a plain variable without them', async () => {
      const created = await api.projectEnv.createSecret({
        params: { projectId: EMPTY },
        body: { name: 'API_KEY', value: VALUE, mode: 'gateway', gateway },
      });
      expect(created).toMatchObject({ mode: 'gateway', gateway, value: null });
      const setup = await api.projectEnv.createSecret({
        params: { projectId: EMPTY },
        body: { name: 'TOOLS_KEY', value: VALUE, mode: 'setup_only' },
      });
      expect(setup).toMatchObject({ mode: 'setup_only', gateway: null });
      const variable = await api.projectEnv.createVar({
        params: { projectId: EMPTY },
        body: { name: 'A_VAR', value: 'v' },
      });
      expect(variable).toMatchObject({ mode: null, gateway: null });
    });

    it('refuses an Exposed secret under Forbidden, and under Owner only for a caller without the org permission', async () => {
      setPolicy('forbidden');
      const refused = await rejection(
        api.projectEnv.createSecret({
          params: { projectId: EMPTY },
          body: { name: 'KEY_ONE', value: VALUE, mode: 'exposed' },
        }),
      );
      expect(refused.status).toBe(409);
      expect(refused.errors?.[0]).toMatchObject({ pointer: '/mode' });
      expect(await secrets(EMPTY)).toEqual([]);
      await expect(
        api.projectEnv.createSecret({
          params: { projectId: EMPTY },
          body: { name: 'KEY_ONE', value: VALUE, mode: 'setup_only' },
        }),
      ).resolves.toMatchObject({ mode: 'setup_only' });
      // The mock's signed-in user is an owner, who may add Exposed under Owner only.
      setPolicy('owner_only');
      await expect(
        api.projectEnv.createSecret({
          params: { projectId: EMPTY },
          body: { name: 'KEY_TWO', value: VALUE, mode: 'exposed' },
        }),
      ).resolves.toMatchObject({ mode: 'exposed' });
    });

    it('answers 400 at /value when a change sends the value somewhere new and none is given', async () => {
      const put = (name: string, body: Parameters<typeof api.projectEnv.updateSecret>[0]['body']) =>
        api.projectEnv.updateSecret({ params: { projectId: P, name }, body });
      // SENTRY_DSN is Exposed: moving it to Gateway needs the value again; to Setup only it does not.
      const needs = await rejection(put('SENTRY_DSN', { mode: 'gateway', gateway }));
      expect(needs.status).toBe(400);
      expect(needs.errors?.[0]).toMatchObject({ pointer: '/value', detail: 'Enter a value.' });
      await expect(put('SENTRY_DSN', { mode: 'setup_only' })).resolves.toMatchObject({
        mode: 'setup_only',
        value: null,
      });
      await expect(put('NPM_TOKEN', { mode: 'gateway', gateway, value: VALUE })).resolves.toMatchObject({ gateway });
    });

    it('serves the org policy as allowed with no audit fields until it is set, and saves a change', async () => {
      await expect(api.orgSecretPolicy.get({ params: { orgId: ids.org.alice } })).resolves.toEqual({
        policy: 'allowed',
        updatedAt: null,
        updatedBy: null,
      });
      const saved = await api.orgSecretPolicy.put({ params: { orgId: ids.org.alice }, body: { policy: 'forbidden' } });
      expect(saved).toMatchObject({ policy: 'forbidden', updatedBy: expect.any(String) });
      await expect(api.orgSecretPolicy.get({ params: { orgId: ids.org.alice } })).resolves.toMatchObject({
        policy: 'forbidden',
      });
    });

    it('serves the project policy for the caller, and counts Exposed secrets on the runner', async () => {
      await expect(api.projectSecretPolicy.get({ params: { projectId: P } })).resolves.toEqual({
        policy: 'allowed',
        canAddExposed: true,
      });
      setPolicy('forbidden');
      await expect(api.projectSecretPolicy.get({ params: { projectId: P } })).resolves.toEqual({
        policy: 'forbidden',
        canAddExposed: false,
      });
      const runners = await api.runners.list({ params: { projectId: P } });
      expect(runners.items.find((r) => r.isDefault)?.exposedSecrets).toBe(1);
    });
  });

  it('records requests for assertions', async () => {
    await api.projects.list();
    expect(mockDb.requests('GET', '/api/projects')).toBe(1);
  });
});

describe('scenarios', () => {
  it('signedOut makes API calls 401 and get-session null', async () => {
    scenarios.signedOut();
    expect((await rejection(api.projects.list())).status).toBe(401);
    const res = await fetch('http://localhost:3000/auth/get-session');
    expect(await res.json()).toBeNull();
  });

  it('serverError returns a 500 problem for one route only', async () => {
    scenarios.serverError('rules.update');
    const e = await rejection(api.rules.update({ params: { ruleId: ids.rule.r1 }, body: { enabled: false } }));
    expect(e.status).toBe(500);
    expect(e.requestId).toMatch(/^req-mock-/);
    await expect(api.rules.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 12 });
  });

  it('problem returns the given problem', async () => {
    scenarios.problem('runs.cancel', { status: 409, title: 'Run already ended' });
    const run = await api.runs.byNumber({ params: { projectId: P, number: 61 } });
    await expect(rejection(api.runs.cancel({ params: { runId: run.id } }))).resolves.toMatchObject({
      status: 409,
      title: 'Run already ended',
    });
  });

  it('overrides and db changes reset between tests', async () => {
    await expect(api.rules.list({ params: { projectId: P } })).resolves.toMatchObject({ total: 12 });
    await expect(api.projects.list()).resolves.toMatchObject({ total: 4 });
  });
});

describe('better-auth endpoints', () => {
  const base = 'http://localhost:3000/auth';
  const json = (path: string, body?: unknown) =>
    fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body !== undefined && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });

  it('returns the session with the active org and the user handle', async () => {
    const res = await json('/get-session');
    expect(await res.json()).toMatchObject({
      session: { userId: ids.user.alice, activeOrganizationId: ids.org.alice },
      user: { id: ids.user.alice, handle: 'alice' },
    });
  });

  it('lists orgs and sets the active one by id or slug', async () => {
    const orgs: unknown = await (await json('/organization/list')).json();
    expect(orgs).toEqual([
      expect.objectContaining({ slug: 'alice' }),
      expect.objectContaining({ id: ids.org.acme, slug: 'acme' }),
    ]);
    const set = await json('/organization/set-active', { organizationSlug: 'acme' });
    expect(await set.json()).toMatchObject({ id: ids.org.acme });
    expect(mockDb.requests('POST', '/auth/organization/set-active')).toBe(1);
    expect(await (await json('/get-session')).json()).toMatchObject({
      session: { activeOrganizationId: ids.org.acme },
    });
    const denied = await json('/organization/set-active', { organizationId: 'org-stranger' });
    expect(denied.status).toBe(403);
  });

  it('signs out and back in through the social endpoint', async () => {
    expect(await (await json('/sign-out', {})).json()).toEqual({ success: true });
    expect(await (await json('/get-session')).json()).toBeNull();
    expect((await json('/organization/list')).status).toBe(401);
    const signIn = await json('/sign-in/social', { provider: 'github', callbackURL: '/o/alice/projects' });
    expect(await signIn.json()).toEqual({ url: '/o/alice/projects', redirect: true });
    expect(await (await json('/get-session')).json()).toMatchObject({ user: { handle: 'alice' } });
  });
});

describe('runs.list linkedTickets follow the API rules', () => {
  const base = runFixtures[0];
  if (!base) throw new Error('no run fixtures');
  let seq = 0;
  /** A run of a ticket; `at` orders queuedAt (higher = newer). */
  const mk = (kind: 'issue' | 'pr', number: number, at: number, linked?: number[]): MockRun => {
    seq += 1;
    return {
      ...base,
      id: `f0000000-0000-4000-8000-${String(seq).padStart(12, '0')}`,
      number: seq,
      queuedAt: new Date(Date.UTC(2026, 10, 12, 10, at)).toISOString(),
      ticket: {
        ref: String(number),
        kind,
        title: `${kind} ${number}`,
        url: `https://github.com/o/r/${kind === 'pr' ? 'pull' : 'issues'}/${number}`,
        labels: [],
      },
      ...(linked ? { linkedIssueRefs: linked.map(String) } : {}),
    };
  };
  const refs = (run: MockRun, all: MockRun[]) => linkedTicketsFor(run, all).map((t) => `${t.kind}:${t.ref}`);

  it('with the default fixtures, run 62 (PR #148) lists issue 142 and run 60 lists PR 148', async () => {
    const list = await api.runs.list({ params: { projectId: P } });
    const of = (n: number) => list.items.find((r) => r.number === n)?.linkedTickets;
    expect(of(62)).toMatchObject([{ kind: 'issue', ref: '142', ticketRunCount: 1 }]);
    expect(of(60)).toMatchObject([{ kind: 'pr', ref: '148', ticketRunCount: 1 }]);
  });

  it('a PR whose linked issue has no runs gives []', () => {
    const pr = mk('pr', 10, 1, [5]);
    expect(refs(pr, [pr])).toEqual([]);
  });

  it('a PR run with an empty snapshot gives [] when a newer run of the PR is linked', () => {
    const issue = mk('issue', 5, 0);
    const old = mk('pr', 10, 1);
    const fresh = mk('pr', 10, 2, [5]);
    expect(refs(old, [issue, old, fresh])).toEqual([]);
    expect(refs(fresh, [issue, old, fresh])).toEqual(['issue:5']);
  });

  it('the newest linked run decides the lead', () => {
    const i5 = mk('issue', 5, 0);
    const i6 = mk('issue', 6, 0);
    const a = mk('pr', 10, 1, [5]);
    const b = mk('pr', 10, 2, [6]);
    expect(refs(b, [i5, i6, a, b])).toEqual(['issue:6']);
    expect(refs(i5, [i5, i6, a, b])).toEqual([]);
    expect(refs(i6, [i5, i6, a, b])).toEqual(['pr:10']);
  });

  it('a PR linked to two issues joins the lower one', () => {
    const i5 = mk('issue', 5, 0);
    const i6 = mk('issue', 6, 0);
    const pr = mk('pr', 10, 1, [6, 5]);
    expect(refs(pr, [i5, i6, pr])).toEqual(['issue:5']);
    expect(refs(i6, [i5, i6, pr])).toEqual([]);
  });

  it('an issue with two PRs lists them by number, and a PR lists the issue then the other PRs', () => {
    const issue = mk('issue', 5, 0);
    const p12 = mk('pr', 12, 1, [5]);
    const p10 = mk('pr', 10, 2, [5]);
    const all = [issue, p12, p10];
    expect(refs(issue, all)).toEqual(['pr:10', 'pr:12']);
    expect(refs(p12, all)).toEqual(['issue:5', 'pr:10']);
    expect(refs(p10, all)).toEqual(['issue:5', 'pr:12']);
  });

  it('a ref whose newest run is a PR is never a lead', () => {
    const asIssue = mk('issue', 5, 0);
    const asPr = mk('pr', 5, 1);
    const pr = mk('pr', 10, 2, [5]);
    expect(refs(pr, [asIssue, asPr, pr])).toEqual([]);
  });

  it('counts the runs of each linked ticket and takes title and url from its newest run', () => {
    const i1 = mk('issue', 5, 0);
    const i2 = mk('issue', 5, 1);
    const pr = mk('pr', 10, 2, [5]);
    expect(linkedTicketsFor(pr, [i1, i2, pr])).toEqual([
      {
        ref: '5',
        kind: 'issue',
        title: 'issue 5',
        url: i2.ticket?.url ?? '',
        labels: [],
        ticketSide: i2.ticketSide,
        ticketRunCount: 2,
      },
    ]);
  });

  it('every runs.list and runs.stats response parses against the contract and leaks no mock field', async () => {
    const list = await api.runs.list({ params: { projectId: P } });
    expect(() => list.items.forEach((r) => RunListItem.parse(r))).not.toThrow();
    const raw = await (await fetch(`http://localhost:3000/api/projects/${P}/runs`)).json();
    const items = z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(raw).items;
    expect(items.some((r) => 'linkedIssueRefs' in r)).toBe(false);
    const stats = await api.runs.stats({ params: { projectId: P }, query: { since: '2000-01-01T00:00:00.000Z' } });
    expect(stats.idleRun === null || RunListItem.safeParse(stats.idleRun).success).toBe(true);
  });
});

describe('platform org directory store', () => {
  const names = (q: Parameters<typeof listPlatformOrgs>[0]) => listPlatformOrgs(q).items.map((o) => o.name);
  const base = { page: 1, pageSize: PAGE_SIZE_DEFAULT };

  it('covers the directory cases in its fixtures', () => {
    const f = platformOrgDtoFixtures;
    expect(f.some((o) => o.status === 'suspended')).toBe(true);
    expect(f.some((o) => o.owner === null)).toBe(true);
    expect(f.some((o) => o.lastActivityAt === null)).toBe(true);
    expect(f.some((o) => o.name.length > 40)).toBe(true);
    expect(f.some((o) => o.name === 'Acme' && o.slug === 'acme')).toBe(true);
    expect(f.some((o) => o.name === 'Beta' && o.slug === 'beta-labs')).toBe(true);
  });
  it('searches the name, case-insensitively', () => {
    expect(names({ ...base, q: 'ACME' })).toEqual(['Acme']);
  });
  it('searches the slug', () => {
    expect(names({ ...base, q: 'labs' })).toEqual(['Beta']);
  });
  it('filters by status', () => {
    const rows = listPlatformOrgs({ ...base, status: 'suspended' }).items;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((o) => o.status === 'suspended')).toBe(true);
  });
  it('treats a percent sign as a literal, so it matches nothing', () => {
    expect(names({ ...base, q: '%' })).toEqual([]);
  });
  it('matches %, _ and a backslash as literal characters', () => {
    const add = (name: string, slug: string) =>
      addPlatformOrg({ id: crypto.randomUUID(), name, slug, createdAt: '2026-11-01T00:00:00.000Z' });
    add('Lit_Under', 'lit-under');
    add('Lit%Percent', 'lit-percent');
    add('Lit\\Back', 'lit-back');
    expect(names({ ...base, q: '_' })).toEqual(['Lit_Under']);
    expect(names({ ...base, q: '%' })).toEqual(['Lit%Percent']);
    expect(names({ ...base, q: '\\' })).toEqual(['Lit\\Back']);
  });
  it('lists newest first, breaking a tie by id', () => {
    const at = '2026-12-01T00:00:00.000Z';
    addPlatformOrg({ id: 'b8000000-0000-4000-8000-0000000000f2', name: 'Tie B', slug: 'tie-b', createdAt: at });
    addPlatformOrg({ id: 'b8000000-0000-4000-8000-0000000000f1', name: 'Tie A', slug: 'tie-a', createdAt: at });
    const rows = listPlatformOrgs({ ...base }).items;
    expect(rows.slice(0, 2).map((o) => o.name)).toEqual(['Tie A', 'Tie B']);
    const times = rows.map((o) => o.createdAt);
    expect(times).toEqual([...times].sort().reverse());
  });
  it('reads one org as a detail with no suspension yet', () => {
    const first = platformOrgDtoFixtures[0];
    if (!first) throw new Error('no fixture');
    expect(getPlatformOrg(first.id)).toMatchObject({ id: first.id, suspension: null });
  });
  it('answers 404 for an unknown org', () => {
    expect(() => getPlatformOrg('unknown')).toThrow(Problem);
    try {
      getPlatformOrg('unknown');
    } catch (e) {
      expect(e instanceof Problem && e.init.status).toBe(404);
    }
  });
  it('serves the list and the detail over HTTP', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const res = await fetch('http://localhost:3000/api/platform/orgs?q=acme');
    expect(((await res.json()) as { items: unknown[] }).items).toHaveLength(1);
    const first = platformOrgDtoFixtures[0];
    if (!first) throw new Error('no fixture');
    expect((await fetch(`http://localhost:3000/api/platform/orgs/${first.id}`)).status).toBe(200);
    expect((await fetch(`http://localhost:3000/api/platform/orgs/${crypto.randomUUID()}`)).status).toBe(404);
  });
  it('suspends and reactivates an org over HTTP, a repeat changes nothing, bad input is a 400 at /reason', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const target = platformOrgDtoFixtures.find((o) => o.status === 'active');
    if (!target) throw new Error('no active fixture');
    const url = `http://localhost:3000/api/platform/orgs/${target.id}`;
    const post = (path: string, body: unknown) =>
      fetch(`${url}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const bad = await post('suspend', { reason: '   ' });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ errors: [{ pointer: '/reason' }] });
    expect(
      (
        await fetch(`http://localhost:3000/api/platform/orgs/${crypto.randomUUID()}/suspend`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ reason: 'x' }),
        })
      ).status,
    ).toBe(404);

    const suspended = await post('suspend', { reason: ' abuse ' });
    expect(suspended.status).toBe(200);
    const detail = PlatformOrgDetailDto.parse(await suspended.json());
    expect(detail).toMatchObject({ status: 'suspended', suspension: { reason: 'abuse' } });
    expect(detail.suspendedAt).not.toBeNull();
    expect(detail.suspension?.by).toEqual({ userId: me?.id, name: me?.name, handle: me?.handle ?? null });

    const repeat = PlatformOrgDetailDto.parse(await (await post('suspend', { reason: 'second' })).json());
    expect(repeat).toEqual(detail);

    const reactivated = PlatformOrgDetailDto.parse(await (await post('reactivate', { reason: 'resolved' })).json());
    expect(reactivated).toMatchObject({ status: 'active', suspendedAt: null, suspension: null });
    expect(getPlatformOrg(target.id)).toMatchObject({ status: 'active', suspension: null });

    const reactivatedAgain = await post('reactivate', { reason: 'again' });
    expect(reactivatedAgain.status).toBe(200);
    expect(PlatformOrgDetailDto.parse(await reactivatedAgain.json())).toEqual(reactivated);
  });
  it('edits an org over HTTP: the store and the directory row change, a taken slug is 409 at /slug, equal values change nothing', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const [first, second] = platformOrgDtoFixtures;
    if (!first || !second) throw new Error('need two fixtures');
    const patch = (id: string, body: unknown) =>
      fetch(`http://localhost:3000/api/platform/orgs/${id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const empty = await patch(first.id, {});
    expect(empty.status).toBe(400);
    expect((await patch(crypto.randomUUID(), { name: 'x' })).status).toBe(404);

    const renamed = await patch(first.id, { name: 'Acme Renamed', slug: 'acme-renamed' });
    expect(renamed.status).toBe(200);
    expect(PlatformOrgDetailDto.parse(await renamed.json())).toMatchObject({
      id: first.id,
      name: 'Acme Renamed',
      slug: 'acme-renamed',
    });
    expect(getPlatformOrg(first.id)).toMatchObject({ name: 'Acme Renamed', slug: 'acme-renamed' });
    expect(getPlatformOrg(second.id)).toMatchObject({ name: second.name, slug: second.slug });
    expect(listPlatformOrgs({ ...base, q: 'acme-renamed' }).items[0]).toMatchObject({
      id: first.id,
      name: 'Acme Renamed',
    });

    const taken = await patch(first.id, { slug: second.slug });
    expect(taken.status).toBe(409);
    expect(await taken.json()).toMatchObject({ errors: [{ pointer: '/slug' }] });
    expect(getPlatformOrg(first.id).slug).toBe('acme-renamed');

    const before = getPlatformOrg(first.id);
    const same = await patch(first.id, { name: 'Acme Renamed', slug: 'acme-renamed' });
    expect(same.status).toBe(200);
    expect(PlatformOrgDetailDto.parse(await same.json())).toEqual(before);
  });
  it('keeps a suspended org suspended when it is edited', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const target = platformOrgDtoFixtures.find((o) => o.status === 'active');
    if (!target) throw new Error('no active fixture');
    setPlatformOrgStatus(target.id, 'suspended', 'abuse');
    const res = await fetch(`http://localhost:3000/api/platform/orgs/${target.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed While Suspended' }),
    });
    expect(res.status).toBe(200);
    expect(PlatformOrgDetailDto.parse(await res.json())).toMatchObject({
      name: 'Renamed While Suspended',
      status: 'suspended',
      suspension: { reason: 'abuse' },
    });
  });
  it('adds a created org to the directory with no owner', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    const res = await fetch('http://localhost:3000/api/platform/orgs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Gamma', slug: 'gamma' }),
    });
    expect(res.status).toBe(201);
    const row = listPlatformOrgs({ ...base, q: 'gamma' }).items[0];
    expect(row).toMatchObject({ name: 'Gamma', owner: null, status: 'active', memberCount: 0, projectCount: 0 });
  });
});

describe('platform.listAudit (BR-45, BR-50)', () => {
  const base = 'http://localhost:3000/api/platform/audit';
  const read = async (qs = '') =>
    PlatformAuditEntryDto.array().parse(((await (await fetch(`${base}${qs}`)).json()) as { items: unknown[] }).items);

  it('fixtures cover every action, a gone actor, a gone org, reasons and a name and slug edit', () => {
    expect(new Set(platformAuditFixtures.map((e) => e.action))).toEqual(new Set(PlatformAuditAction.options));
    expect(platformAuditFixtures.some((e) => e.actor === null)).toBe(true);
    expect(platformAuditFixtures.some((e) => e.org === null)).toBe(true);
    for (const action of ['org.suspended', 'org.reactivated'] as const) {
      expect(platformAuditFixtures.some((e) => e.action === action && e.reason !== null)).toBe(true);
    }
    expect(
      platformAuditFixtures.some(
        (e) =>
          e.action === 'org.updated' &&
          e.changes.some((c) => c.field === 'name') &&
          e.changes.some((c) => c.field === 'slug'),
      ),
    ).toBe(true);
  });

  it('lists newest first, filtered by org, by action and by both', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
    // The fixtures outgrew one default page (plugin enabled and disabled entries), so read them in one wide page.
    const all = await read('?pageSize=100');
    expect(all).toHaveLength(platformAuditFixtures.length);
    const times = all.map((e) => e.at);
    expect(times).toEqual([...times].sort().reverse());

    const orgId = platformAuditFixtures.find((e) => e.org !== null)?.org?.id ?? '';
    const byOrg = await read(`?orgId=${orgId}`);
    expect(byOrg.length).toBeGreaterThan(0);
    expect(byOrg.length).toBeLessThan(all.length);
    expect(byOrg.every((e) => e.org?.id === orgId)).toBe(true);

    const byAction = await read('?action=org.suspended');
    expect(byAction.length).toBeGreaterThan(0);
    expect(byAction.every((e) => e.action === 'org.suspended')).toBe(true);

    const both = await read(`?orgId=${orgId}&action=org.suspended`);
    expect(both.every((e) => e.org?.id === orgId && e.action === 'org.suspended')).toBe(true);
    expect(both).toEqual(byOrg.filter((e) => e.action === 'org.suspended'));
  });

  it('platformEmpty lists none', async () => {
    scenarios.platform('platformEmpty');
    expect(await read()).toEqual([]);
  });

  it('answers 403 to a user who is not a platform admin', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = false;
    expect((await fetch(base)).status).toBe(403);
  });
});

describe('platform prompt templates', () => {
  const base = 'http://localhost:3000/api/platform';
  const valid = 'Do {{ticket_url}} in {{repository}}: {{user_args}}';
  const send = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const items = async () =>
    PromptTemplateDto.array().parse(
      ((await (await send('GET', '/prompt-templates')).json()) as { items: unknown[] }).items,
    );

  beforeEach(() => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
  });

  it('lists nothing for the built-in default and a row once a custom text is created (201)', async () => {
    expect(await items()).toEqual([]);
    const res = await send('POST', '/prompt-templates', { purpose: 'ticket-execution', template: valid });
    expect(res.status).toBe(201);
    const created = PromptTemplateDto.parse(await res.json());
    expect(created.template).toBe(valid);
    expect(await items()).toEqual([created]);
  });

  it('answers 400 with the /template pointer when a placeholder is missing', async () => {
    const res = await send('POST', '/prompt-templates', { purpose: 'ticket-execution', template: 'No tokens' });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { errors: { pointer: string; detail: string }[] };
    expect(problem.errors[0]?.pointer).toBe('/template');
    expect(problem.errors[0]?.detail).toBe(
      'Missing required placeholders: {{ticket_url}}, {{repository}}, {{user_args}}',
    );
  });

  it('answers 409 to a second create', async () => {
    const body = { purpose: 'ticket-execution', template: valid };
    expect((await send('POST', '/prompt-templates', body)).status).toBe(201);
    expect((await send('POST', '/prompt-templates', body)).status).toBe(409);
  });

  it('updates (200) and deletes (204) the row, and 404s an unknown id', async () => {
    const created = PromptTemplateDto.parse(
      await (await send('POST', '/prompt-templates', { purpose: 'ticket-execution', template: valid })).json(),
    );
    const next = `${valid} again`;
    const put = await send('PUT', `/prompt-templates/${created.id}`, { template: next });
    expect(put.status).toBe(200);
    expect(PromptTemplateDto.parse(await put.json()).template).toBe(next);
    expect((await send('PUT', `/prompt-templates/${created.id}`, { template: 'x' })).status).toBe(400);
    expect((await send('DELETE', `/prompt-templates/${created.id}`)).status).toBe(204);
    expect(await items()).toEqual([]);
    expect((await send('DELETE', `/prompt-templates/${created.id}`)).status).toBe(404);
    expect((await send('PUT', `/prompt-templates/${created.id}`, { template: next })).status).toBe(404);
  });

  it('renders a preview with the sample values (200) and refuses an invalid text (400)', async () => {
    const res = await send('POST', '/prompt-previews', { template: valid });
    expect(res.status).toBe(200);
    expect(PromptPreviewResponse.parse(await res.json()).text).toBe(
      `Do ${PROMPT_PREVIEW_VALUES.ticketUrl} in ${PROMPT_PREVIEW_VALUES.repository}: ${PROMPT_PREVIEW_VALUES.userArgs}`,
    );
    expect((await send('POST', '/prompt-previews', { template: 'No tokens' })).status).toBe(400);
  });

  it('only a platform admin may call the routes (403)', async () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = false;
    expect((await send('GET', '/prompt-templates')).status).toBe(403);
    expect((await send('POST', '/prompt-previews', { template: valid })).status).toBe(403);
  });

  const scheduled = 'Tidy {{repository}}.';
  const create = async (purpose: string, template: string) =>
    PromptTemplateDto.parse(await (await send('POST', '/prompt-templates', { purpose, template })).json());
  const listOf = async (query: string) =>
    PromptTemplateDto.array().parse(
      ((await (await send('GET', `/prompt-templates${query}`)).json()) as { items: unknown[] }).items,
    );

  it('keeps one row per purpose and filters the list by purpose', async () => {
    const ticket = await create('ticket-execution', valid);
    const schedule = await create('schedule-execution', scheduled);
    expect(await listOf('?purpose=ticket-execution')).toEqual([ticket]);
    expect(await listOf('?purpose=schedule-execution')).toEqual([schedule]);
    expect(await listOf('')).toEqual([ticket, schedule]);
  });

  it('gives each purpose its own id after a delete and a new create', async () => {
    const ticket = await create('ticket-execution', valid);
    const schedule = await create('schedule-execution', scheduled);
    await send('DELETE', `/prompt-templates/${ticket.id}`);
    expect((await create('ticket-execution', valid)).id).not.toBe(schedule.id);
  });

  it("checks an update against the row's purpose (400), after the id (404)", async () => {
    const row = await create('schedule-execution', scheduled);
    const template = '{{repository}} {{ticket_url}}';
    const res = await send('PUT', `/prompt-templates/${row.id}`, { template });
    expect(res.status).toBe(400);
    const problem = (await res.json()) as { errors: { pointer: string; detail: string }[] };
    expect(problem.errors[0]).toMatchObject({
      pointer: '/template',
      detail: 'Not available in scheduled runs: {{ticket_url}}. Remove it.',
    });
    const unknown = await send('PUT', `/prompt-templates/${scheduledPromptTemplateDto.id}`, { template });
    expect(unknown.status).toBe(404);
  });

  it('renders the prompt preview of each purpose, ticket when none is named', async () => {
    const schedule = await send('POST', '/prompt-previews', { purpose: 'schedule-execution', template: scheduled });
    expect(PromptPreviewResponse.parse(await schedule.json()).text).toBe(`Tidy ${PROMPT_PREVIEW_VALUES.repository}.`);
    const ticket = await send('POST', '/prompt-previews', { template: valid });
    expect(PromptPreviewResponse.parse(await ticket.json()).text).toContain(PROMPT_PREVIEW_VALUES.ticketUrl);
  });

  describe('rows key', () => {
    afterEach(() => sessionStorage.removeItem(PROMPT_TEMPLATE_ROWS_KEY));

    it('the rows key carries created, updated and removed rows over a store reset', async () => {
      sessionStorage.setItem(PROMPT_TEMPLATE_ROWS_KEY, '[]');
      mockDb.reset();
      const me = () => {
        const user = mockDb.state.users[0];
        if (user) user.platformAdmin = true;
      };
      me();
      const created = await create('schedule-execution', scheduled);
      mockDb.reset();
      me();
      expect(await items()).toEqual([created]);

      await send('PUT', `/prompt-templates/${created.id}`, { template: `${scheduled} More.` });
      mockDb.reset();
      me();
      expect((await items()).map((r) => r.template)).toEqual([`${scheduled} More.`]);

      await send('DELETE', `/prompt-templates/${created.id}`);
      mockDb.reset();
      me();
      expect(await items()).toEqual([]);
    });

    it('without the rows key a reset starts empty', async () => {
      await create('schedule-execution', scheduled);
      mockDb.reset();
      const user = mockDb.state.users[0];
      if (user) user.platformAdmin = true;
      expect(await items()).toEqual([]);
    });
  });

  describe('scenarios', () => {
    it('scheduleCustomized starts with only the stored schedule row', async () => {
      setPromptTemplateScenario('scheduleCustomized');
      expect(await items()).toEqual([scheduledPromptTemplateDto]);
      expect(scheduledPromptTemplateDto.purpose).toBe('schedule-execution');
    });

    it('customized starts with the stored custom row', async () => {
      setPromptTemplateScenario('customized');
      expect(await items()).toEqual([promptTemplateDto]);
      expect(promptTemplateDto.template).toBe(customTemplateText);
    });

    it.each([
      ['listError', 'GET', '/prompt-templates', undefined, 500],
      ['saveServerError', 'PUT', `/prompt-templates/${promptTemplateDto.id}`, { template: valid }, 500],
      ['createConflict', 'POST', '/prompt-templates', { purpose: 'ticket-execution', template: valid }, 409],
      ['deleteNotFound', 'DELETE', `/prompt-templates/${promptTemplateDto.id}`, undefined, 404],
      ['deleteServerError', 'DELETE', `/prompt-templates/${promptTemplateDto.id}`, undefined, 500],
      ['previewError', 'POST', '/prompt-previews', { template: valid }, 500],
    ] as const)('%s answers %i on its route', async (name, method, path, body, status) => {
      setPromptTemplateScenario(name);
      expect((await send(method, path, body)).status).toBe(status);
    });

    it('slowList holds the list back and then answers it', async () => {
      setPromptTemplateScenario('slowList');
      const started = Date.now();
      expect(await items()).toEqual([]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    });
  });
});

describe('platform org projects, members and assignments (BR-24 to BR-28)', () => {
  const root = 'http://localhost:3000/api/platform/orgs';
  const org = () => {
    const found = platformOrgDtoFixtures.find((o) => o.slug === 'acme');
    if (!found) throw new Error('no acme fixture');
    return found;
  };
  const send = (path: string, method: string, body?: unknown) =>
    fetch(`${root}/${org().id}${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const PageOfMembers = z.object({ items: z.array(PlatformMemberDto) });
  const members = async () => {
    const res = await send('/members?pageSize=100', 'GET');
    return PageOfMembers.parse(await res.json()).items;
  };
  const roleId = (key: string) => {
    const role = roleFixtures.find((r) => r.key === key);
    if (!role) throw new Error(`no ${key} role`);
    return role.id;
  };
  const alice = () => {
    const found = platformMemberFixtures.find((m) => m.assignments.some((a) => a.role.key === 'owner'));
    if (!found) throw new Error('no owner member fixture');
    return found;
  };
  const unassigned = () => {
    const found = platformMemberFixtures.find((m) => m.assignments.length === 0);
    if (!found) throw new Error('no member without assignment');
    return found;
  };
  const admin = () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
  };
  const directoryOwner = () => listPlatformOrgs({ page: 1, pageSize: 100 }).items.find((o) => o.id === org().id)?.owner;

  it('has fixtures for the tabs: 25 projects, Owner (organization) with Member (Alpha), none, and no name', () => {
    for (const p of platformProjectFixtures) PlatformProjectDto.parse(p);
    expect(platformProjectFixtures).toHaveLength(25);
    const alpha = platformProjectFixtures.find((p) => p.name === 'Alpha');
    expect(alpha).toBeDefined();
    const owner = alice();
    expect(owner.assignments.some((a) => a.scope.type === 'org')).toBe(true);
    expect(
      platformMemberFixtures.some((m) =>
        m.assignments.some(
          (a) => a.role.key === 'member' && a.scope.type === 'project' && a.scope.projectId === alpha?.id,
        ),
      ),
    ).toBe(true);
    expect(unassigned().assignments).toEqual([]);
    expect(platformMemberFixtures.some((m) => m.name === '')).toBe(true);
  });

  it('pages over the 25 projects', async () => {
    admin();
    const Page = z.object({ items: z.array(PlatformProjectDto), total: z.number() });
    const first = Page.parse(await (await send('/projects?page=1', 'GET')).json());
    const second = Page.parse(await (await send('/projects?page=2', 'GET')).json());
    expect(first.items).toHaveLength(PAGE_SIZE_DEFAULT);
    expect(second.items).toHaveLength(25 - PAGE_SIZE_DEFAULT);
    expect(first.total).toBe(25);
  });

  it('lists the roles of the org', async () => {
    admin();
    const roles = z.array(RoleDto).parse(await (await send('/roles', 'GET')).json());
    expect(roles.map((r) => r.key)).toEqual(['owner', 'admin', 'member', 'viewer']);
  });

  it("shows an Owner added org-wide in that member's assignments", async () => {
    admin();
    const target = unassigned();
    const res = await send('/assignments', 'POST', {
      userId: target.userId,
      roleId: roleId('owner'),
      scope: { type: 'org' },
    });
    expect(res.status).toBe(201);
    const made = PlatformAssignmentDto.parse(await res.json());
    expect(made).toMatchObject({ userId: target.userId, role: { key: 'owner' }, scope: { type: 'org' } });
    const row = (await members()).find((m) => m.userId === target.userId);
    expect(row?.assignments.map((a) => a.id)).toEqual([made.id]);
  });

  it('answers 422 for Owner on a project, a project the org lacks, and a person who is not a member', async () => {
    admin();
    const project = platformProjectFixtures[0];
    if (!project) throw new Error('no project');
    const post = (userId: string, role: string, scope: unknown) =>
      send('/assignments', 'POST', { userId, roleId: roleId(role), scope });
    const owner = await post(alice().userId, 'owner', { type: 'project', projectId: project.id });
    expect(owner.status).toBe(422);
    expect(await owner.json()).toMatchObject({ errors: [{ pointer: '/roleId' }] });
    const noProject = await post(alice().userId, 'viewer', { type: 'project', projectId: crypto.randomUUID() });
    expect(noProject.status).toBe(422);
    expect(await noProject.json()).toMatchObject({ errors: [{ pointer: '/scope/projectId' }] });
    const stranger = await post('user-stranger', 'viewer', { type: 'org' });
    expect(stranger.status).toBe(422);
    expect(await stranger.json()).toMatchObject({ errors: [{ pointer: '/userId' }] });
    expect((await members()).flatMap((m) => m.assignments)).toHaveLength(
      platformMemberFixtures.flatMap((m) => m.assignments).length,
    );
  });

  it('removes an assignment; removing the last owner empties the directory owner', async () => {
    admin();
    expect(directoryOwner()).not.toBeNull();
    const owners = alice().assignments.filter((a) => a.role.key === 'owner');
    for (const a of owners) expect((await send(`/assignments/${a.id}`, 'DELETE')).status).toBe(204);
    const row = (await members()).find((m) => m.userId === alice().userId);
    expect(row?.assignments.some((a) => a.role.key === 'owner')).toBe(false);
    expect(directoryOwner()).toBeNull();
    expect((await send(`/assignments/${owners[0]?.id ?? ''}`, 'DELETE')).status).toBe(404);
  });

  it('makes the added Owner the directory owner when the org has none', async () => {
    admin();
    const target = unassigned();
    for (const a of alice().assignments.filter((x) => x.role.key === 'owner'))
      await send(`/assignments/${a.id}`, 'DELETE');
    await send('/assignments', 'POST', { userId: target.userId, roleId: roleId('owner'), scope: { type: 'org' } });
    expect(directoryOwner()).toMatchObject({ userId: target.userId });
  });

  it('answers 404 for an org that does not exist', async () => {
    admin();
    expect((await fetch(`${root}/${crypto.randomUUID()}/members`)).status).toBe(404);
    expect((await fetch(`${root}/${crypto.randomUUID()}/projects`)).status).toBe(404);
  });

  it('serves empty tabs on platformEmpty and for a created org', async () => {
    scenarios.platform('platformEmpty');
    const seat = mockDb.state.orgs[0];
    if (!seat) throw new Error('no org');
    addPlatformOrg({ id: seat.id, name: seat.name, slug: seat.slug, createdAt: seat.createdAt });
    const Items = z.object({ items: z.array(z.unknown()) });
    for (const tab of ['projects', 'members']) {
      expect(Items.parse(await (await fetch(`${root}/${seat.id}/${tab}`)).json()).items).toEqual([]);
    }
  });
});

describe('platform org invitations of a directory org (BR-29 to BR-31)', () => {
  const root = 'http://localhost:3000/api/platform/orgs';
  const acme = () => {
    const found = platformOrgDtoFixtures.find((o) => o.slug === 'acme');
    if (!found) throw new Error('no acme fixture');
    return found;
  };
  const call = (path: string, method = 'GET', body?: unknown) =>
    fetch(`${root}/${acme().id}/invitations${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const Items = z.object({ items: z.array(InvitationDto) });
  const list = async (status?: string) =>
    Items.parse(await (await call(status ? `?status=${status}` : '')).json()).items;

  afterEach(() => {
    vi.useRealTimers();
  });

  const seed = () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-19T14:20:00.000Z') });
    scenarios.platform('platformAdminOrgs');
  };

  it('lists one pending and one revoked invitation of Acme, which only the platform directory holds', async () => {
    seed();
    expect(mockDb.state.orgs.some((o) => o.id === acme().id)).toBe(false);
    expect((await list()).map((i) => i.status)).toEqual(['pending']);
    expect((await list('revoked')).map((i) => i.status)).toEqual(['revoked']);
    expect(await list('all')).toHaveLength(2);
  });

  it('creates, resends and revokes an invitation of Acme', async () => {
    seed();
    const owner = roleFixtures.find((r) => r.key === 'owner');
    if (!owner) throw new Error('no owner role');
    const created = await call('', 'POST', { email: 'new@example.test', roleId: owner.id, scope: { type: 'org' } });
    expect(created.status).toBe(201);
    const row = InvitationDto.parse(await created.json());
    expect(row).toMatchObject({ email: 'new@example.test', status: 'pending' });
    expect((await call(`/${row.id}/resend`, 'POST')).status).toBe(200);
    expect((await call(`/${row.id}`, 'DELETE')).status).toBe(204);
    expect((await list('revoked')).map((i) => i.email)).toContain('new@example.test');
  });

  it('still answers 404 for an org that is neither in the directory nor in the store', async () => {
    seed();
    expect((await fetch(`${root}/${crypto.randomUUID()}/invitations`)).status).toBe(404);
  });
});

describe('run usage in the mock API', () => {
  it('serves usage on run details and without the per-model split on list items', async () => {
    mockDb.reset();
    mockDb.addRuns(usageRunFixtures, {});
    expect(() => usageRunFixtures.forEach((r) => RunDto.parse(r))).not.toThrow();
    const details = usageRunFixtures.map((r) => r.usage);
    expect(details.some((u) => u?.models.length === 2)).toBe(true);
    expect(details.some((u) => u === null)).toBe(true);
    expect(details.some((u) => u?.estimatedCostUsd === null)).toBe(true);
    const list = RunListResponse.parse(await api.runs.list({ params: { projectId: P }, query: { pageSize: 100 } }));
    const withUsage = list.items.filter((r) => usageRunFixtures.some((f) => f.id === r.id));
    expect(withUsage).toHaveLength(usageRunFixtures.length);
    const raw = await (await fetch(`http://localhost:3000/api/projects/${P}/runs?pageSize=100`)).json();
    const items = z.object({ items: z.array(z.object({ usage: z.record(z.string(), z.unknown()).nullable() })) });
    for (const i of items.parse(raw).items) {
      expect(i.usage === null || !('models' in i.usage)).toBe(true);
      expect(i.usage === null || !('priceSource' in i.usage)).toBe(true);
    }
  });
});

describe('run activity in the mock API', () => {
  const activityOf = async (number = 61) => {
    const run = await api.runs.byNumber({ params: { projectId: P, number } });
    return api.runs.activity({ params: { runId: run.id } });
  };

  it('answers a run that predates the feature with empty lists and unknown capabilities (BR-22)', async () => {
    mockDb.reset();
    const a = AgentActivity.parse(await activityOf());
    expect(a).toMatchObject({
      currentTask: null,
      tasks: [],
      subagents: [],
      background: [],
      capabilities: { tasks: 'unknown', subagents: 'unknown', background: 'unknown' },
      capReached: false,
    });
  });

  it.each(['ready', 'stale'] as const)(
    'the %s scenario lists items of every kind and a declared current task',
    async (name) => {
      mockDb.reset();
      setActivityScenario(name);
      const a = AgentActivity.parse(await activityOf());
      expect(a.currentTask).toMatchObject({ source: 'declared' });
      expect(a.capabilities).toEqual({ tasks: 'reported', subagents: 'reported', background: 'reported' });
      expect([a.tasks.length, a.subagents.length, a.background.length].every((n) => n > 0)).toBe(true);
      expect(a.subagents.some((s) => s.status === 'running')).toBe(true);
      expect(a.capReached).toBe(false);
    },
  );

  it('the empty scenario is reported with nothing in it (BR-21)', async () => {
    mockDb.reset();
    setActivityScenario('empty');
    const a = AgentActivity.parse(await activityOf());
    expect(a).toMatchObject({
      currentTask: null,
      tasks: [],
      subagents: [],
      background: [],
      capabilities: { tasks: 'reported', subagents: 'reported', background: 'reported' },
    });
  });

  it('the unsupported scenario is a Codex run: plan and background not reported, subagents unnamed (BR-31)', async () => {
    mockDb.reset();
    setActivityScenario('unsupported');
    const a = AgentActivity.parse(await activityOf());
    expect(a.capabilities).toEqual({ tasks: 'unsupported', subagents: 'reported', background: 'unsupported' });
    expect(a.tasks).toEqual([]);
    expect(a.background).toEqual([]);
    expect(a.subagents.length).toBeGreaterThan(0);
    expect(a.subagents.every((s) => s.text === '')).toBe(true);
    expect(a.currentTask).toMatchObject({ source: 'declared' });
  });

  it('the cap-reached scenario sets capReached (BR-12)', async () => {
    mockDb.reset();
    setActivityScenario('cap-reached');
    expect(AgentActivity.parse(await activityOf())).toMatchObject({ capReached: true });
  });

  it('the error scenario answers 500 with a request id (BR-11)', async () => {
    mockDb.reset();
    setActivityScenario('error');
    const e = await rejection(activityOf());
    expect(e.status).toBe(500);
    expect(e.requestId).toMatch(/^req-mock-/);
  });

  it('the loading scenario never answers (BR-11)', async () => {
    mockDb.reset();
    setActivityScenario('loading');
    const outcome = await Promise.race([
      activityOf().then(() => 'answered'),
      new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 100)),
    ]);
    expect(outcome).toBe('pending');
  });

  it('a reset puts the scenario back and an unknown run is a 404', async () => {
    setActivityScenario('error');
    mockDb.reset();
    expect(AgentActivity.parse(await activityOf())).toMatchObject({ rev: 0 });
    const e = await rejection(api.runs.activity({ params: { runId: '00000000-0000-4000-8000-000000000000' } }));
    expect(e.status).toBe(404);
  });
});

describe('login methods mock', () => {
  const SETUP_CODE = 'test-setup-code-not-real';
  const root = 'http://localhost:3000/api';
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${root}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
  const asPlatformAdmin = () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
  };

  it('login plugin, login method and sign-in methods fixtures parse', () => {
    expect(loginPluginDtos.map((p) => p.id)).toEqual(['github', 'gitlab', 'google', 'keycloak', 'oidc']);
    for (const plugin of loginPluginDtos) {
      expect(() => LoginPluginDto.parse(plugin)).not.toThrow();
      expect(plugin.callbackUrl).toContain('{slug}');
    }
    expect(loginMethodDtos.length).toBeGreaterThan(1);
    for (const method of loginMethodDtos) expect(() => LoginMethodDto.parse(method)).not.toThrow();
    for (const answer of [signInMethodsGithubOnly, signInMethodsSeveral]) {
      expect(() => SignInMethodsDto.parse(answer)).not.toThrow();
    }
    expect(signInMethodsGithubOnly).toMatchObject({ setupRequired: false });
    expect(signInMethodsSeveral.methods.length).toBeGreaterThan(signInMethodsGithubOnly.methods.length);
  });

  it('first-run scenario: wrong code 403, right code lists plugins, create flips to normal', async () => {
    scenarios.loginMethods('first-run');
    const readMethods = async () => SignInMethodsDto.parse(await (await fetch(`${root}/auth-methods`)).json());
    expect(await readMethods()).toEqual({ setupRequired: true, methods: [] });

    const listPlugins = (code?: string) =>
      fetch(`${root}/login-setup/login-plugins`, code === undefined ? {} : { headers: { 'x-setup-code': code } });
    expect((await listPlugins()).status).toBe(403);
    expect((await listPlugins('wrong')).status).toBe(403);
    const listed = await listPlugins(SETUP_CODE);
    expect(listed.status).toBe(200);
    expect(LoginPluginDto.array().parse(await listed.json())).toHaveLength(5);

    const valid = {
      pluginId: 'github',
      slug: 'github',
      name: 'GitHub',
      config: { clientId: 'Iv1.test' },
      secrets: { clientSecret: 'not-a-real-secret' },
    };
    expect((await post('/login-setup/login-methods', valid, { 'x-setup-code': 'wrong' })).status).toBe(403);
    const missing = await post('/login-setup/login-methods', { ...valid, secrets: {} }, { 'x-setup-code': SETUP_CODE });
    expect(missing.status).toBe(422);
    expect(await missing.json()).toMatchObject({ errors: [{ pointer: '/secrets/clientSecret' }] });
    expect((await readMethods()).setupRequired).toBe(true);

    const created = await post('/login-setup/login-methods', valid, { 'x-setup-code': SETUP_CODE });
    expect(created.status).toBe(201);
    expect(LoginMethodDto.parse(await created.json())).toMatchObject({ slug: 'github', enabled: true });

    expect(await readMethods()).toEqual({
      setupRequired: false,
      methods: [{ id: 'github', name: 'GitHub', pluginId: 'github', logo: 'github' }],
    });
    expect((await listPlugins(SETUP_CODE)).status).toBe(404);
    expect((await post('/login-setup/login-methods', valid, { 'x-setup-code': SETUP_CODE })).status).toBe(404);
  });

  it('login methods admin routes: 422 on a missing field, 409 on a taken name or slug and on the last enabled method', async () => {
    scenarios.loginMethods('several');
    asPlatformAdmin();
    const list = async () =>
      (await (await fetch(`${root}/platform/login-methods`)).json()) as { items: LoginMethodDto[] };
    const rows = (await list()).items;
    expect(rows.map((r) => LoginMethodDto.parse(r).slug)).toEqual([...loginMethodDtos.map((m) => m.slug), 'gitlab']);

    const body = {
      pluginId: 'oidc',
      slug: 'oidc-two',
      name: 'Two SSO',
      config: { issuer: 'https://login.two.example', clientId: 'two' },
      secrets: { clientSecret: 'not-a-real-secret' },
    };
    expect((await post('/platform/login-methods', { ...body, config: { clientId: 'two' } })).status).toBe(422);
    expect((await post('/platform/login-methods', { ...body, slug: 'oidc-acme' })).status).toBe(409);
    expect((await post('/platform/login-methods', { ...body, name: 'GitHub' })).status).toBe(409);
    const created = await post('/platform/login-methods', body);
    expect(created.status).toBe(201);
    expect(LoginMethodDto.parse(await created.json())).toMatchObject({
      slug: 'oidc-two',
      secretsSet: ['clientSecret'],
    });

    scenarios.loginMethods('one');
    const [only] = (await list()).items;
    if (!only) throw new Error('scenario one has no method');
    const url = `${root}/platform/login-methods/${only.id}`;
    const off = await fetch(url, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    expect(off.status).toBe(409);
    expect((await fetch(url, { method: 'DELETE' })).status).toBe(409);
    expect((await list()).items).toHaveLength(1);
  });

  it('login methods scenarios error and forbidden answer 500 and 403 on the admin routes', async () => {
    asPlatformAdmin();
    scenarios.loginMethods('error');
    expect((await fetch(`${root}/platform/login-methods`)).status).toBe(500);
    expect((await fetch(`${root}/platform/login-plugins`)).status).toBe(500);
    scenarios.loginMethods('forbidden');
    expect((await fetch(`${root}/platform/login-methods`)).status).toBe(403);
    expect((await fetch(`${root}/platform/login-plugins`)).status).toBe(403);
  });
});

describe('plugin management mock', () => {
  const root = 'http://localhost:3000/api';
  const patch = (path: string, body: unknown) =>
    fetch(`${root}${path}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const asPlatformAdmin = () => {
    const me = mockDb.state.users[0];
    if (me) me.platformAdmin = true;
  };
  // The routes below read the mixed fixture (Codex off at the platform, OpenCode and Jira off in the org); the default
  // seed has every plugin on.
  beforeEach(() => applyPluginsScenario('mixed'));

  it('plugin setting and available plugin fixtures parse', () => {
    expect(platformPluginDtos.map((p) => p.id)).toEqual([
      'claude',
      'codex',
      'opencode',
      'github',
      'gitlab',
      'jira',
      'gemini-cli',
      'github-copilot-cli',
    ]);
    for (const row of [...platformPluginDtos, ...orgPluginDtos])
      expect(() => PluginSettingDto.parse(row)).not.toThrow();
    for (const agent of agentPluginDtos) expect(() => AgentPluginDto.parse(agent)).not.toThrow();
    expect(() => AvailablePluginsDto.parse({ agents: agentPluginDtos, connectors: providerFixtures })).not.toThrow();
  });

  it('platform routes: a write sets the row explicit, an unknown plugin is 404, a non-admin is 403', async () => {
    const denied = await fetch(`${root}/platform/plugins`);
    expect(denied.status).toBe(403);
    asPlatformAdmin();
    const rows = PluginSettingDto.array().parse(await (await fetch(`${root}/platform/plugins`)).json());
    expect(rows.find((r) => r.id === 'gitlab')).toMatchObject({ enabled: false, explicit: false });
    const saved = await patch('/platform/plugins/gitlab', { enabled: true });
    expect(saved.status).toBe(200);
    expect(PluginSettingDto.parse(await saved.json())).toMatchObject({ enabled: true, explicit: true });
    expect((await patch('/platform/plugins/nope', { enabled: true })).status).toBe(404);
    expect((await patch('/platform/plugins/gitlab', { enabled: 'yes' })).status).toBe(400);
  });

  it('org routes: only what the platform allows, 404 for another org, the effective picker set', async () => {
    const org = `${root}/orgs/${ids.org.alice}`;
    const rows = PluginSettingDto.array().parse(await (await fetch(`${org}/plugins`)).json());
    expect(rows.map((r) => r.id)).toEqual(['claude', 'opencode', 'github', 'jira']);
    expect((await patch(`/orgs/${ids.org.alice}/plugins/codex`, { enabled: true })).status).toBe(404);
    expect((await fetch(`${root}/orgs/${ids.org.acme}/plugins`)).status).toBe(404);
    const available = AvailablePluginsDto.parse(await (await fetch(`${org}/available-plugins`)).json());
    expect(available.agents.map((a) => a.id)).toEqual(['claude']);
    expect(available.connectors.map((c) => c.id)).toEqual(['github', 'trello', 'fake', 'fake-board']);
    await patch(`/orgs/${ids.org.alice}/plugins/jira`, { enabled: true });
    const after = AvailablePluginsDto.parse(await (await fetch(`${org}/available-plugins`)).json());
    expect(after.connectors.map((c) => c.id)).toEqual(['github', 'jira', 'trello', 'fake', 'fake-board']);
  });

  it('scenarios: pluginsPatchFails answers 500 with a fixed request id, pluginsError fails the reads', async () => {
    asPlatformAdmin();
    scenarios.pluginsPatchFails();
    const failed = await patch('/platform/plugins/codex', { enabled: true });
    expect(failed.status).toBe(500);
    expect(failed.headers.get('x-request-id')).toBe('req-plugins-patch');
    scenarios.pluginsError();
    expect((await fetch(`${root}/platform/plugins`)).status).toBe(500);
    expect((await fetch(`${root}/projects/${P}/available-plugins`)).status).toBe(500);
  });
});

describe('runners', () => {
  const BASE_URL = 'http://localhost:3000';
  const pageQuery = { page: 1, pageSize: 20 } as const;
  const list = (projectId = P) => api.runners.list({ params: { projectId }, query: pageQuery });
  const create = (body: { name: string; description?: string | null; sourceRunnerId?: string }) =>
    api.runners.create({ params: { projectId: P }, body });
  const byName = async (name: string) => {
    const found = (await list()).items.find((r) => r.name === name);
    if (!found) throw new Error(`no runner ${name}`);
    return found;
  };
  const NAME_TAKEN = 'A runner with this name already exists in this project';

  it('every runner, rule, run and audit fixture parses, migratedRunnerFixtures included', () => {
    const lists: [z.ZodType, unknown[]][] = [
      [RunnerDto, runnerFixtures],
      [RunnerDto, [longNameRunnerFixture]],
      [RunnerDto, migratedRunnerFixtures],
      [RuleDto, ruleFixtures],
      [RunDto, runnerRunFixtures],
      [AuditEntryDto, runnerAuditFixtures()],
    ];
    for (const [schema, items] of lists) {
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) expect(() => schema.parse(item)).not.toThrow();
    }
  });

  it("migratedRunnerFixtures is invoicer-api's one Default runner as 0082 backfills it", () => {
    expect(migratedRunnerFixtures).toHaveLength(1);
    expect(migratedRunnerFixtures[0]).toMatchObject({
      name: 'Default',
      isDefault: true,
      size: { cpuMillicores: 4000, memoryMiB: 16384 },
      variables: 3,
      secrets: 2,
      setupState: { version: 1 },
    });
  });

  it('draws the rules and runs with their runner', () => {
    const r1 = ruleFixtures.find((r) => r.id === ids.rule.r1);
    const r2 = ruleFixtures.find((r) => r.id === ids.rule.r2);
    expect(r1).toMatchObject({ runnerId: runnerIds.largeBuild, runnerName: 'Large build' });
    expect(r2).toMatchObject({ runnerId: runnerIds.default, runnerName: 'Default' });
    expect(ruleFixtures.filter((r) => r.runnerId === null)).toHaveLength(ruleFixtures.length - 2);
    const shapes = runnerRunFixtures.map((r) => r.runner);
    expect(shapes).toContainEqual(null);
    expect(shapes).toContainEqual({
      id: runnerIds.largeBuild,
      name: 'Large build',
      size: { cpuMillicores: 2000, memoryMiB: 4096 },
    });
    expect(shapes).toContainEqual({
      id: null,
      name: 'Old build box',
      size: { cpuMillicores: 2000, memoryMiB: 2048 },
    });
    expect(shapes).toContainEqual({ id: null, name: 'Old build box', size: null });
    const failed = runnerRunFixtures.filter((r) => r.failureStage === 'setup');
    expect(failed.map((r) => r.runner === null)).toContain(true);
    expect(failed.length).toBe(3);
    expect(failed.find((r) => r.runner === null)?.setupScriptVersion).not.toBeNull();
  });

  it('lists invoicer-api runners, the default first then by name, with the counts as drawn', async () => {
    const page = await list();
    expect(page.total).toBe(6);
    expect(page.items.map((r) => r.name)).toEqual([
      'Default',
      'GPU experiments',
      'Large build',
      'Nightly dependency check',
      'Nightly full regression with browser matrix and load',
      'Triage',
    ]);
    expect(page.items[0]).toMatchObject({ isDefault: true, usage: { rules: 5, blockingRuns: 1 } });
    expect(page.items[1]).toMatchObject({ aboveMaximum: true, effectiveSize: { cpuMillicores: 12000 } });
    await expect(list(ids.project.docsSite)).resolves.toMatchObject({ total: 1 });
    expect((await list(ids.project.docsSite)).items[0]).toMatchObject({ name: 'Default', isDefault: true });
  });

  it('recomputes the usage of each runner from the spawners that name it and, for the default, those on Project default', async () => {
    const usage = async () => Object.fromEntries((await list()).items.map((r) => [r.id, r.usage.rules]));
    expect(await usage()).toMatchObject({ [runnerIds.default]: 5, [runnerIds.largeBuild]: 1 });
    const follower = mockDb.state.rules.find((r) => r.runnerId === null);
    if (!follower) throw new Error('no spawner on Project default');
    follower.runnerId = runnerIds.largeBuild;
    expect(await usage()).toMatchObject({ [runnerIds.default]: 4, [runnerIds.largeBuild]: 2 });
  });

  it('gets one runner and answers 404 for an unknown one', async () => {
    await expect(api.runners.get({ params: { runnerId: runnerIds.largeBuild } })).resolves.toMatchObject({
      name: 'Large build',
      usage: { rules: 1 },
    });
    expect((await rejection(api.runners.get({ params: { runnerId: ids.created(999) } }))).status).toBe(404);
  });

  it('a runner with no size of its own takes effectiveSize from the project defaultRunnerSize', async () => {
    const project = mockDb.state.projects.find((p) => p.id === P);
    if (!project) throw new Error('no project');
    project.defaultRunnerSize = { cpuMillicores: 3000, memoryMiB: 6144 };
    const nightly = await byName('Nightly dependency check');
    expect(nightly.size).toBeNull();
    expect(nightly.effectiveSize).toEqual({ cpuMillicores: 3000, memoryMiB: 6144 });
  });

  it('creates a blank runner (201), listed by name, and a second create of the same name in any case is 409 on /name', async () => {
    const res = await fetch(`${BASE_URL}/api/projects/${P}/runners`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Alpha', description: 'First' }),
    });
    expect(res.status).toBe(201);
    const made = await byName('Alpha');
    expect(made).toMatchObject({ isDefault: false, size: null, description: 'First', variables: 0, secrets: 0 });
    expect(made.setupState).toEqual({ version: null, lastTest: null });
    const e = await rejection(create({ name: 'alpha' }));
    expect(e.status).toBe(409);
    expect(e.errors).toEqual([{ pointer: '/name', detail: NAME_TAKEN }]);
    expect((await list()).total).toBe(7);
  });

  it('refuses the 21st runner with 409 and no field', async () => {
    for (let i = 0; i < 14; i += 1) await create({ name: `Extra ${i}` });
    expect((await list()).total).toBe(20);
    const e = await rejection(create({ name: 'One too many' }));
    expect(e.status).toBe(409);
    expect(e.errors ?? []).toEqual([]);
    expect(e.detail).toBe('A project can have at most 20 runners');
  });

  it('duplicates: the copy gets the source environment and setup script, secrets without a value', async () => {
    const source = await byName('Default');
    const copy = await create({ name: 'Default copy', sourceRunnerId: source.id });
    expect(copy).toMatchObject({ variables: 3, secrets: 2, isDefault: false });
    expect(copy.setupState.version).toBe(1);
    const vars = await api.runnerEnv.list({ params: { runnerId: copy.id }, query: { kind: 'plain', ...pageQuery } });
    expect(vars.items.map((v) => v.name)).toEqual(['DB_HOST', 'LOG_LEVEL', 'REGION']);
    const secrets = await api.runnerEnv.list({
      params: { runnerId: copy.id },
      query: { kind: 'secret', ...pageQuery },
    });
    expect(secrets.items.every((s) => s.value === null)).toBe(true);
    const script = await api.runnerSetupScript.get({ params: { runnerId: copy.id } });
    expect(script?.body).toContain('set -euo pipefail');
  });

  it('duplicate: 422 on /sourceRunnerId when it is not in the project, 500 when the copy fails, nothing created', async () => {
    const e = await rejection(create({ name: 'Copy', sourceRunnerId: ids.created(998) }));
    expect(e.status).toBe(422);
    expect(e.errors?.[0]?.pointer).toBe('/sourceRunnerId');
    mockDb.state.runnerFaults.copyFails = true;
    const failed = await rejection(create({ name: 'Copy', sourceRunnerId: runnerIds.largeBuild }));
    expect(failed.status).toBe(500);
    expect((await list()).total).toBe(6);
  });

  it('duplicate is 403 without secret:update and creates nothing; a blank create still works', async () => {
    scenarios.onboarding('setupNoSecretUpdate');
    const e = await rejection(create({ name: 'Copy', sourceRunnerId: runnerIds.largeBuild }));
    expect(e.status).toBe(403);
    expect((await list()).total).toBe(6);
    await expect(create({ name: 'Blank' })).resolves.toMatchObject({ name: 'Blank' });
  });

  it('update changes name and description; a taken name is 409 on /name and the runner keeps its values', async () => {
    const triage = await byName('Triage');
    await expect(
      api.runners.update({ params: { runnerId: triage.id }, body: { name: 'Light jobs', description: null } }),
    ).resolves.toMatchObject({ name: 'Light jobs', description: null });
    const e = await rejection(api.runners.update({ params: { runnerId: triage.id }, body: { name: 'large BUILD' } }));
    expect(e.status).toBe(409);
    expect(e.errors?.[0]).toMatchObject({ pointer: '/name' });
    await expect(api.runners.get({ params: { runnerId: triage.id } })).resolves.toMatchObject({ name: 'Light jobs' });
    await expect(
      api.runners.update({ params: { runnerId: triage.id }, body: { name: 'Light jobs' } }),
    ).resolves.toMatchObject({ name: 'Light jobs' });
  });

  it('update answers a 409 with no field pointer when the fault is set', async () => {
    mockDb.state.runnerFaults.updateFails = true;
    const e = await rejection(api.runners.update({ params: { runnerId: runnerIds.triage }, body: { name: 'Other' } }));
    expect(e.status).toBe(409);
    expect(e.errors ?? []).toEqual([]);
    expect(e.title).not.toBe('');
  });

  it('size writes the store, effectiveSize follows, and null returns to the project default', async () => {
    const put = (size: { cpuMillicores: number; memoryMiB: number } | null) =>
      api.runners.size({ params: { runnerId: runnerIds.triage }, body: { size } });
    await expect(put({ cpuMillicores: 2000, memoryMiB: 4096 })).resolves.toMatchObject({
      size: { cpuMillicores: 2000, memoryMiB: 4096 },
      effectiveSize: { cpuMillicores: 2000, memoryMiB: 4096 },
      aboveMaximum: false,
    });
    await expect(api.runners.get({ params: { runnerId: runnerIds.triage } })).resolves.toMatchObject({
      size: { cpuMillicores: 2000, memoryMiB: 4096 },
    });
    await expect(put(null)).resolves.toMatchObject({
      size: null,
      effectiveSize: { cpuMillicores: 1000, memoryMiB: 2048 },
    });
  });

  it('size above the project maximum is 409 runner_over_maximum on /size/<field> and leaves the stored size', async () => {
    const e = await rejection(
      api.runners.size({
        params: { runnerId: runnerIds.triage },
        body: { size: { cpuMillicores: 9000, memoryMiB: 40000 } },
      }),
    );
    expect(e.status).toBe(409);
    expect(e.errors).toEqual([
      { pointer: '/size/cpuMillicores', detail: 'runner_over_maximum' },
      { pointer: '/size/memoryMiB', detail: 'runner_over_maximum' },
    ]);
    await expect(api.runners.get({ params: { runnerId: runnerIds.triage } })).resolves.toMatchObject({
      size: { cpuMillicores: 500, memoryMiB: 1024 },
    });
  });

  it('size without project:update is 403', async () => {
    scenarios.onboarding('setupNoProjectUpdate');
    const e = await rejection(
      api.runners.size({
        params: { runnerId: runnerIds.triage },
        body: { size: { cpuMillicores: 1000, memoryMiB: 1024 } },
      }),
    );
    expect(e.status).toBe(403);
  });

  it('keeps invoicer-api runnerSize and maxConcurrentRuns in step with its default runner: 2 / 4 and 4 at the start', async () => {
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      runnerSize: { cpuMillicores: 2000, memoryMiB: 4096 },
      maxConcurrentRuns: 4,
    });
    await api.runners.size({
      params: { runnerId: runnerIds.default },
      body: { size: { cpuMillicores: 4000, memoryMiB: 16384 } },
    });
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      runnerSize: { cpuMillicores: 4000, memoryMiB: 16384 },
      maxConcurrentRuns: 2,
    });
  });

  it('make default flips the default, mirrors its size onto the project, and the rules keep their runnerName', async () => {
    const res = await api.runners.setDefault({ params: { runnerId: runnerIds.largeBuild } });
    expect(res).toMatchObject({ isDefault: true, name: 'Large build' });
    const items = (await list()).items;
    expect(items.map((r) => r.name)[0]).toBe('Large build');
    expect(items.filter((r) => r.isDefault)).toHaveLength(1);
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      runnerSize: { cpuMillicores: 4000, memoryMiB: 8192 },
      maxConcurrentRuns: 2,
    });
    const rules = await api.rules.list({ params: { projectId: P }, query: pageQuery });
    expect(rules.items.find((r) => r.id === ids.rule.r2)).toMatchObject({ runnerName: 'Default' });
    // The environment follows the runner, not the default flag.
    const env = await api.projectEnv.list({ params: { projectId: P }, query: { kind: 'plain', ...pageQuery } });
    expect(env.items.map((e) => e.name)).toEqual(await largeBuildVars());
  });

  async function largeBuildVars() {
    const l = await api.runnerEnv.list({
      params: { runnerId: runnerIds.largeBuild },
      query: { kind: 'plain', ...pageQuery },
    });
    return l.items.map((e) => e.name);
  }

  it('make default failure answers a problem with a title and changes nothing', async () => {
    mockDb.state.runnerFaults.makeDefaultFails = true;
    const e = await rejection(api.runners.setDefault({ params: { runnerId: runnerIds.largeBuild } }));
    expect(e.status).toBe(500);
    expect(e.title).toBe('The default runner could not be changed');
    expect((await byName('Default')).isDefault).toBe(true);
  });

  it('delete: the default is 409, a runner a spawner picks is 409 naming the spawners, a runner with a live run is 409', async () => {
    const del = (runnerId: string) => api.runners.remove({ params: { runnerId } });
    const d = await rejection(del(runnerIds.default));
    expect(d.status).toBe(409);
    expect(d.detail).toBe('This is the default runner. Make another runner the default first.');
    const picked = await rejection(del(runnerIds.largeBuild));
    expect(picked.status).toBe(409);
    expect(picked.detail).toContain('code-build');
    const live = mockDb.state.runs.find((r) => r.projectId === P && r.status === 'running');
    if (!live) throw new Error('no live run');
    live.runner = { id: runnerIds.gpu, name: 'GPU experiments', size: null };
    const going = await rejection(del(runnerIds.gpu));
    expect(going.status).toBe(409);
    expect(going.detail).toContain(`Run ${live.number}`);
    expect((await list()).total).toBe(6);
  });

  it('delete removes a free runner (204), keeps finished runs by name, and drops its environment', async () => {
    const finished = mockDb.state.runs.find((r) => r.projectId === P && r.status === 'succeeded');
    if (!finished) throw new Error('no finished run');
    finished.runner = { id: runnerIds.triage, name: 'Triage', size: null };
    const res = await fetch(`${BASE_URL}/api/runners/${runnerIds.triage}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect((await list()).items.map((r) => r.name)).not.toContain('Triage');
    expect(finished.runner).toEqual({ id: null, name: 'Triage', size: null });
    expect((await rejection(api.runners.get({ params: { runnerId: runnerIds.triage } }))).status).toBe(404);
  });

  it("a runner of another project is never served from this project's list", async () => {
    const other = (await list(ids.project.docsSite)).items[0];
    if (!other) throw new Error('no runner');
    expect((await list()).items.map((r) => r.id)).not.toContain(other.id);
  });

  it('environment and setup script are kept per runner', async () => {
    const a = runnerIds.largeBuild;
    const b = runnerIds.gpu;
    await api.runnerEnv.createVar({ params: { runnerId: a }, body: { name: 'ONLY_ON_A', value: '1' } });
    const onB = await api.runnerEnv.list({ params: { runnerId: b }, query: { kind: 'plain', ...pageQuery } });
    expect(onB.items.map((e) => e.name)).not.toContain('ONLY_ON_A');
    expect((await api.runners.get({ params: { runnerId: a } })).variables).toBe(3);
    await api.runnerEnv.createSecret({
      params: { runnerId: a },
      body: { name: 'TOKEN_A', value: 'x-fake', mode: 'exposed' },
    });
    expect((await api.runners.get({ params: { runnerId: a } })).secrets).toBe(2);
    await expect(
      api.runnerEnv.updateVar({ params: { runnerId: a, name: 'ONLY_ON_A' }, body: { value: '2' } }),
    ).resolves.toMatchObject({ value: '2' });
    await api.runnerEnv.removeVar({ params: { runnerId: a, name: 'ONLY_ON_A' } });
    expect((await api.runners.get({ params: { runnerId: a } })).variables).toBe(2);
    await expect(
      api.runnerEnv.updateSecret({ params: { runnerId: a, name: 'TOKEN_A' }, body: { value: 'y-fake' } }),
    ).resolves.toMatchObject({ value: null });
    await api.runnerEnv.removeSecret({ params: { runnerId: a, name: 'TOKEN_A' } });

    const saved = await api.runnerSetupScript.put({
      params: { runnerId: a },
      body: { body: 'echo hi', baseVersion: 2 },
    });
    expect(saved.version).toBe(3);
    expect((await api.runners.get({ params: { runnerId: a } })).setupState.version).toBe(3);
    expect((await api.runners.get({ params: { runnerId: b } })).setupState.version).toBe(1);
    const versions = await api.runnerSetupScript.versions({ params: { runnerId: a }, query: pageQuery });
    expect(versions.items.map((v) => v.version)).toEqual([3, 2, 1]);
    await expect(api.runnerSetupScript.version({ params: { runnerId: a, version: 3 } })).resolves.toMatchObject({
      body: 'echo hi',
    });
    const stale = await rejection(
      api.runnerSetupScript.put({ params: { runnerId: a }, body: { body: 'x', baseVersion: 1 } }),
    );
    expect(stale.status).toBe(409);
  });

  it("refuses a setup test with 409 while the agent's plugin is turned off", async () => {
    await api.orgPlugins.update({ params: { orgId: ids.org.alice, pluginId: 'claude' }, body: { enabled: false } });
    await expect(api.setupTests.create({ params: { projectId: P }, body: { script: 'echo' } })).rejects.toMatchObject({
      status: 409,
    });
  });

  it("a setup test is kept per runner and shows in that runner's setupState", async () => {
    const test = await api.runnerSetupTests.create({
      params: { runnerId: runnerIds.triage },
      body: { script: 'echo' },
    });
    expect(test.runnerId).toBe(runnerIds.triage);
    await expect(api.runnerSetupTests.latest({ params: { runnerId: runnerIds.triage } })).resolves.toMatchObject({
      id: test.id,
    });
    await expect(api.runnerSetupTests.latest({ params: { runnerId: runnerIds.gpu } })).resolves.toBeNull();
    expect((await api.runners.get({ params: { runnerId: runnerIds.triage } })).setupState.lastTest?.status).toBe(
      'queued',
    );
  });

  it('compat project routes act on the default runner', async () => {
    await api.projectEnv.createVar({ params: { projectId: P }, body: { name: 'COMPAT', value: '1' } });
    const def = await byName('Default');
    expect(def.variables).toBe(4);
    const onRunner = await api.runnerEnv.list({ params: { runnerId: def.id }, query: { kind: 'plain', ...pageQuery } });
    expect(onRunner.items.map((e) => e.name)).toContain('COMPAT');
    await api.projects.update({
      params: { projectId: P },
      body: { runnerSize: { cpuMillicores: 3000, memoryMiB: 8192 } },
    });
    await expect(api.runners.get({ params: { runnerId: def.id } })).resolves.toMatchObject({
      size: { cpuMillicores: 3000, memoryMiB: 8192 },
    });
    const test = await api.setupTests.create({ params: { projectId: P }, body: { script: 'echo' } });
    expect(test.runnerId).toBe(def.id);
  });

  it('a spawner picks a runner of the project (422 on /runnerId otherwise) and keeps its name when the default moves', async () => {
    const r3 = ids.rule.r3;
    await expect(
      api.rules.update({ params: { ruleId: r3 }, body: { runnerId: runnerIds.gpu } }),
    ).resolves.toMatchObject({ runnerId: runnerIds.gpu, runnerName: 'GPU experiments' });
    const e = await rejection(api.rules.update({ params: { ruleId: r3 }, body: { runnerId: ids.created(997) } }));
    expect(e.status).toBe(422);
    expect(e.errors?.[0]?.pointer).toBe('/runnerId');
    await expect(api.rules.update({ params: { ruleId: r3 }, body: { runnerId: null } })).resolves.toMatchObject({
      runnerId: null,
      runnerName: null,
    });
  });

  it('scenario runners-migrated leaves invoicer-api one Default runner with its pre-upgrade values', async () => {
    expect(RUNNERS_SCENARIO_KEY).toBe('agentdesk.mock.runners');
    applyRunnersScenario('runners-migrated');
    const page = await list();
    expect(page.items.map((r) => r.name)).toEqual(['Default']);
    expect(page.items[0]).toMatchObject({
      size: { cpuMillicores: 4000, memoryMiB: 16384 },
      variables: 3,
      secrets: 2,
      setupState: { version: 1 },
    });
    const rules = await api.rules.list({ params: { projectId: P }, query: pageQuery });
    expect(rules.items.every((r) => r.runnerId === null && r.runnerName === null)).toBe(true);
    await expect(api.projects.get({ params: { projectId: P } })).resolves.toMatchObject({
      runnerSize: { cpuMillicores: 4000, memoryMiB: 16384 },
    });
  });
});

describe('runner network access and blocked sites', () => {
  const runNumber = (number: number) => api.runs.byNumber({ params: { projectId: P, number } });
  const limitedByDefault = { level: 'limited' as const, allowedRules: [], allowPackageManagers: true };
  const both = <T>(value: T) => ({ setup: value, agent: value });
  const profiles = async (runnerId: string) => (await api.runners.get({ params: { runnerId } })).networkProfiles;
  const save = (runnerId: string, profile: NetworkProfile, body: RunnerNetworkAccess) =>
    api.runners.networkProfile({ params: { runnerId, profile }, body });
  const listed = (host: string, allowPackageManagers: boolean): RunnerNetworkAccess => ({
    level: 'limited',
    allowedRules: [host],
    allowPackageManagers,
  });

  it.each(['setup', 'agent'] as const)(
    'a save of the %s profile leaves the other, for each option',
    async (profile) => {
      applyRunnersScenario('network-profiles');
      const runnerId = networkRunners.differs;
      const other = profile === 'setup' ? 'agent' : 'setup';
      const untouched = (await profiles(runnerId))[other];
      for (const level of ['none', 'limited', 'full'] as const) {
        for (const allowPackageManagers of [true, false]) {
          const body = { level, allowedRules: ['EXAMPLE.com', ''], allowPackageManagers };
          const saved = await save(runnerId, profile, body);
          const wanted = { level, allowedRules: ['example.com'], allowPackageManagers };
          expect(saved.networkProfiles[profile]).toEqual(wanted);
          expect(saved.networkProfiles[other]).toEqual(untouched);
          expect(saved.networkAccess).toEqual(saved.networkProfiles.agent);
          expect(await profiles(runnerId)).toEqual(saved.networkProfiles);
        }
      }
    },
  );

  it('a bad line is 400 and stores nothing', async () => {
    const runnerId = networkRunners.limited;
    const body = { level: 'limited' as const, allowedRules: ['example.com', '*'], allowPackageManagers: false };
    const refused = await rejection(save(runnerId, 'setup', body));
    expect(refused.status).toBe(400);
    expect(refused.errors?.[0]?.pointer).toBe('/allowedRules/1');
    expect(await profiles(runnerId)).toEqual(both(limitedByDefault));
  });

  it('without setup:update it is 403', async () => {
    const seat = mockDb.state.memberships.find(
      (m) => m.userId === ids.user.alice && m.orgId === mockDb.auth.activeOrganizationId,
    );
    if (!seat) throw new Error('alice has no seat');
    // Reads a project's setup, changes none of it.
    seat.roleKey = 'setup-reader';
    delete seat.projectRoles;
    const refused = await rejection(save(networkRunners.limited, 'agent', { ...limitedByDefault, level: 'none' }));
    expect(refused.status).toBe(403);
    expect(await profiles(networkRunners.limited)).toEqual(both(limitedByDefault));
  });

  it('seeds one runner per network access case', async () => {
    applyRunnersScenario('network-profiles');
    expect(await profiles(networkRunners.none)).toMatchObject(both({ level: 'none' }));
    expect(await profiles(networkRunners.limited)).toEqual(both(limitedByDefault));
    expect(await profiles(networkRunners.full)).toEqual(both({ ...limitedByDefault, level: 'full' }));
    expect(await profiles(networkRunners.withPaths)).toEqual(
      both({
        level: 'limited',
        allowedRules: ['example.com', 'api.example.com/repos/*/issues'],
        allowPackageManagers: false,
      }),
    );
    expect(await profiles(networkRunners.differs)).toEqual({
      setup: listed('setup.example.com', true),
      agent: listed('agent.example.com', false),
    });
    expect(await profiles(networkRunners.fullNone)).toMatchObject({
      setup: { level: 'full' },
      agent: { level: 'none' },
    });
    expect(await profiles(networkRunners.fullLimited)).toMatchObject({
      setup: { level: 'full' },
      agent: listed('agent.example.com', false),
    });
    expect(await profiles(networkRunners.oldLimited)).toEqual(both(listed('old.example.com', false)));
    for (const runner of profileRunnerFixtures) {
      expect(() => RunnerDto.parse(runner)).not.toThrow();
      expect(runner.networkAccess).toEqual(runner.networkProfiles.agent);
    }
  });

  it('a new and a duplicated runner', async () => {
    applyRunnersScenario('network-profiles');
    const create = (name: string, sourceRunnerId?: string) =>
      api.runners.create({ params: { projectId: P }, body: { name, sourceRunnerId } });
    const added = await create('Fresh');
    expect(added.networkProfiles).toEqual(both(limitedByDefault));
    expect(added.networkAccess).toEqual(limitedByDefault);
    const copy = await create('Copy of differs', networkRunners.differs);
    expect(copy.networkProfiles).toEqual(await profiles(networkRunners.differs));
    expect(copy.networkAccess).toEqual(copy.networkProfiles.agent);
    await save(copy.id, 'setup', { ...limitedByDefault, level: 'none' });
    expect((await profiles(networkRunners.differs)).setup.level).toBe('limited');
  });

  it('pages blocked sites', async () => {
    const page = async (number: number, query: { page?: number; pageSize?: number } = {}) =>
      api.runs.blockedSites({ params: { runId: (await runNumber(number)).id }, query: { pageSize: 100, ...query } });
    const first = await page(blockedSitesRun.many, { page: 1 });
    const second = await page(blockedSitesRun.many, { page: 2 });
    expect(first.total).toBe(150);
    expect(new Set([...first.items, ...second.items].map((s) => s.host)).size).toBe(150);
    expect(first.items[0]).toEqual({ host: 's1.example.com', kind: 'site', profiles: [] });
    expect((await page(blockedSitesRun.few)).items).toEqual([
      { host: 'example.com', kind: 'path', profiles: [] },
      { host: 'other.example.com', kind: 'site', profiles: [] },
    ]);
    expect((await page(blockedSitesRun.none)).total).toBe(0);
    const failed = await rejection(page(blockedSitesRun.error));
    expect(failed.status).toBe(500);
    expect(failed.requestId).toBeTruthy();
  });

  it.each([
    ['phases', ['setup.example.com site setup:site', 'agent.example.com site agent:site']],
    ['both', ['example.com site setup:site agent:path']],
    [
      'marks',
      [
        'a.example.com site setup:path agent:site',
        'b.example.com path setup:path agent:path',
        'c.example.com site setup:site agent:site',
      ],
    ],
    ['agentPaths', ['example.com path agent:path']],
    ['beforeProfiles', ['old.example.com site', 'paths.example.com path']],
  ] as const)('serves the blocked sites of the %s run with their phases', async (name, wanted) => {
    applyRunnersScenario('network-profiles');
    const run = await runNumber(blockedSitesRun[name]);
    expect(run.blockedSiteCount).toBe(wanted.length);
    const { items } = await api.runs.blockedSites({ params: { runId: run.id }, query: { pageSize: 100 } });
    const drawn = items.map((s) => [s.host, s.kind, ...s.profiles.map((p) => `${p.profile}:${p.kind}`)].join(' '));
    expect(drawn).toEqual(wanted);
  });

  it('every blocked site fixture parses, the new runs included', () => {
    for (const sites of Object.values(blockedSiteFixtures)) {
      expect(() => BlockedSite.array().parse(sites)).not.toThrow();
    }
    expect(blockedProfileRunFixtures).toHaveLength(5);
    for (const run of blockedProfileRunFixtures) expect(() => RunDto.parse(run)).not.toThrow();
  });

  it('carries the blocked site count on a run and its stream, not on a list item', async () => {
    const run = await runNumber(blockedSitesRun.few);
    expect(run.blockedSiteCount).toBe(2);
    expect((await runNumber(blockedSitesRun.many)).blockedSiteCount).toBe(150);
    expect((await runNumber(blockedSitesRun.none)).blockedSiteCount).toBe(0);
    expect(RunStatusEvent.parse(statusMessage(run, 1)).blockedSiteCount).toBe(2);
    const res = await fetch(`http://localhost:3000/api/projects/${P}/runs?pageSize=100`);
    const list = (await res.json()) as { items: object[] };
    expect(list.items.length).toBeGreaterThan(0);
    expect(list.items.filter((r) => 'blockedSiteCount' in r)).toEqual([]);
  });
});
