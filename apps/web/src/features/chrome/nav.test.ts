import type { AccessDto, PermissionLineDto } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import type { SubNavGroup } from '@/components';
import { tenantAccessFixtures } from '@/mocks/dto/access';
import { ids } from '@/mocks/dto/ids';
import { toAccess } from '../access/queries';
import {
  errorMenuScope,
  goToProjectsHref,
  orgMenu,
  platformMenu,
  platformOrgMenu,
  projectMenuModel,
  type MenuModel,
} from './nav';
import { ORG_SETTINGS_ORDER } from './appBar';

const P1 = ids.project.invoicerApi;
const P2 = ids.project.invoicerWeb;
const SLUG = 'acme';
const accessOf = (dto: AccessDto) => toAccess(dto);
const orgOnly = (...permissions: PermissionLineDto['permission'][]): AccessDto => ({
  userId: ids.user.alice,
  platformAdmin: false,
  assignments: [
    {
      roleKey: 'custom',
      scope: { type: 'org' },
      permissions: permissions.map((permission) => ({ permission, condition: 'any' as const })),
    },
  ],
});

const labels = (groups: SubNavGroup[]) => groups.flatMap((g) => g.items?.map((i) => i.label) ?? []);
const headings = (groups: SubNavGroup[]) => groups.map((g) => g.heading);
const itemsOf = (m: MenuModel) => m.groups.flatMap((g) => g.items ?? []);

describe('orgMenu', () => {
  const menu = (dto: AccessDto, extra: { manageHref?: string; item?: 'projects' | 'members' } = {}) =>
    orgMenu({ slug: SLUG, state: 'ready', access: accessOf(dto), ...extra });

  it('orders the Settings group with ORG_SETTINGS_ORDER', () => {
    expect(ORG_SETTINGS_ORDER).toEqual(['members', 'invitations', 'audit', 'general', 'resources', 'plugins']);
  });

  it('BR-9: shows Plugins for a plugin-setting:read grant alone, and marks it when current', () => {
    expect(labels(menu(orgOnly('plugin-setting:read')).groups)).toEqual(['Projects', 'Plugins']);
    const m = orgMenu({ slug: SLUG, state: 'ready', access: accessOf(tenantAccessFixtures.owner), item: 'plugins' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => [i.label, i.href]),
    ).toEqual([['Plugins', `/o/${SLUG}/settings/plugins`]]);
  });

  it('BR-9: gives a member and a viewer no Plugins item', () => {
    for (const who of ['member', 'viewer'] as const) {
      expect(labels(menu(tenantAccessFixtures[who]).groups)).not.toContain('Plugins');
    }
  });

  it.each(['owner', 'admin'] as const)(
    'BR-23: gives the %s Projects then Settings with five items and no Connections',
    (role) => {
      const m = menu(tenantAccessFixtures[role]);
      expect(m.label).toBe('Organization menu');
      expect(m.state).toBe('ready');
      expect(headings(m.groups)).toEqual([undefined, 'Settings']);
      expect(labels(m.groups)).toEqual([
        'Projects',
        'Members',
        'Invitations',
        'Audit log',
        'General',
        'Resources',
        'Plugins',
      ]);
      expect(itemsOf(m).map((i) => i.href)).toEqual([
        `/o/${SLUG}/projects`,
        `/o/${SLUG}/settings/members`,
        `/o/${SLUG}/settings/invitations`,
        `/o/${SLUG}/settings/audit`,
        `/o/${SLUG}/settings/general`,
        `/o/${SLUG}/settings/resources`,
        `/o/${SLUG}/settings/plugins`,
      ]);
    },
  );

  it.each(['member', 'viewer', 'noRole'] as const)('gives a %s Projects only with no heading', (role) => {
    const m = menu(tenantAccessFixtures[role]);
    expect(labels(m.groups)).toEqual(['Projects']);
    expect(headings(m.groups)).toEqual([undefined]);
  });

  it('shows Resources for a resource-allocation:read grant alone', () => {
    expect(labels(menu(orgOnly('resource-allocation:read')).groups)).toEqual(['Projects', 'Resources']);
  });

  it('marks Resources when it is the current item', () => {
    const m = orgMenu({ slug: SLUG, state: 'ready', access: accessOf(tenantAccessFixtures.owner), item: 'resources' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Resources']);
  });

  it('gives a project admin Projects and Invitations', () => {
    const m = menu(tenantAccessFixtures.projectAdmin);
    expect(labels(m.groups)).toEqual(['Projects', 'Invitations']);
    expect(headings(m.groups)).toEqual([undefined, 'Settings']);
  });

  it('BR-23: gives a connection:read grant no org Connections item', () => {
    expect(labels(menu(orgOnly('connection:read')).groups)).toEqual(['Projects']);
  });

  it('gives an audit-only grant just Audit log', () => {
    expect(labels(menu(orgOnly('audit:read')).groups)).toEqual(['Projects', 'Audit log']);
  });

  it('gives an org-update-only grant just General', () => {
    expect(labels(menu(orgOnly('org:update')).groups)).toEqual(['Projects', 'General']);
  });

  it('puts manageHref in the footer', () => {
    const m = menu(tenantAccessFixtures.owner, { manageHref: '/platform/orgs/o1' });
    expect(m.footer).toEqual({ kind: 'managePlatform', href: '/platform/orgs/o1' });
    expect(menu(tenantAccessFixtures.owner).footer).toBeUndefined();
  });

  it('marks only the item named by `item` as current', () => {
    const m = menu(tenantAccessFixtures.owner, { item: 'members' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Members']);
  });

  it('has Projects only and no gated item while loading', () => {
    const m = orgMenu({ slug: SLUG, state: 'loading', manageHref: '/platform/orgs/o1' });
    expect(m.state).toBe('loading');
    expect(labels(m.groups)).toEqual(['Projects']);
    expect(m.footer).toBeUndefined();
  });

  it('keeps Projects only on error', () => {
    const m = orgMenu({ slug: SLUG, state: 'error' });
    expect(m.state).toBe('error');
    expect(labels(m.groups)).toEqual(['Projects']);
  });

  it('is ready with Projects only and no footer while the org list loads', () => {
    const m = orgMenu({
      slug: SLUG,
      state: 'orgListLoading',
      access: accessOf(tenantAccessFixtures.owner),
      manageHref: '/platform/orgs/o1',
    });
    expect(m.state).toBe('ready');
    expect(labels(m.groups)).toEqual(['Projects']);
    expect(m.footer).toBeUndefined();
  });

  it('is in error with Projects only when the org list failed', () => {
    const m = orgMenu({ slug: SLUG, state: 'orgListError', access: accessOf(tenantAccessFixtures.owner) });
    expect(m.state).toBe('error');
    expect(labels(m.groups)).toEqual(['Projects']);
    expect(m.footer).toBeUndefined();
  });

  it('gives org B member Projects only even beside an org A admin', () => {
    const a = menu(tenantAccessFixtures.admin);
    const b = menu(tenantAccessFixtures.member);
    expect(labels(a.groups)).toContain('Members');
    expect(labels(b.groups)).toEqual(['Projects']);
  });
});

describe('projectMenuModel', () => {
  const paths = (id: string) => `/o/${SLUG}/p/${id}`;
  const menu = (dto: AccessDto | undefined, projectId = P1, extra: Record<string, unknown> = {}) =>
    projectMenuModel({
      slug: SLUG,
      projectId,
      state: 'ready',
      ...(dto && { access: accessOf(dto) }),
      ...extra,
    });
  const repo = { owner: 'acme', name: 'api', branch: 'main', repoUrl: 'https://example.test/acme/api' };
  const projectLinks = {
    Runs: `${paths(P1)}/runs`,
    Connections: `${paths(P1)}/desk/connections`,
    'Repository and board': `${paths(P1)}/desk/agent?tab=github`,
    Runners: `${paths(P1)}/desk/runners`,
    Skills: `${paths(P1)}/desk/skills`,
    Spawners: `${paths(P1)}/desk/spawners`,
    Limits: `${paths(P1)}/desk/agent?tab=limits`,
    Members: `${paths(P1)}/desk/members`,
    'Audit log': `${paths(P1)}/desk/audit`,
  };
  const allLinks = { ...projectLinks, 'Delete project': `${paths(P1)}/desk/agent?tab=danger` };
  const linksOf = (m: MenuModel) => Object.fromEntries(itemsOf(m).map((i) => [i.label, i.href]));
  const iconsOf = (m: MenuModel) => Object.fromEntries(itemsOf(m).map((i) => [i.label, i.icon]));

  it('uses the destination icons: branch for Repository and board, sliders for Limits, clock only for Audit log', () => {
    const icons = iconsOf(menu(tenantAccessFixtures.owner, P1, { repo }));
    expect(icons['Agents']).toBeUndefined();
    expect(icons['Connections']).toBe('key');
    expect(icons['Repository and board']).toBe('branch');
    expect(icons['Limits']).toBe('sliders');
    expect(icons['Audit log']).toBe('clock');
    expect(icons['Delete project']).toBe('warning');
  });

  it('groups the project menu as Configure, Administration and Danger zone', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { repo });
    expect(m.groups.map((g) => [g.heading, g.items?.map((i) => i.label)])).toEqual([
      [undefined, ['Runs']],
      ['Configure', ['Connections', 'Repository and board', 'Runners', 'Skills', 'Spawners', 'Limits']],
      ['Administration', ['Members', 'Audit log']],
      ['Danger zone', ['Delete project']],
    ]);
  });

  it('names the last group Danger zone and its item Delete project', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { repo });
    expect(headings(m.groups)).toEqual([undefined, 'Configure', 'Administration', 'Danger zone']);
    expect(m.groups.find((g) => g.heading === 'Danger zone')?.items?.map((i) => i.label)).toEqual(['Delete project']);
  });

  it.each(['owner', 'admin'] as const)('gives the %s every group including Danger zone on P1', (role) => {
    const m = menu(tenantAccessFixtures[role], P1, { repo });
    expect(m.label).toBe('Project menu');
    expect(m.back).toEqual({ label: 'All projects', href: `/o/${SLUG}/projects` });
    expect(headings(m.groups)).toEqual([undefined, 'Configure', 'Administration', 'Danger zone']);
    expect(labels(m.groups)).toEqual([
      'Runs',
      'Connections',
      'Repository and board',
      'Runners',
      'Skills',
      'Spawners',
      'Limits',
      'Members',
      'Audit log',
      'Delete project',
    ]);
    expect(linksOf(m)).toEqual(allLinks);
    expect(m.footer).toEqual({ kind: 'repo', repo: { ...repo, connectionsHref: `${paths(P1)}/desk/connections` } });
  });

  it('gives a project admin the three Agent destinations but no Danger zone group', () => {
    const m = menu(tenantAccessFixtures.projectAdmin, P1, { repo });
    expect(headings(m.groups)).toEqual([undefined, 'Configure', 'Administration']);
    expect(labels(m.groups)).toEqual([
      'Runs',
      'Connections',
      'Repository and board',
      'Runners',
      'Skills',
      'Spawners',
      'Limits',
      'Members',
      'Audit log',
    ]);
    expect(linksOf(m)).toEqual(projectLinks);
  });

  it('gives a noRole user Runs only', () => {
    const m = menu(tenantAccessFixtures.noRole);
    expect(linksOf(m)).toEqual({ Runs: allLinks.Runs });
    expect(headings(m.groups)).toEqual([undefined]);
  });

  it.each(['member', 'viewer'] as const)(
    'gives a %s Runs and nothing else (#444: Limits is for admins and owners)',
    (role) => {
      const m = menu(tenantAccessFixtures[role]);
      expect(linksOf(m)).toEqual({ Runs: allLinks.Runs });
      expect(headings(m.groups)).toEqual([undefined]);
    },
  );

  it('gives a P1 project:read grant alone no Limits on P1 or P2', () => {
    expect(labels(menu(onP1('project:read')).groups)).toEqual(['Runs']);
    expect(labels(menu(onP1('project:read'), P2).groups)).toEqual(['Runs']);
  });

  const onP1 = (...permissions: PermissionLineDto['permission'][]): AccessDto => ({
    userId: ids.user.alice,
    platformAdmin: false,
    assignments: [
      {
        roleKey: 'custom',
        scope: { type: 'project', projectId: P1 },
        permissions: permissions.map((permission) => ({ permission, condition: 'any' as const })),
      },
    ],
  });

  it.each([
    ['rule:read', ['Spawners'], 'Configure'],
    ['skill:read', ['Skills'], 'Configure'],
    ['setup:read', ['Runners'], 'Configure'],
    ['agent:read', ['Limits'], 'Configure'],
    ['connection:read', ['Connections'], 'Configure'],
    ['assignment:read', ['Members'], 'Administration'],
    ['project-audit:read', ['Audit log'], 'Administration'],
  ] as const)('gives a P1 %s grant alone Runs plus %s, under the %s heading only', (permission, expected, heading) => {
    const m = menu(onP1(permission));
    expect(labels(m.groups)).toEqual(['Runs', ...expected]);
    expect(headings(m.groups)).toEqual([undefined, heading]);
    const p2 = menu(onP1(permission), P2);
    expect(labels(p2.groups)).toEqual(['Runs']);
    expect(headings(p2.groups)).toEqual([undefined]);
  });

  it('shows each heading only for its own group when grants span both', () => {
    const m = menu(onP1('assignment:read', 'project-audit:read', 'skill:read'));
    expect(headings(m.groups)).toEqual([undefined, 'Configure', 'Administration']);
    expect(labels(m.groups)).toEqual(['Runs', 'Skills', 'Members', 'Audit log']);
  });

  it('BR-55: shows Repository and board only with agent:read and connection:read together', () => {
    expect(labels(menu(onP1('agent:read', 'connection:read')).groups)).toEqual([
      'Runs',
      'Connections',
      'Repository and board',
      'Limits',
    ]);
    expect(labels(menu(onP1('agent:read')).groups)).not.toContain('Repository and board');
    expect(labels(menu(onP1('connection:read')).groups)).not.toContain('Repository and board');
  });

  it.each([
    ['owner', true],
    ['admin', true],
    ['projectAdmin', true],
    ['member', false],
    ['viewer', false],
  ] as const)('BR-55: gives the %s Connections and Repository and board: %s', (role, shown) => {
    const found = labels(menu(tenantAccessFixtures[role]).groups);
    expect(found.includes('Connections')).toBe(shown);
    expect(found.includes('Repository and board')).toBe(shown);
  });

  it('adds Danger zone only when agent:read and org-level project:delete are both held', () => {
    const withBoth = menu(orgOnly('agent:read', 'project:delete'));
    expect(headings(withBoth.groups)).toEqual([undefined, 'Configure', 'Danger zone']);
    expect(labels(withBoth.groups)).toEqual(['Runs', 'Limits', 'Delete project']);
    expect(labels(menu(onP1('agent:read', 'project:delete')).groups)).not.toContain('Delete project');
  });

  it('gives nothing gated while the grants are not loaded', () => {
    expect(linksOf(menu(undefined))).toEqual({ Runs: allLinks.Runs });
  });

  it('gives an admin of P1 nothing gated on P2', () => {
    expect(linksOf(menu(tenantAccessFixtures.projectAdmin, P2))).toEqual({ Runs: `${paths(P2)}/runs` });
  });

  it('adds up an org viewer with an admin of P1: gated items on P1 only', () => {
    const viewer = tenantAccessFixtures.viewer;
    const admin = tenantAccessFixtures.projectAdmin;
    const dto: AccessDto = { ...viewer, assignments: [...viewer.assignments, ...admin.assignments] };
    expect(linksOf(menu(dto, P1))).toEqual(projectLinks);
    // The org viewer reads P2 too, but P2 gets Runs and nothing else gated.
    expect(Object.keys(linksOf(menu(dto, P2)))).toEqual(['Runs']);
  });

  it('shows the badge only above zero', () => {
    const runs = (n?: number) => itemsOf(menu(tenantAccessFixtures.owner, P1, { needsYou: n }))[0];
    expect(runs(3)?.badge).toBe(3);
    expect(runs(0)?.badge).toBeUndefined();
    expect(runs()?.badge).toBeUndefined();
  });

  it('marks the parent item with active: parent', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { item: 'runs', parent: true });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => [i.label, i.active]),
    ).toEqual([['Runs', 'parent']]);
  });

  it('marks a plain current item with active: true', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { item: 'skills' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => [i.label, i.active]),
    ).toEqual([['Skills', true]]);
  });

  it('keeps the back link and has no items while loading', () => {
    const m = projectMenuModel({ slug: SLUG, projectId: P1, state: 'loading', repo });
    expect(m.state).toBe('loading');
    expect(m.back?.label).toBe('All projects');
    expect(itemsOf(m)).toEqual([]);
  });

  it('keeps Runs only on error', () => {
    const m = projectMenuModel({ slug: SLUG, projectId: P1, state: 'error' });
    expect(m.state).toBe('error');
    expect(labels(m.groups)).toEqual(['Runs']);
  });

  it('is ready with Runs only and no repo footer while the org list loads', () => {
    const m = projectMenuModel({
      slug: SLUG,
      projectId: P1,
      state: 'orgListLoading',
      access: accessOf(tenantAccessFixtures.owner),
      repo,
    });
    expect(m.state).toBe('ready');
    expect(labels(m.groups)).toEqual(['Runs']);
    expect(m.footer).toBeUndefined();
  });

  it('is in error with Runs only and no repo footer when the org list failed', () => {
    const m = projectMenuModel({ slug: SLUG, projectId: P1, state: 'orgListError', repo });
    expect(m.state).toBe('error');
    expect(labels(m.groups)).toEqual(['Runs']);
    expect(m.footer).toBeUndefined();
  });

  it.each([
    ['agentGithub', 'Repository and board'],
    ['agentLimits', 'Limits'],
    ['agentDanger', 'Delete project'],
  ] as const)('marks only the %s item as current', (item, label) => {
    const m = menu(tenantAccessFixtures.owner, P1, { item });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual([label]);
  });

  it.each([
    ['agentGithub', 'Repository and board'],
    ['agentLimits', 'Limits'],
    ['agentDanger', 'Delete project'],
  ] as const)('keeps the %s address whatever item is current', (item, label) => {
    const m = menu(tenantAccessFixtures.owner, P1, { item });
    const link = itemsOf(m).find((i) => i.label === label);
    expect(link?.href).toBe(allLinks[label as keyof typeof allLinks]);
  });

  it('marks only Connections when it is the current item', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { item: 'connections' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Connections']);
  });

  it('marks nothing when the Danger item is hidden from a project admin', () => {
    const m = menu(tenantAccessFixtures.projectAdmin, P1, { item: 'agentDanger' });
    expect(itemsOf(m).some((i) => i.active)).toBe(false);
  });

  it('has no Agents item, and an old agent item marks nothing', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { item: 'agent' });
    expect(labels(m.groups)).not.toContain('Agents');
    expect(itemsOf(m).some((i) => i.active)).toBe(false);
  });

  it('marks nothing as current without an item', () => {
    expect(itemsOf(menu(tenantAccessFixtures.owner)).some((i) => i.active)).toBe(false);
  });

  it('draws Delete project in the danger tone, and no other item', () => {
    const m = menu(tenantAccessFixtures.owner, P1, { repo });
    expect(
      itemsOf(m)
        .filter((i) => i.tone === 'danger')
        .map((i) => i.label),
    ).toEqual(['Delete project']);
  });

  describe('setup markers', () => {
    const healthy = {
      codeHealth: 'working',
      boardHealth: 'working',
    } as const;
    const markersOf = (m: MenuModel) =>
      Object.fromEntries(itemsOf(m).flatMap((i) => (i.marker === undefined ? [] : [[i.label, i.marker]])));
    const owner = (setup: Record<string, unknown>) => menu(tenantAccessFixtures.owner, P1, { repo, setup });

    it('marks nothing when every side works, is chosen and no runner warns', () => {
      expect(markersOf(owner(healthy))).toEqual({});
    });

    it.each([
      ['codeHealth', 'needs_reconnect', 'Needs reconnect', 'A connection needs reconnecting'],
      ['boardHealth', 'needs_reconnect', 'Needs reconnect', 'A connection needs reconnecting'],
      ['boardHealth', 'unavailable', 'Unavailable', 'A connection is unavailable'],
    ] as const)('marks Connections when %s is %s', (side, health, text, label) => {
      expect(markersOf(owner({ ...healthy, [side]: health }))).toEqual({
        Connections: { tone: 'warn', text, label },
      });
    });

    it.each([
      ['not_set_up', 'Not chosen'],
      ['no_repository', 'Not chosen'],
      ['reconnect', 'Needs reconnect'],
      ['unavailable', 'Unavailable'],
      ['webhook_not_set_up', 'Webhook'],
      ['nobody_matched', 'Match people'],
      ['paused', 'Delayed'],
      ['check_failed', 'Delayed'],
    ] as const)('marks Repository and board with the status of the page: %s', (kind, text) => {
      const boardStatus = { kind, tone: 'warn', text: 'The status line' };
      expect(markersOf(owner({ ...healthy, boardStatus }))).toEqual({
        'Repository and board': { tone: 'warn', text, label: 'The status line' },
      });
    });

    it.each(['working', 'waiting_comment', 'first_check'] as const)('marks nothing for %s', (kind) => {
      expect(markersOf(owner({ ...healthy, boardStatus: { kind, tone: 'ok', text: 'Ready.' } }))).toEqual({});
    });

    it.each([
      [{ codeConnectionMissing: true }],
      [{ boardConnectionMissing: true }],
      [{ codeConnectionMissing: true, boardConnectionMissing: true, codeHealth: 'needs_reconnect' }],
    ])('marks Connections as removed when %o', (missing) => {
      expect(markersOf(owner({ ...healthy, ...missing }))).toEqual({
        Connections: { tone: 'warn', text: 'Removed', label: 'A connection was removed' },
      });
    });

    it('marks Runners with the runner setup warning', () => {
      const warning = 'The setup script of runner default has not passed a test yet';
      expect(markersOf(owner({ ...healthy, runnerWarning: warning }))).toEqual({
        Runners: { tone: 'warn', text: 'Check setup', label: warning },
      });
    });

    it('shows a marker only on an item the person may open', () => {
      // Runners and its marker share the setup right: a role without it has neither.
      const all = {
        ...healthy,
        codeHealth: 'needs_reconnect',
        boardStatus: { kind: 'no_repository', tone: 'err', text: 'x' },
        runnerWarning: 'warn',
      };
      for (const role of Object.keys(tenantAccessFixtures) as (keyof typeof tenantAccessFixtures)[]) {
        const m = menu(tenantAccessFixtures[role], P1, { repo, setup: all });
        const shown = itemsOf(m).map((i) => i.label);
        for (const label of Object.keys(markersOf(m))) expect(shown).toContain(label);
      }
    });

    it.each(['member', 'viewer'] as const)('gives a %s no marker and no Connections link in the footer', (role) => {
      const broken = {
        codeHealth: 'needs_reconnect',
        boardHealth: 'unavailable',
        boardStatus: { kind: 'no_repository', tone: 'err', text: 'x' },
      };
      const m = menu(tenantAccessFixtures[role], P1, { repo, setup: { ...broken, runnerWarning: 'warn' } });
      expect(markersOf(m)).toEqual({});
      expect(m.footer).toEqual({ kind: 'repo', repo });
    });

    it('gives a project admin a Connections link in the footer', () => {
      const m = menu(tenantAccessFixtures.projectAdmin, P1, { repo });
      expect(m.footer).toEqual({ kind: 'repo', repo: { ...repo, connectionsHref: `${paths(P1)}/desk/connections` } });
    });
  });
});

describe('platformMenu', () => {
  it('platformMenu lists Login methods after Platform admins', () => {
    const labels = itemsOf(platformMenu({})).map((i) => i.label);
    expect(labels.indexOf('Login methods')).toBe(labels.indexOf('Platform admins') + 1);
    const active = itemsOf(platformMenu({ item: 'platformLoginMethods' })).filter((i) => i.active);
    expect(active.map((i) => [i.label, i.href])).toEqual([['Login methods', '/platform/login-methods']]);
  });

  it('TC-1.1: lists Plugins right after Login methods and opens /platform/plugins', () => {
    const labels = itemsOf(platformMenu({})).map((i) => i.label);
    expect(labels.indexOf('Plugins')).toBe(labels.indexOf('Login methods') + 1);
    const active = itemsOf(platformMenu({ item: 'platformPlugins' })).filter((i) => i.active);
    expect(active.map((i) => [i.label, i.href])).toEqual([['Plugins', '/platform/plugins']]);
  });

  it('TC-2.1: lists Organizations, Capacity, Platform admins, Login methods, Plugins, System prompt, Audit log in that order', () => {
    const m = platformMenu({});
    expect(m.label).toBe('Platform menu');
    expect(m.state).toBe('ready');
    expect(itemsOf(m).map((i) => [i.label, i.href])).toEqual([
      ['Organizations', '/platform/orgs'],
      ['Capacity', '/platform/capacity'],
      ['Platform admins', '/platform/admins'],
      ['Login methods', '/platform/login-methods'],
      ['Plugins', '/platform/plugins'],
      ['System prompt', '/platform/system-prompt'],
      ['Audit log', '/platform/audit'],
    ]);
  });

  it('marks System prompt when it is the current item, with an icon Capacity does not use', () => {
    const m = platformMenu({ item: 'platformSystemPrompt' });
    const items = itemsOf(m);
    expect(items.filter((i) => i.active).map((i) => i.label)).toEqual(['System prompt']);
    const iconOf = (label: string) => items.find((i) => i.label === label)?.icon;
    expect(iconOf('System prompt')).toBeDefined();
    expect(iconOf('System prompt')).not.toBe(iconOf('Capacity'));
  });

  it('marks Capacity when it is the current item', () => {
    const m = platformMenu({ item: 'platformCapacity' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Capacity']);
  });

  it('marks the item named by `item`', () => {
    const m = platformMenu({ item: 'platformAdmins' });
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Platform admins']);
  });
});

describe('platformOrgMenu', () => {
  const orgId = 'org-1';
  it('has the back link, header and four items for a ready org', () => {
    const m = platformOrgMenu({
      orgId,
      org: { status: 'ready', name: 'Harbor Labs', orgStatus: 'suspended' },
      item: 'orgMembers',
    });
    expect(m.label).toBe('Platform menu');
    expect(m.back).toEqual({ label: 'Organizations', href: '/platform/orgs' });
    expect(m.header).toEqual({ name: 'Harbor Labs', status: 'suspended' });
    expect(itemsOf(m).map((i) => [i.label, i.href])).toEqual([
      ['Overview', `/platform/orgs/${orgId}`],
      ['Projects', `/platform/orgs/${orgId}/projects`],
      ['Members', `/platform/orgs/${orgId}/members`],
      ['Invitations', `/platform/orgs/${orgId}/invitations`],
    ]);
    expect(
      itemsOf(m)
        .filter((i) => i.active)
        .map((i) => i.label),
    ).toEqual(['Members']);
  });

  it('shows a loading header and no items while the org loads', () => {
    const m = platformOrgMenu({ orgId, org: { status: 'loading' } });
    expect(m.state).toBe('loading');
    expect(m.header).toBe('loading');
    expect(itemsOf(m)).toEqual([]);
    expect(m.back?.label).toBe('Organizations');
  });

  it('names a failed org "Organization" with no status and keeps the links', () => {
    const m = platformOrgMenu({ orgId, org: { status: 'error' } });
    expect(m.header).toEqual({ name: 'Organization' });
    expect(itemsOf(m)).toHaveLength(4);
  });
});

describe('errorMenuScope', () => {
  const memberships = [
    { slug: 'acme', status: 'active' },
    { slug: 'gone', status: 'suspended' },
  ];
  const scope = (
    pathname: string,
    over: Partial<Parameters<typeof errorMenuScope>[0]> = {},
  ): ReturnType<typeof errorMenuScope> =>
    errorMenuScope({ pathname, memberships, project: 'accessible', platformAdmin: false, ...over });

  it('gives none for a slug the person is not a member of', () => {
    expect(scope('/o/other/projects')).toEqual({ scope: 'none' });
    expect(scope('/o/other/p/abc/runs')).toEqual({ scope: 'none' });
  });

  it('gives none for an unknown path', () => {
    expect(scope('/nowhere')).toEqual({ scope: 'none' });
    expect(scope('/')).toEqual({ scope: 'none' });
  });

  it('gives none to a non-admin on /platform', () => {
    expect(scope('/platform/orgs')).toEqual({ scope: 'none' });
  });

  it('gives none for a suspended org', () => {
    expect(scope('/o/gone/projects')).toEqual({ scope: 'none' });
  });

  it('gives the project menu for a 403 inside an accessible project', () => {
    expect(scope('/o/acme/p/p1/desk/members')).toEqual({ scope: 'project', slug: 'acme', projectId: 'p1' });
  });

  it('gives the org menu when the project is inaccessible in a member org', () => {
    expect(scope('/o/acme/p/p1/runs', { project: 'inaccessible' })).toEqual({ scope: 'org', slug: 'acme' });
  });

  it('keeps the project menu when access is unknown', () => {
    expect(scope('/o/acme/p/p1/runs', { project: 'unknown' })).toEqual({
      scope: 'project',
      slug: 'acme',
      projectId: 'p1',
    });
  });

  it('gives the org menu for an org page', () => {
    expect(scope('/o/acme/settings/members')).toEqual({ scope: 'org', slug: 'acme' });
  });

  it('gives the platform menu to an admin on a missing platform org', () => {
    expect(scope('/platform/orgs/missing', { platformAdmin: true })).toEqual({ scope: 'platform' });
  });

  it('never gives an org the path does not name', () => {
    expect(scope('/o/other/projects', { platformAdmin: true })).toEqual({ scope: 'none' });
    expect(scope('/invitations')).toEqual({ scope: 'none' });
  });

  it('decodes an encoded slug and project id', () => {
    const m = [{ slug: 'a b', status: 'active' }];
    expect(scope('/o/a%20b/p/p%201/runs', { memberships: m })).toEqual({
      scope: 'project',
      slug: 'a b',
      projectId: 'p 1',
    });
  });

  it('gives none for a malformed encoding and for no memberships', () => {
    expect(scope('/o/%E0%A4%A/projects')).toEqual({ scope: 'none' });
    expect(scope('/o/acme/projects', { memberships: undefined })).toEqual({ scope: 'none' });
  });
});

describe('goToProjectsHref', () => {
  it('opens the shown org projects page', () => {
    expect(goToProjectsHref({ scope: 'org', slug: 'a b' })).toBe('/o/a%20b/projects');
    expect(goToProjectsHref({ scope: 'project', slug: 'acme', projectId: 'p1' })).toBe('/o/acme/projects');
  });

  it('is / for platform, none and a non-member slug', () => {
    expect(goToProjectsHref({ scope: 'platform' })).toBe('/');
    expect(goToProjectsHref({ scope: 'none' })).toBe('/');
    expect(
      goToProjectsHref(
        errorMenuScope({ pathname: '/o/x/projects', memberships: [], project: 'unknown', platformAdmin: false }),
      ),
    ).toBe('/');
  });
});
