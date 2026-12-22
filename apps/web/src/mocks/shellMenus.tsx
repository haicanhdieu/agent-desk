import type { ConnectionHealth } from '@agentdesk/contracts';
import { AppLink } from '@/ds';
import { RepoBlock, type RepoBlockProps } from '@/components/RepoBlock';
import type { ProjectSwitchMenu } from '@/components/ProjectSwitch';
import type { SubNavGroup, SubNavItem, SubNavProps } from '@/components/SubNav';

const base = '/o/harbor-labs';

/** The org page each menu item opens; `projects` is the always-shown item. */
export type OrgMenuPage = 'projects' | 'members' | 'invitations' | 'audit' | 'general' | 'plugins';

const projectsItem = { label: 'Projects', href: `${base}/projects`, icon: 'grid' as const };
const settingsItems = {
  members: { label: 'Members', href: `${base}/settings/members`, icon: 'users' as const },
  invitations: { label: 'Invitations', href: `${base}/settings/invitations`, icon: 'mail' as const },
  audit: { label: 'Audit log', href: `${base}/settings/audit`, icon: 'clock' as const },
  general: { label: 'General', href: `${base}/settings/general`, icon: 'sliders' as const },
  plugins: { label: 'Plugins', href: `${base}/settings/plugins`, icon: 'grid' as const },
};

const manageInPlatform = <AppLink href="/platform/orgs/org-harbor">Manage in Platform</AppLink>;

const menu = (settings: (keyof typeof settingsItems)[], footer?: SubNavProps['footer']): SubNavProps => ({
  'aria-label': 'Organization menu',
  groups: [
    { items: [projectsItem] },
    ...(settings.length > 0 ? [{ heading: 'Settings', items: settings.map((k) => settingsItems[k]) }] : []),
  ],
  ...(footer && { footer }),
});

const allSettings: (keyof typeof settingsItems)[] = ['members', 'invitations', 'audit', 'general', 'plugins'];

/**
 * The "Organization menu" model per viewer, as the org screens' stories feed it to the shell. A member has Projects
 * only; a project admin also has Invitations; an owner has the whole Settings group; a platform admin adds the last
 * "Manage in Platform" link. `loading` and `error` keep the always-shown Projects item (a partial menu).
 */
export const orgMenuFixtures: Record<
  'owner' | 'member' | 'projectAdmin' | 'platformAdmin' | 'loading' | 'error',
  SubNavProps
> = {
  owner: menu(allSettings),
  member: menu([]),
  projectAdmin: menu(['invitations']),
  platformAdmin: menu(allSettings, manageInPlatform),
  loading: { ...menu([]), state: 'loading' },
  error: { ...menu([]), state: 'error', onRetry: () => undefined },
};

/** The same menu with the item for `page` marked as the current page. */
export function withOrgMenuActive(props: SubNavProps, page: OrgMenuPage): SubNavProps {
  const href = page === 'projects' ? projectsItem.href : settingsItems[page].href;
  const groups: SubNavGroup[] = props.groups.map((g) => ({
    ...g,
    items: g.items?.map((it) => (it.href === href ? { ...it, active: true } : it)),
  }));
  return { ...props, groups };
}

/** The platform page each top-level menu item opens. */
export type PlatformMenuPage = 'orgs' | 'admins' | 'loginMethods' | 'plugins' | 'systemPrompt' | 'audit';

const platformItems = {
  orgs: { label: 'Organizations', href: '/platform/orgs', icon: 'grid' as const },
  admins: { label: 'Platform admins', href: '/platform/admins', icon: 'users' as const },
  loginMethods: { label: 'Login methods', href: '/platform/login-methods', icon: 'lock' as const },
  plugins: { label: 'Plugins', href: '/platform/plugins', icon: 'grid' as const },
  systemPrompt: { label: 'System prompt', href: '/platform/system-prompt', icon: 'transcript' as const },
  audit: { label: 'Audit log', href: '/platform/audit', icon: 'clock' as const },
};

/** The "Platform menu" at the top level: Organizations, Platform admins, System prompt, Audit log. */
export const platformMenuFixture: SubNavProps = {
  'aria-label': 'Platform menu',
  groups: [
    {
      items: [
        platformItems.orgs,
        platformItems.admins,
        platformItems.loginMethods,
        platformItems.plugins,
        platformItems.systemPrompt,
        platformItems.audit,
      ],
    },
  ],
};

/** The top-level platform menu with the item for `page` marked as current. */
export function withPlatformMenuActive(props: SubNavProps, page: PlatformMenuPage): SubNavProps {
  const href = platformItems[page].href;
  return {
    ...props,
    groups: props.groups.map((g) => ({
      ...g,
      items: g.items?.map((it) => (it.href === href ? { ...it, active: true } : it)),
    })),
  };
}

/** The tab of one platform org that a menu item opens. */
export type PlatformOrgMenuPage = 'overview' | 'projects' | 'members' | 'invitations';

const orgBase = '/platform/orgs/org-harbor';
const platformOrgItems = {
  overview: { label: 'Overview', href: orgBase, icon: 'eye' as const },
  projects: { label: 'Projects', href: `${orgBase}/projects`, icon: 'grid' as const },
  members: { label: 'Members', href: `${orgBase}/members`, icon: 'users' as const },
  invitations: { label: 'Invitations', href: `${orgBase}/invitations`, icon: 'mail' as const },
};
const platformOrgGroups: SubNavGroup[] = [{ items: Object.values(platformOrgItems) }];
const orgsBack = { label: 'Organizations', href: '/platform/orgs' };
const orgHeader = (name: string, status?: 'Active' | 'Suspended') => (
  <div>
    <strong>{name}</strong>
    {status && <span className="muted"> {status}</span>}
  </div>
);

/**
 * The "Platform menu" inside one org (it replaces the top-level one): the "Organizations" back link, the org name with
 * its status, and the four tabs. `loading` holds placeholders for the name and the links; `error` reads "Organization"
 * with no status above the same links.
 */
export const platformOrgMenuFixtures: Record<'active' | 'suspended' | 'loading' | 'error', SubNavProps> = {
  active: {
    'aria-label': 'Platform menu',
    back: orgsBack,
    header: orgHeader('Harbor Labs', 'Active'),
    groups: platformOrgGroups,
  },
  suspended: {
    'aria-label': 'Platform menu',
    back: orgsBack,
    header: orgHeader('Harbor Labs', 'Suspended'),
    groups: platformOrgGroups,
  },
  loading: {
    'aria-label': 'Platform menu',
    back: orgsBack,
    header: <span role="status" aria-label="Loading organization" />,
    groups: [],
    state: 'loading',
  },
  error: {
    'aria-label': 'Platform menu',
    back: orgsBack,
    header: orgHeader('Organization'),
    groups: platformOrgGroups,
  },
};

/** The org menu with the item for `page` marked as current. */
export function withPlatformOrgMenuActive(props: SubNavProps, page: PlatformOrgMenuPage): SubNavProps {
  const href = platformOrgItems[page].href;
  return {
    ...props,
    groups: props.groups.map((g) => ({
      ...g,
      items: g.items?.map((it) => (it.href === href ? { ...it, active: true } : it)),
    })),
  };
}

/** The project page each menu item opens. */
export type ProjectMenuPage =
  'runs' | 'connections' | 'repoBoard' | 'setup' | 'skills' | 'rules' | 'limits' | 'members' | 'audit' | 'danger';

const projectBase = `${base}/p/invoicer-api`;
const projectItems = {
  runs: { label: 'Runs', href: `${projectBase}/runs`, icon: 'runs' as const, badge: 1 },
  connections: { label: 'Connections', href: `${projectBase}/desk/connections`, icon: 'key' as const },
  repoBoard: { label: 'Repository and board', href: `${projectBase}/desk/agent?tab=github`, icon: 'branch' as const },
  setup: { label: 'Runners', href: `${projectBase}/desk/runners`, icon: 'terminal' as const },
  skills: { label: 'Skills', href: `${projectBase}/desk/skills`, icon: 'skill-file' as const },
  rules: { label: 'Spawners', href: `${projectBase}/desk/spawners`, icon: 'rule' as const },
  limits: { label: 'Limits', href: `${projectBase}/desk/agent?tab=limits`, icon: 'sliders' as const },
  members: { label: 'Members', href: `${projectBase}/desk/members`, icon: 'users' as const },
  audit: { label: 'Audit log', href: `${projectBase}/desk/audit`, icon: 'clock' as const },
  danger: {
    label: 'Delete project',
    href: `${projectBase}/desk/agent?tab=danger`,
    icon: 'warning' as const,
    tone: 'danger' as const,
  },
} satisfies Record<ProjectMenuPage, SubNavItem>;
const allProjects = { label: 'All projects', href: `${base}/projects` };
const repoUrl = 'https://github.com/harbor-labs/invoicer-api';
/** The repository block; `links` off for a viewer without connection:read (a broken side is not a link). */
const repo = (over: Partial<RepoBlockProps> = {}, links = true) => (
  <RepoBlock
    owner="harbor-labs"
    name="invoicer-api"
    branch="main"
    status={{ tone: 'ok', text: 'Connected' }}
    repoUrl={repoUrl}
    {...(links && { connectionsHref: projectItems.connections.href })}
    {...over}
  />
);
/** The board side of the menu's repository block: Jira board ACME, in the given health. */
const jiraBoard = (health: ConnectionHealth): NonNullable<RepoBlockProps['board']> => ({
  provider: 'Jira',
  owner: 'harbor-labs.atlassian.net',
  name: 'ACME',
  health,
});
const projectMenu = (
  groups: SubNavGroup[],
  footer: SubNavProps['footer'] = repo(),
  state?: SubNavProps['state'],
): SubNavProps => ({
  'aria-label': 'Project menu',
  back: allProjects,
  groups,
  footer,
  ...(state && { state }),
});
const runsOnly: SubNavGroup = { items: [projectItems.runs] };
const i = projectItems;
/** Dependency order: connect, choose the repository and board, then runners, skills, spawners and limits. */
const CONFIGURE_ORDER = ['connections', 'repoBoard', 'setup', 'skills', 'rules', 'limits'] as const;
const configure = (over: Partial<Record<ProjectMenuPage, Partial<SubNavItem>>> = {}): SubNavGroup => ({
  heading: 'Configure',
  items: CONFIGURE_ORDER.map((key) => ({ ...i[key], ...over[key] })),
});
const administration: SubNavGroup = { heading: 'Administration', items: [i.members, i.audit] };
const dangerZone: SubNavGroup = { heading: 'Danger zone', items: [i.danger] };
const fullGroups: SubNavGroup[] = [runsOnly, configure(), administration, dangerZone];
/** Every setup marker at once: a connection to reconnect, no board chosen, a runner whose setup is untested. */
const markedGroups: SubNavGroup[] = [
  runsOnly,
  configure({
    connections: { marker: { tone: 'warn', text: 'Needs reconnect', label: 'A connection needs reconnecting' } },
    repoBoard: { marker: { tone: 'warn', text: 'Not chosen', label: 'Board not chosen' } },
    setup: {
      marker: {
        tone: 'warn',
        text: 'Check setup',
        label: 'The setup script of runner Default has not passed a test yet',
      },
    },
  }),
  administration,
  dangerZone,
];

/**
 * The "Project menu" model per viewer and state. `full` has every group; `member` has Runs and the repository block
 * only, with no Connections link. `markers` shows every setup marker. `loading` keeps the back link and the repository
 * block; `error` keeps Runs, then "Could not load the menu." The repository block reads OK, a silent-webhook warning,
 * a polling error, or has no branch.
 */
export const projectMenuFixtures: Record<
  | 'full'
  | 'member'
  | 'markers'
  | 'loading'
  | 'error'
  | 'repoWarning'
  | 'repoError'
  | 'repoNoBranch'
  | 'board'
  | 'boardSameRepo'
  | 'boardReconnect'
  | 'boardUnavailable',
  SubNavProps
> = {
  full: projectMenu(fullGroups),
  member: projectMenu([runsOnly], repo({}, false)),
  markers: projectMenu(markedGroups, repo({ board: jiraBoard('needs_reconnect') })),
  loading: projectMenu([], repo(), 'loading'),
  error: { ...projectMenu([runsOnly], repo(), 'error'), onRetry: () => undefined },
  repoWarning: projectMenu(fullGroups, repo({ status: { tone: 'warn', text: 'No webhooks for 2 days' } })),
  repoError: projectMenu(
    fullGroups,
    repo({ status: { tone: 'err', text: 'Polling failed: rate limited, retry in 5 min' } }),
  ),
  repoNoBranch: projectMenu(fullGroups, repo({ branch: null })),
  board: projectMenu(fullGroups, repo({ board: jiraBoard('working') })),
  boardSameRepo: projectMenu(
    fullGroups,
    repo({
      board: {
        provider: 'GitHub',
        owner: 'harbor-labs',
        name: 'invoicer-api',
        health: 'working',
        sameRepository: true,
      },
    }),
  ),
  boardReconnect: projectMenu(fullGroups, repo({ board: jiraBoard('needs_reconnect') })),
  boardUnavailable: projectMenu(fullGroups, repo({ board: jiraBoard('unavailable') })),
};

/** The project menu with the item for `page` marked as the current page. */
export function withProjectMenuActive(props: SubNavProps, page: ProjectMenuPage): SubNavProps {
  const href = projectItems[page].href;
  return {
    ...props,
    groups: props.groups.map((g) => ({
      ...g,
      items: g.items?.map((it) => (it.href === href ? { ...it, active: true } : { ...it, active: undefined })),
    })),
  };
}

const switchItems = [
  { name: 'invoicer-api', needsYou: 1, current: true, href: projectBase },
  { name: 'invoicer-web', needsYou: 0, href: `${base}/p/invoicer-web` },
  {
    name: 'ledger-sync',
    needsYou: 2,
    warning: 'webhooks',
    warningTone: 'idle' as const,
    href: `${base}/p/ledger-sync`,
  },
];
const switchLinks = { allProjectsHref: `${base}/projects`, newProjectHref: `${base}/projects/new` };

/** What the project switcher's popover holds, for the stories that open it. */
export const projectSwitchFixtures: Record<'ready' | 'empty' | 'loading' | 'error' | 'noCreate', ProjectSwitchMenu> = {
  ready: { status: 'ready', items: switchItems, ...switchLinks },
  empty: { status: 'ready', items: [], ...switchLinks },
  loading: { status: 'loading', ...switchLinks },
  error: { status: 'error', onRetry: () => undefined, ...switchLinks },
  noCreate: { status: 'ready', items: switchItems, allProjectsHref: switchLinks.allProjectsHref },
};
