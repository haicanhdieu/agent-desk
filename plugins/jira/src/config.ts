import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** The deployment's Atlassian OAuth 3LO application. */
export const JiraConfigSchema = z.object({
  JIRA_CLIENT_ID: z.string().optional(),
  JIRA_CLIENT_SECRET: z.string().optional(),
});

export interface JiraConfig {
  clientId: string | undefined;
  clientSecret: string | undefined;
}

/** Reads the host's raw config; a value of the wrong type is a deployment fault. */
export function readJiraConfig(raw: Record<string, unknown>): JiraConfig {
  const parsed = JiraConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  return {
    clientId: parsed.data.JIRA_CLIENT_ID || undefined,
    clientSecret: parsed.data.JIRA_CLIENT_SECRET || undefined,
  };
}
