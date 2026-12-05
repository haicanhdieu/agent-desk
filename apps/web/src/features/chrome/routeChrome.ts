/** Which side menu a page shows. */
export type MenuScope = 'org' | 'project' | 'platform' | 'platformOrg' | 'personal';

/** The menu item a page marks as current. Set per route, except Agent & settings: its four destinations share one route, so ShellHost marks the item from `?tab=`. */
export type MenuItemKey =
  | 'projects'
  | 'members'
  | 'invitations'
  | 'audit'
  | 'general'
  | 'resources'
  | 'connections'
  | 'runs'
  | 'rules'
  | 'skills'
  | 'setup'
  | 'agent'
  | 'agentGithub'
  | 'agentLimits'
  | 'agentDanger'
  | 'projectMembers'
  | 'projectAudit'
  | 'platformOrgs'
  | 'platformAdmins'
  | 'platformCapacity'
  | 'platformSystemPrompt'
  | 'platformAudit'
  | 'orgOverview'
  | 'orgProjects'
  | 'orgMembers'
  | 'orgInvitations';

/** The one menu item the Agent & settings route marks for each `?tab=` value. */
export function agentItemOf(tab: 'github' | 'limits' | 'danger' | undefined): MenuItemKey {
  switch (tab) {
    case 'github':
      return 'agentGithub';
    case 'limits':
      return 'agentLimits';
    case 'danger':
      return 'agentDanger';
    default:
      return 'agent';
  }
}

/** What a route declares about the shell around it (its `staticData.chrome`). */
export interface RouteChrome {
  mode: 'standard' | 'wizard' | 'none';
  scope?: MenuScope;
  item?: MenuItemKey;
  /** The item is the page's parent (run detail), not the page itself. */
  parent?: boolean;
  crumb?: string;
  fill?: boolean;
  startCollapsed?: boolean;
}

declare module '@tanstack/react-router' {
  interface StaticDataRouteOption {
    chrome?: RouteChrome;
  }
}
