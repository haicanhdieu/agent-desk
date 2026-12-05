import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

export const DEFAULT_BASE_URL = 'https://gitlab.com';

/** The deployment's GitLab host and OAuth application. */
export const GitlabConfigSchema = z.object({
  GITLAB_BASE_URL: z.string().optional(),
  GITLAB_CLIENT_ID: z.string().optional(),
  GITLAB_CLIENT_SECRET: z.string().optional(),
});

export interface GitlabConfig {
  /** Origin and optional path prefix of the GitLab instance, https, no trailing slash. */
  baseUrl: string;
  clientId: string | undefined;
  clientSecret: string | undefined;
}

/** Reads the host's raw config; a value of the wrong type or a host that is not https is a deployment fault. */
export function readGitlabConfig(raw: Record<string, unknown>): GitlabConfig {
  const parsed = GitlabConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  const configured = parsed.data.GITLAB_BASE_URL?.trim();
  let url: URL;
  try {
    url = new URL(configured ? configured : DEFAULT_BASE_URL);
  } catch {
    throw new PluginError('unavailable');
  }
  if (url.protocol !== 'https:' || url.search || url.hash || url.username || url.password) {
    throw new PluginError('unavailable');
  }
  return {
    baseUrl: `${url.origin}${url.pathname.replace(/\/+$/, '')}`,
    clientId: parsed.data.GITLAB_CLIENT_ID || undefined,
    clientSecret: parsed.data.GITLAB_CLIENT_SECRET || undefined,
  };
}
