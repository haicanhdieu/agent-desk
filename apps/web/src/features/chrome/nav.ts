import type { BoardStatus, BoardStatusKind } from '../projects/map';
import { type Access, type ConnectionHealth } from '@agentdesk/contracts';
import type { RepoBlockProps, SubNavGroup, SubNavItem, SubNavMarker } from '@/components';
import { projectPaths, deskRightsOf } from '../desk/frame';
import { ORG_SETTINGS_ORDER, orgSettingsTabs } from './appBar';
import type { MenuItemKey } from './routeChrome';

export type GrantState = 'loading' | 'error' | 'ready' | 'orgListLoading' | 'orgListError';

export interface MenuModel {
  label: 'Organization menu' | 'Project menu' | 'Platform menu';
  state: 'ready' | 'loading' | 'error';
  groups: SubNavGroup[];
  back?: { label: string; href: string };
  header?: { name: string; status?: 'active' | 'suspended' } | 'loading';
  footer?: { kind: 'managePlatform'; href: string } | { kind: 'repo'; repo: RepoBlockProps };
}

const SETTINGS_ITEM: Record<(typeof ORG_SETTINGS_ORDER)[number], Pick<SubNavItem, 'label' | 'icon'>> = {
  members: { label: 'Members', icon: 'users' },
  invitations: { label: 'Invitations', icon: 'mail' },
  audit: { label: 'Audit log', icon: 'clock' },
  general: { label: 'General', icon: 'sliders' },
  resources: { label: 'Resources', icon: 'panel' },
  plugins: { label: 'Plugins', icon: 'grid' },
};

/** The menu state for a grant state: the org list loading is a ready menu, the org list failing is an error. */
function menuState(state: GrantState): MenuModel['state'] {
  if (state === 'ready' || state === 'orgListLoading') return 'ready';
  return state === 'loading' ? 'loading' : 'error';
}

function item(
  key: MenuItemKey,
  current: MenuItemKey | undefined,
  label: string,
  href: string,
  icon: SubNavItem['icon'],
  extra: Partial<SubNavItem> = {},
): SubNavItem {
  return { label, href, icon, ...extra, ...(current === key && { active: true as const }) };
}

export function orgMenu(i: {
  slug: string;
  state: GrantState;
  access?: Access;
  manageHref?: string;
  item?: MenuItemKey;
}): MenuModel {
  const base = `/o/${encodeURIComponent(i.slug)}`;
  const groups: SubNavGroup[] = [{ items: [item('projects', i.item, 'Projects', `${base}/projects`, 'grid')] }];
  const ready = i.state === 'ready';
  if (ready && i.access !== undefined) {
    const tabs = orgSettingsTabs(i.slug, i.access);
    const settings = ORG_SETTINGS_ORDER.flatMap((key) => {
      const href = tabs[key];
      return href === undefined ? [] : [item(key, i.item, SETTINGS_ITEM[key].label, href, SETTINGS_ITEM[key].icon)];
    });
    if (settings.length > 0) groups.push({ heading: 'Settings', items: settings });
  }
  return {
    label: 'Organization menu',
    state: menuState(i.state),
    groups,
    ...(ready && i.manageHref !== undefined && { footer: { kind: 'managePlatform' as const, href: i.manageHref } }),
  };
}

/** What the project still needs set up, from data the shell already reads; each problem marks the item that fixes it. */
export interface ProjectSetupState {
  codeHealth: ConnectionHealth;
  boardHealth: ConnectionHealth;
  /** What "Repository and board" says now; absent while it is not known. */
  boardStatus?: BoardStatus;
  /** A side whose connection was removed from the org: it has no health to report. */
  codeConnectionMissing?: boolean;
  boardConnectionMissing?: boolean;
  /** The runner setup warning (`useSetupWarning`), when a runner in use warns. */
  runnerWarning?: string;
}

function connectionsMarker(s: ProjectSetupState): SubNavMarker | undefined {
  if (s.codeConnectionMissing === true || s.boardConnectionMissing === true) {
    return { tone: 'warn', text: 'Removed', label: 'A connection was removed' };
  }
  const sides = [s.codeHealth, s.boardHealth];
  if (sides.includes('needs_reconnect')) {
    return { tone: 'warn', text: 'Needs reconnect', label: 'A connection needs reconnecting' };
  }
  if (sides.includes('unavailable')) return { tone: 'warn', text: 'Unavailable', label: 'A connection is unavailable' };
  return undefined;
}

/** The page's own status, shortened for the menu: no marker while it says nothing is wrong. */
const STATUS_MARK: Record<BoardStatusKind, string | undefined> = {
  not_set_up: 'Not chosen',
  no_repository: 'Not chosen',
  reconnect: 'Needs reconnect',
  unavailable: 'Unavailable',
  webhook_not_set_up: 'Webhook',
  nobody_matched: 'Match people',
  paused: 'Delayed',
  check_failed: 'Delayed',
  waiting_comment: undefined,
  first_check: undefined,
  working: undefined,
};

function repoBoardMarker(s: ProjectSetupState): SubNavMarker | undefined {
  const status = s.boardStatus;
  const text = status && STATUS_MARK[status.kind];
  return status && text ? { tone: 'warn', text, label: status.text } : undefined;
}

function runnersMarker(s: ProjectSetupState): SubNavMarker | undefined {
  return s.runnerWarning === undefined ? undefined : { tone: 'warn', text: 'Check setup', label: s.runnerWarning };
}

const withMarker = (marker: SubNavMarker | undefined): Partial<SubNavItem> => (marker === undefined ? {} : { marker });

export function projectMenuModel(i: {
  slug: string;
  projectId: string;
  state: GrantState;
  access?: Access;
  needsYou?: number;
  repo?: RepoBlockProps;
  /** Markers only: never decides which items show. */
  setup?: ProjectSetupState;
  item?: MenuItemKey;
  parent?: boolean;
}): MenuModel {
  const paths = projectPaths(i.slug, i.projectId);
  const back = { label: 'All projects', href: paths.projects };
  const loading = i.state === 'loading';
  const ready = i.state === 'ready';
  const runs: SubNavItem = {
    ...item(
      'runs',
      i.item,
      'Runs',
      paths.runs,
      'runs',
      i.needsYou !== undefined && i.needsYou > 0 ? { badge: i.needsYou } : {},
    ),
    ...(i.item === 'runs' && i.parent && { active: 'parent' as const }),
  };
  const groups: SubNavGroup[] = loading ? [] : [{ items: [runs] }];
  const rights = deskRightsOf(i.access, i.projectId);
  if (ready) {
    const current: MenuItemKey | undefined = i.item;
    const setup = i.setup;
    // Dependency order: connect a plugin, choose the repository and board, then runners, skills and spawners.
    const configure = [
      rights.connections &&
        item(
          'connections',
          current,
          'Connections',
          paths.connections,
          'key',
          withMarker(setup && connectionsMarker(setup)),
        ),
      rights.agent &&
        rights.connections &&
        item(
          'agentGithub',
          current,
          'Repository and board',
          `${paths.agent}?tab=github`,
          'branch',
          withMarker(setup && repoBoardMarker(setup)),
        ),
      rights.setup &&
        item('setup', current, 'Runners', paths.setup, 'terminal', withMarker(setup && runnersMarker(setup))),
      rights.skills && item('skills', current, 'Skills', paths.skills, 'skill-file'),
      rights.rules && item('rules', current, 'Spawners', paths.rules, 'rule'),
      rights.agent && item('agentLimits', current, 'Limits', `${paths.agent}?tab=limits`, 'sliders'),
    ].filter((x): x is SubNavItem => x !== false);
    const administration = [
      rights.members && item('projectMembers', current, 'Members', paths.members, 'users'),
      rights.audit && item('projectAudit', current, 'Audit log', paths.audit, 'clock'),
    ].filter((x): x is SubNavItem => x !== false);
    if (configure.length > 0) groups.push({ heading: 'Configure', items: configure });
    if (administration.length > 0) groups.push({ heading: 'Administration', items: administration });
    if (rights.agent && rights.danger) {
      groups.push({
        heading: 'Danger zone',
        items: [
          item('agentDanger', current, 'Delete project', `${paths.agent}?tab=danger`, 'warning', { tone: 'danger' }),
        ],
      });
    }
  }
  // A side that is not working links to Connections only for those who may open it.
  const connectionsHref = ready && rights.connections ? paths.connections : undefined;
  return {
    label: 'Project menu',
    state: menuState(i.state),
    groups,
    back,
    ...(i.state !== 'orgListLoading' &&
      i.state !== 'orgListError' &&
      i.repo !== undefined && {
        footer: {
          kind: 'repo' as const,
          repo: connectionsHref === undefined ? i.repo : { ...i.repo, connectionsHref },
        },
      }),
  };
}

const PLATFORM_BACK = { label: 'Organizations', href: '/platform/orgs' };

export function platformMenu(i: { item?: MenuItemKey }): MenuModel {
  return {
    label: 'Platform menu',
    state: 'ready',
    groups: [
      {
        items: [
          item('platformOrgs', i.item, 'Organizations', '/platform/orgs', 'grid'),
          item('platformCapacity', i.item, 'Capacity', '/platform/capacity', 'panel'),
          item('platformAdmins', i.item, 'Platform admins', '/platform/admins', 'users'),
          item('platformLoginMethods', i.item, 'Login methods', '/platform/login-methods', 'lock'),
          item('platformPlugins', i.item, 'Plugins', '/platform/plugins', 'grid'),
          item('platformSystemPrompt', i.item, 'System prompt', '/platform/system-prompt', 'transcript'),
          item('platformAudit', i.item, 'Audit log', '/platform/audit', 'clock'),
        ],
      },
    ],
  };
}

export function platformOrgMenu(i: {
  orgId: string;
  org:
    { status: 'loading' } | { status: 'error' } | { status: 'ready'; name: string; orgStatus: 'active' | 'suspended' };
  item?: MenuItemKey;
}): MenuModel {
  const base = `/platform/orgs/${encodeURIComponent(i.orgId)}`;
  const groups: SubNavGroup[] =
    i.org.status === 'loading'
      ? []
      : [
          {
            items: [
              item('orgOverview', i.item, 'Overview', base, 'eye'),
              item('orgProjects', i.item, 'Projects', `${base}/projects`, 'grid'),
              item('orgMembers', i.item, 'Members', `${base}/members`, 'users'),
              item('orgInvitations', i.item, 'Invitations', `${base}/invitations`, 'mail'),
            ],
          },
        ];
  const header: MenuModel['header'] =
    i.org.status === 'loading'
      ? 'loading'
      : i.org.status === 'error'
        ? { name: 'Organization' }
        : { name: i.org.name, status: i.org.orgStatus };
  return {
    label: 'Platform menu',
    state: i.org.status === 'loading' ? 'loading' : 'ready',
    groups,
    back: PLATFORM_BACK,
    header,
  };
}

export type ErrorScope =
  | { scope: 'project'; slug: string; projectId: string }
  | { scope: 'org'; slug: string }
  | { scope: 'platform' }
  | { scope: 'none' };

const NONE: ErrorScope = { scope: 'none' };

function decode(part: string): string | undefined {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
}

/**
 * The menu an error page keeps: the deepest scope its own address names that the person may open, else none.
 * Never an org the path does not name, and never a suspended or non-member org.
 */
export function errorMenuScope(i: {
  pathname: string;
  memberships?: { slug: string; status: string }[];
  project: 'accessible' | 'inaccessible' | 'unknown';
  platformAdmin: boolean;
}): ErrorScope {
  const parts = i.pathname.split('/').filter(Boolean);
  if (parts[0] === 'platform') return i.platformAdmin ? { scope: 'platform' } : NONE;
  if (parts[0] !== 'o' || parts[1] === undefined) return NONE;
  const slug = decode(parts[1]);
  const member = slug === undefined ? undefined : i.memberships?.find((m) => m.slug === slug);
  if (slug === undefined || member === undefined || member.status === 'suspended') return NONE;
  const projectId = parts[2] === 'p' && parts[3] !== undefined ? decode(parts[3]) : undefined;
  if (projectId !== undefined && i.project !== 'inaccessible') return { scope: 'project', slug, projectId };
  return { scope: 'org', slug };
}

/** "Go to projects": the shown menu's org's projects page, else the landing page. */
export function goToProjectsHref(scope: ErrorScope): string {
  if (scope.scope === 'org' || scope.scope === 'project') return `/o/${encodeURIComponent(scope.slug)}/projects`;
  return '/';
}
