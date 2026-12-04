import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** The deployment's GitHub App and OAuth settings (same names as before the plugin move). */
export const GithubConfigSchema = z.object({
  GITHUB_APP_ID: z.string().optional(),
  GITHUB_APP_SLUG: z.string().optional(),
  GITHUB_PRIVATE_KEY: z.string().optional(),
  GITHUB_WEBHOOK_SECRET: z.string().optional(),
  GITHUB_CLIENT_ID: z.string().optional(),
  GITHUB_CLIENT_SECRET: z.string().optional(),
});
export type GithubConfig = z.infer<typeof GithubConfigSchema>;

/** Reads the host's raw config; a value of the wrong type is a deployment fault, not a crash. */
export function readGithubConfig(raw: Record<string, unknown>): GithubConfig {
  const parsed = GithubConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  return parsed.data;
}

/** The App private key as stored in env: `\n` escapes become newlines. */
export function privateKeyPem(cfg: GithubConfig): string | null {
  return cfg.GITHUB_PRIVATE_KEY ? cfg.GITHUB_PRIVATE_KEY.replace(/\\n/g, '\n') : null;
}
