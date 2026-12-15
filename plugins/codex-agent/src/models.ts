import type { AgentModelOption } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

/** One budget for a list call. */
const LIST_TIMEOUT_MS = 5000;
/** A list body larger than this is refused unread. */
const MAX_BODY_CHARS = 1_000_000;

export const OPENAI_MODELS_URL = 'https://api.openai.com/v1/models';

/** Why a model list failed. Carries only a kind, never the credential or the cause. */
export class AgentModelsError extends Error {
  constructor(readonly kind: 'rejected' | 'unreachable' | 'invalid') {
    super(`model list failed: ${kind}`);
    this.name = 'AgentModelsError';
  }
}

const ModelsBody = z.object({ data: z.array(z.object({ id: z.unknown() })) });

// The same shape the API accepts for an agent's model name.
const ModelId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]{0,199}$/);

/**
 * GET an OpenAI-style `{ data: [{ id }] }` list with a Bearer key through the host's fetch. Every failure is an
 * AgentModelsError carrying only a kind. Hostile and duplicate ids are dropped.
 */
export async function fetchBearerModelList(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
): Promise<AgentModelOption[]> {
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    // The cause is dropped on purpose: it may quote the request.
    throw new AgentModelsError('unreachable');
  }
  if (res.status === 401 || res.status === 403) throw new AgentModelsError('rejected');
  if (res.status < 200 || res.status >= 300) throw new AgentModelsError('invalid');
  if (text.length > MAX_BODY_CHARS) throw new AgentModelsError('invalid');
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new AgentModelsError('invalid');
  }
  const parsed = ModelsBody.safeParse(json);
  if (!parsed.success) throw new AgentModelsError('invalid');
  const seen = new Set<string>();
  const models: AgentModelOption[] = [];
  for (const m of parsed.data.data) {
    const id = ModelId.safeParse(m.id);
    if (!id.success || seen.has(id.data)) continue;
    seen.add(id.data);
    models.push({ id: id.data, label: id.data });
  }
  return models;
}

/** The status word for a failed list; anything unexpected reads as unreachable. */
export function statusOf(e: unknown): 'rejected' | 'unreachable' | 'invalid' {
  return e instanceof AgentModelsError ? e.kind : 'unreachable';
}
