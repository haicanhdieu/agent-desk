import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** The deployment's fake provider settings (same names as before the plugin move). */
export const FakeConfigSchema = z.object({
  FAKE_STATE_DIR: z.string().default('.agentdesk/fake'),
  FAKE_WEBHOOK_SECRET: z.string().default('dev'),
  /** The port of the dev fake host a run pod reaches through the credential broker. */
  FAKE_HOSTS_PORT: z.coerce.number().int().min(1).max(65535).default(3443),
});
export type FakeConfig = z.infer<typeof FakeConfigSchema>;

/** Reads the host's raw config; a value of the wrong type is a deployment fault, not a crash. */
export function readFakeConfig(raw: Record<string, unknown>): FakeConfig {
  const parsed = FakeConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  return parsed.data;
}
