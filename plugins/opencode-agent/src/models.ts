import type { AgentModelOption } from '@agentdesk/plugin-sdk';
import { z } from 'zod';

/** One budget for a list call. */
const LIST_TIMEOUT_MS = 5000;
/** A list body larger than this is refused unread. */
const MAX_BODY_CHARS = 1_000_000;
/** The same limit the API applies to an agent address. */
const MAX_ADDRESS_CHARS = 2048;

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
 * `<base>/models`, or null for an address the contract would refuse: public https, no credentials, query or
 * fragment, printable ASCII, at most 2048 characters. Private hosts are refused by the host's guarded fetch.
 */
export function modelsUrl(baseUrl: string | null): string | null {
  if (baseUrl === null || baseUrl.length > MAX_ADDRESS_CHARS) return null;
  if (!/^https:\/\/[\x21-\x5b\x5d-\x7e]*$/.test(baseUrl) || baseUrl.includes('?') || baseUrl.includes('#')) return null;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return null;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  return url.href;
}

/**
 * GET an OpenAI-style `{ data: [{ id }] }` list with a Bearer key through the host's fetch. A redirect is never
 * followed. Every failure is an AgentModelsError carrying only a kind. Hostile and duplicate ids are dropped.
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
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      redirect: 'manual',
      signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
    });
    text = await res.text();
  } catch {
    // The cause is dropped on purpose: it may quote the request.
    throw new AgentModelsError('unreachable');
  }
  if (res.status === 401 || res.status === 403) throw new AgentModelsError('rejected');
  // A redirect could carry the key to another host.
  if (res.status >= 300 && res.status < 400) throw new AgentModelsError('unreachable');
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
