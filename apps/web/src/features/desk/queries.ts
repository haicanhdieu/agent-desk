import { queryOptions } from '@tanstack/react-query';
import type { ListRulesQuery, PageQuery, RuleTriggerType } from '@agentdesk/contracts';
import { WHOLE_SET } from '@/app/pagination';
import { api } from '../api';
import { resourcesKeys } from '../resources/queries';

const deskKey = (org: string, projectId: string) => ['org', org, 'projects', projectId, 'desk'] as const;

/** Prefix of every cached page of the skills list, the whole-set read included (invalidate with it). */
export const skillsKey = (org: string, projectId: string) => [...deskKey(org, projectId), 'skills'] as const;

/** Prefix of every cached page of the agents list, the whole-set read included (invalidate with it). */
export const agentsKey = (org: string, projectId: string) => [...deskKey(org, projectId), 'agents'] as const;

/** Prefix of every cached page of the rules list, the whole-set read included (invalidate with it). */
export const rulesKey = (org: string, projectId: string) => [...deskKey(org, projectId), 'rules'] as const;

// Desk reads. The setup flow reads agent, skills and rules through these too, so both share the cache.
export const deskQueries = {
  skills: (org: string, projectId: string, q: PageQuery) =>
    queryOptions({
      queryKey: [...skillsKey(org, projectId), q.page, q.pageSize] as const,
      queryFn: () => api.skills.list({ params: { projectId }, query: q }),
    }),
  /** Page 1 at the maximum size: for the readers that need every skill (the rule skill picker, setup checks, a skill off the page). */
  allSkills: (org: string, projectId: string) => deskQueries.skills(org, projectId, WHOLE_SET),
  /** Each configured agent's symlinks to the shared skills. Under the skills key: a skill change refreshes it. */
  skillLinks: (org: string, projectId: string) =>
    queryOptions({
      queryKey: [...skillsKey(org, projectId), 'links'] as const,
      queryFn: () => api.skills.links({ params: { projectId } }),
      // A scan costs a provider call per skill and agent folder. A skill change or a repair invalidates it, so a minute
      // of staleness only affects a change made outside the app.
      staleTime: 60_000,
    }),
  skill: (org: string, projectId: string, name: string) =>
    queryOptions({
      queryKey: [...deskKey(org, projectId), 'skill', name] as const,
      queryFn: () => api.skills.get({ params: { projectId, name } }),
    }),
  /** One page of spawners; `triggerType` narrows it to one kind (the Spawners page's tab). */
  rules: (org: string, projectId: string, q: ListRulesQuery) =>
    queryOptions({
      queryKey: [...rulesKey(org, projectId), q.page, q.pageSize, q.triggerType ?? 'all'] as const,
      queryFn: () => api.rules.list({ params: { projectId }, query: q }),
    }),
  /** Page 1 at the maximum size: for the readers that need every rule (skill references, setup checks, a rule off the page). */
  allRules: (org: string, projectId: string) => deskQueries.rules(org, projectId, WHOLE_SET),
  // The lines Agent Desk appends to a custom prompt change when a platform admin saves or restores the prompt of that
  // trigger type (or the repo path changes), so nothing is cached: a reopened form must never show old lines.
  promptPreview: (org: string, projectId: string, triggerType: RuleTriggerType) =>
    queryOptions({
      queryKey: [...deskKey(org, projectId), 'promptPreview', triggerType] as const,
      queryFn: () => api.rules.promptPreview({ params: { projectId }, query: { triggerType } }),
      staleTime: 0,
      gcTime: 0,
    }),
  agents: (org: string, projectId: string, q: PageQuery) =>
    queryOptions({
      queryKey: [...agentsKey(org, projectId), q.page, q.pageSize] as const,
      queryFn: () => api.agents.list({ params: { projectId }, query: q }),
    }),
  /** Page 1 at the maximum size: for the readers that need every agent (the rule agent picker). */
  allAgents: (org: string, projectId: string) => deskQueries.agents(org, projectId, WHOLE_SET),
  /** The project's default agent through the compat route (the setup flow and the rules page read it). */
  agent: (org: string, projectId: string) =>
    queryOptions({
      queryKey: [...deskKey(org, projectId), 'agent'] as const,
      queryFn: () => api.agents.get({ params: { projectId } }),
    }),
  // Keyed by agent id only (never by credential or address), so one agent's list is never shown for another. The
  // list changes only with the agent's credential or address, which invalidate it; five minutes spares the provider.
  agentModels: (org: string, agentId: string) =>
    queryOptions({
      queryKey: ['org', org, 'agents', agentId, 'models'] as const,
      queryFn: () => api.agents.models({ params: { agentId } }),
      staleTime: 5 * 60_000,
    }),
};

/**
 * One project's figures (`GET /api/projects/:projectId/resources`): guaranteed, maximum and running now, and whether the
 * platform total is unset. It sits under the org's resources key, so run status events and allocation saves refresh it.
 */
export const projectResourcesQuery = (org: string, projectId: string) =>
  queryOptions({
    queryKey: [...resourcesKeys.org(org), 'project', projectId] as const,
    queryFn: () => api.resources.projectResources({ params: { projectId } }),
  });
