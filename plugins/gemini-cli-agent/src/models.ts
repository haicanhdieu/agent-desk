import { z } from 'zod';

/**
 * The pinned CLI's own valid-model list (gemini-cli 0.74.1, config/models.js) without previews: the names offered when
 * no live list exists. test/fixtures/spike.json records where they come from.
 */
export const BUILTIN_MODELS: readonly { id: string; label: string }[] = [
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash' },
  { id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash' },
  { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash Lite' },
  { id: 'gemini-3.1-flash-lite', label: 'Gemini 3.1 Flash Lite' },
  { id: 'gemini-3-flash', label: 'Gemini 3 Flash' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro' },
  { id: 'gemma-4-31b-it', label: 'Gemma 4 31B' },
  { id: 'gemma-4-26b-a4b-it', label: 'Gemma 4 26B A4B' },
];

/** One budget for a whole list call, every page included. */
const LIST_TIMEOUT_MS = 5000;
/** A page larger than this is refused. */
const MAX_BODY_CHARS = 1_000_000;
/** A list that still names a next page after this many is refused. */
const MAX_PAGES = 20;

export const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/** Why a model list failed. Carries only a kind, never the credential or the cause. */
export class AgentModelsError extends Error {
  constructor(readonly kind: 'rejected' | 'unreachable' | 'invalid') {
    super(`model list failed: ${kind}`);
    this.name = 'AgentModelsError';
  }
}

const ModelsBody = z.object({
  models: z.array(z.object({ name: z.unknown(), supportedGenerationMethods: z.unknown() })),
  nextPageToken: z.string().optional(),
});

/** Google answers a wrong key with 400 and this reason, not with 401. */
const KeyInvalid = z.object({
  error: z.object({ details: z.array(z.object({ reason: z.unknown() })) }),
});

// The same shape the API accepts for an agent's model name.
const ModelId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]{0,199}$/);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function refusalOf(status: number, json: unknown): AgentModelsError {
  const keyInvalid =
    status === 400 && KeyInvalid.safeParse(json).data?.error.details.some((d) => d.reason === 'API_KEY_INVALID');
  if (keyInvalid || status === 401 || status === 403) return new AgentModelsError('rejected');
  // A redirect could carry the key to another host.
  if (status >= 500 || (status >= 300 && status < 400)) return new AgentModelsError('unreachable');
  return new AgentModelsError('invalid');
}

async function fetchPage(
  fetchImpl: typeof fetch,
  url: string,
  key: string,
  signal: AbortSignal,
): Promise<z.infer<typeof ModelsBody>> {
  let res: Response;
  let text: string;
  try {
    res = await fetchImpl(url, { headers: { 'x-goog-api-key': key }, redirect: 'manual', signal });
    text = await res.text();
  } catch {
    // The cause is dropped on purpose: it may quote the request.
    throw new AgentModelsError('unreachable');
  }
  const json = text.length > MAX_BODY_CHARS ? undefined : parseJson(text);
  if (res.status < 200 || res.status >= 300) throw refusalOf(res.status, json);
  const parsed = ModelsBody.safeParse(json);
  if (!parsed.success) throw new AgentModelsError('invalid');
  return parsed.data;
}

/**
 * The Gemini API's models that generate content, over every page, with the key in a header and never in the address.
 * Every failure is an AgentModelsError carrying only a kind. Hostile and duplicate names are dropped.
 */
export async function fetchGeminiModels(
  fetchImpl: typeof fetch,
  key: string,
): Promise<{ id: string; label: string }[]> {
  const signal = AbortSignal.timeout(LIST_TIMEOUT_MS);
  const ids = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = token ? `${GEMINI_MODELS_URL}?${new URLSearchParams({ pageToken: token })}` : GEMINI_MODELS_URL;
    const body = await fetchPage(fetchImpl, url, key, signal);
    for (const { name, supportedGenerationMethods: methods } of body.models) {
      if (typeof name !== 'string' || !Array.isArray(methods) || !methods.includes('generateContent')) continue;
      const id = ModelId.safeParse(name.replace(/^models\//, ''));
      if (id.success) ids.add(id.data);
    }
    token = body.nextPageToken;
    if (!token) return [...ids].map((id) => ({ id, label: id }));
  }
  throw new AgentModelsError('invalid');
}

/** The status word for a failed list; anything unexpected reads as unreachable. */
export function statusOf(e: unknown): 'rejected' | 'unreachable' | 'invalid' {
  return e instanceof AgentModelsError ? e.kind : 'unreachable';
}
