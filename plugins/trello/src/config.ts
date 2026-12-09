import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/** The deployment's Trello Power-Up: the secret that signs webhooks, and its API key (the fallback when a connection brings none). */
export const TrelloConfigSchema = z.object({
  TRELLO_API_KEY: z.string().optional(),
  TRELLO_API_SECRET: z.string().optional(),
});

export interface TrelloConfig {
  apiKey: string | undefined;
  apiSecret: string | undefined;
}

/** Reads the host's raw config; a value of the wrong type is a deployment fault. */
export function readTrelloConfig(raw: Record<string, unknown>): TrelloConfig {
  const parsed = TrelloConfigSchema.safeParse(raw);
  if (!parsed.success) throw new PluginError('unavailable');
  return {
    apiKey: parsed.data.TRELLO_API_KEY || undefined,
    apiSecret: parsed.data.TRELLO_API_SECRET || undefined,
  };
}
