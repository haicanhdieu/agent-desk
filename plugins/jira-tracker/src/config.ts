import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** Jira needs no deployment settings: connections carry an API token, and there is no OAuth application or deployment secret. */
export const JiraConfigSchema = z.object({});

export type JiraConfig = Record<string, never>;

/** Reads the host's raw config; a value of the wrong type is a deployment fault. */
export function readJiraConfig(raw: Record<string, unknown>): JiraConfig {
  if (!JiraConfigSchema.safeParse(raw).success) throw new PluginError('unavailable');
  return {};
}
