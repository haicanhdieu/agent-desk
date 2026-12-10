import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** The plugin has no deployment settings: every project connects its own GitHub App. */
export const GithubConfigSchema = z.object({});
export type GithubConfig = z.infer<typeof GithubConfigSchema>;

/** Reads the host's raw config; a value of the wrong type is a deployment fault, not a crash. */
export function readGithubConfig(raw: Record<string, unknown>): GithubConfig {
  const parsed = GithubConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  return parsed.data;
}
