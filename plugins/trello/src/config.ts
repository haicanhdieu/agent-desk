import { z } from 'zod';
import { PluginError } from '@agentdesk/plugin-sdk';

/**
 * Trello needs no deployment-wide setting: every connection brings its own key, token and secret, so the config
 * holds nothing.
 */
export const TrelloConfigSchema = z.object({});

export type TrelloConfig = Record<string, never>;

/** Reads the host's raw config; a value of the wrong type is a deployment fault. */
export function readTrelloConfig(raw: Record<string, unknown>): TrelloConfig {
  if (!TrelloConfigSchema.safeParse(raw).success) throw new PluginError('unavailable');
  return {};
}
