import { useSuspenseQuery } from '@tanstack/react-query';
import { can, type Access, type Permission } from '@agentdesk/contracts';
import type { DeskFrameData } from '@/screens';
import { useAccess } from '../access/guards';
import { orgsQuery } from '../auth/session';
import { toConnectionStatus, toProject } from '../projects/map';
import { projectsQueries } from '../projects/queries';
import { useSetupWarning } from '../setup-script/useSetupWarning';

/** In-app paths of a project, for the screens' links. */
export function projectPaths(org: string, projectId: string) {
  const orgPath = `/o/${encodeURIComponent(org)}`;
  const projectPath = `${orgPath}/p/${encodeURIComponent(projectId)}`;
  return {
    projects: `${orgPath}/projects`,
    runs: `${projectPath}/runs`,
    skills: `${projectPath}/desk/skills`,
    /** The Spawners page (the key keeps the old "rules" name; `/desk/rules` redirects here). */
    rules: `${projectPath}/desk/spawners`,
    agent: `${projectPath}/desk/agent`,
    /** The Repository and board tab of Agent & settings. */
    repositoryAndBoard: `${projectPath}/desk/agent?tab=github`,
    connections: `${projectPath}/desk/connections`,
    setup: `${projectPath}/desk/runners`,
    /** The Runners page, on `runnerId` (the default runner when omitted) and one of its tabs. */
    runner: (runnerId?: string, tab?: 'general' | 'environment' | 'script') => {
      const search = new URLSearchParams();
      if (runnerId !== undefined) search.set('runner', runnerId);
      if (tab !== undefined) search.set('tab', tab);
      const query = search.toString();
      return `${projectPath}/desk/runners${query === '' ? '' : `?${query}`}`;
    },
    members: `${projectPath}/desk/members`,
    audit: `${projectPath}/desk/audit`,
  };
}

/** Which Desk pages the caller may open on a project. Everything is false while the grants load or when they failed. */
export interface DeskRights {
  rules: boolean;
  skills: boolean;
  agent: boolean;
  /** `connection:read` on the project: the Connections page, and with `agent` the Repository and board section. */
  connections: boolean;
  setup: boolean;
  /** `assignment:read` on the project: the Members page. */
  members: boolean;
  /** `project-audit:read` on the project: the Audit log page. */
  audit: boolean;
  /** `project:delete` at org level: the Advance item and the Danger zone panel (a project grant never counts). */
  danger: boolean;
}

/** The Desk pages the caller may open on `projectId` (issue 216: not a member or a viewer). */
export function useDeskRights(org: string, projectId: string): DeskRights {
  return deskRightsOf(useAccess(org), projectId);
}

/** The Desk pages `access` opens on `projectId`; everything is false without grants (fail closed). */
export function deskRightsOf(access: Access | undefined, projectId: string): DeskRights {
  const target = { projectId };
  const holds = (permission: Permission) => access !== undefined && can(access, permission, target);
  return {
    rules: holds('rule:read'),
    skills: holds('skill:read'),
    agent: holds('agent:read'),
    connections: holds('connection:read'),
    setup: holds('setup:read'),
    members: holds('assignment:read'),
    audit: holds('project-audit:read'),
    danger: holds('project:delete'),
  };
}

/** The project, its connection and the setup warning for a Desk page, from the `$project` layout's cached queries. Pass `useNow()`. */
export function useDeskFrame(org: string, projectId: string, now: Date): DeskFrameData & { orgName: string } {
  const { data: orgs } = useSuspenseQuery(orgsQuery);
  const { data: dto } = useSuspenseQuery(projectsQueries.detail(org, projectId));
  const { data: connectionDto } = useSuspenseQuery(projectsQueries.connection(org, projectId));
  const connection = toConnectionStatus(connectionDto, dto, now);
  const project = toProject(dto, connection, org, now);
  // The Desk repository line shows the repository owner where the prototype shows "org".
  const owner = (dto.repoPath ?? '').split('/')[0] ?? '';
  const warning = useDeskWarning(org, projectId);
  return {
    project: { org: owner, name: project.name, repo: project.repo, needsYou: project.needsYou },
    connection,
    orgName: orgs.find((o) => o.slug === org)?.name ?? org,
    ...(warning && { warning }),
  };
}

/**
 * The setup warning banner for a project, or undefined. Reads no suspending query, so a page that must stay up when the
 * project connection read fails (the Connections page) can show it without `useDeskFrame`.
 */
export function useDeskWarning(org: string, projectId: string): DeskFrameData['warning'] {
  const rights = useDeskRights(org, projectId);
  const warning = useSetupWarning(org, projectId, rights.setup);
  if (!warning || !rights.setup) return undefined;
  return warning;
}
