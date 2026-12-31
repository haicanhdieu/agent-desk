import { z } from 'zod';

/**
 * The names offered with a GitHub token, where no live list exists. From the design, not from the pinned CLI: whether a
 * Copilot plan allows one shows only at run time, and any other id can be typed. test/fixtures/spike.json records it.
 */
export const BUILTIN_MODELS: readonly { id: string; label: string }[] = [
  { id: 'claude-opus-5.5', label: 'Claude Opus 5.5' },
  { id: 'claude-sonnet-5.5', label: 'Claude Sonnet 5.5' },
  { id: 'claude-haiku-5.5', label: 'Claude Haiku 5.5' },
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
];

/** One budget for a list call. */
const LIST_TIMEOUT_MS = 5000;
/** A list body larger than this is refused. */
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
 * `<address>/models` for an own provider. An address the contract would refuse (not public https, or with credentials,
 * a query or a fragment) is an AgentModelsError: nothing may be sent to it. Private hosts are refused by the host's
 * guarded fetch.
 */
export function modelsUrl(baseUrl: string): string {
  const refused = new AgentModelsError('unreachable');
  if (baseUrl.length > MAX_ADDRESS_CHARS || !/^https:\/\/[\x21-\x7e]*$/.test(baseUrl) || /[?#\\]/.test(baseUrl)) {
    throw refused;
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw refused;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (url.username !== '' || url.password !== '') throw refused;
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) throw refused;
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  return url.href;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * GET the own provider's `{ data: [{ id }] }` list with a Bearer key through the host's fetch. A redirect is never
 * followed. Every failure is an AgentModelsError carrying only a kind. Hostile and duplicate ids are dropped.
 */
export async function fetchProviderModels(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
): Promise<{ id: string; label: string }[]> {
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
  if (res.status >= 500 || (res.status >= 300 && res.status < 400)) throw new AgentModelsError('unreachable');
  if (res.status < 200 || res.status >= 300 || text.length > MAX_BODY_CHARS) throw new AgentModelsError('invalid');
  const parsed = ModelsBody.safeParse(parseJson(text));
  if (!parsed.success) throw new AgentModelsError('invalid');
  const ids = new Set<string>();
  for (const model of parsed.data.data) {
    const id = ModelId.safeParse(model.id);
    if (id.success) ids.add(id.data);
  }
  return [...ids].map((id) => ({ id, label: id }));
}

/** The status word for a failed list; anything unexpected reads as unreachable. */
export function statusOf(e: unknown): 'rejected' | 'unreachable' | 'invalid' {
  return e instanceof AgentModelsError ? e.kind : 'unreachable';
}
