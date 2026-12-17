import { useQuery } from '@tanstack/react-query';
import { skillFolders, type AgentDto, type AgentPluginDto } from '@agentdesk/contracts';
import { useProjectPlugins } from '../projects/plugins';
import { useDeskRights } from './frame';
import { deskQueries } from './queries';

/**
 * The repo folders the API searches for skills: those of the project's default agent, or of the first registry agent
 * when the project has none. Each agent's folder is the one its manifest names. Undefined until the agent list and the
 * plugin manifests have loaded (or when they cannot be read), so the page names no folder it may have to take back.
 */
export function skillFoldersOf(
  agents: AgentDto[] | undefined,
  plugins: readonly AgentPluginDto[] | undefined,
): string[] | undefined {
  if (agents === undefined || plugins === undefined) return undefined;
  const kind = agents.find((a) => a.isDefault)?.provider ?? plugins[0]?.id;
  if (kind === undefined) return undefined;
  const folderByKind: Record<string, string> = {};
  for (const p of plugins) folderByKind[p.id] = p.skillFolder;
  return skillFolders(kind, folderByKind);
}

/** `skillFoldersOf` for a page that does not already load the agent list. */
export function useSkillFolders(org: string, projectId: string): string[] | undefined {
  const rights = useDeskRights(org, projectId);
  const agents = useQuery({ ...deskQueries.allAgents(org, projectId), enabled: rights.agent });
  const plugins = useProjectPlugins(projectId);
  return skillFoldersOf(agents.data?.items, plugins.data?.agents);
}
