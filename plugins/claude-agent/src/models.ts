import { z } from 'zod';
import type { AgentConnectionStatus, AgentCredentialType, AgentModelOption } from '@agentdesk/plugin-sdk';

export const CLAUDE_DEFAULT_BASE_URL = 'https://api.anthropic.com';

const MAX_PAGES = 5;
/** One budget for the whole list, all pages together. */
export const LIST_TIMEOUT_MS = 5000;

export type AgentModelsErrorKind = Exclude<AgentConnectionStatus, 'ok' | 'unsupported'>;

/** The only error `listModels` throws: it carries a status word and nothing the provider said. */
export class AgentModelsError extends Error {
  readonly kind: AgentModelsErrorKind;
  constructor(kind: AgentModelsErrorKind) {
    super(`agent models: ${kind}`);
    this.name = 'AgentModelsError';
    this.kind = kind;
  }
}

const ModelsPage = z.object({
  data: z.array(z.object({ id: z.string(), display_name: z.string().optional() })),
  has_more: z.boolean().optional(),
  last_id: z.string().nullish(),
});

/** The same model-id rule the API applies (`AgentModelId`); a plugin cannot import contracts. */
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]+-]{0,199}$/;

/** Public https only, no credentials, query or fragment, printable ASCII. Private addresses are refused by the host's guarded fetch. */
function isAllowedBaseUrl(raw: string): boolean {
  if (!/^https:\/\/[\x21-\x5b\x5d-\x7e]*$/.test(raw) || raw.includes('?') || raw.includes('#')) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  return host !== '' && host !== 'localhost' && !host.endsWith('.localhost');
}

function requestHeaders(credential: { type: AgentCredentialType; value: string }): Record<string, string> {
  const base = { 'anthropic-version': '2023-06-01' };
  return credential.type === 'api_key'
    ? { ...base, 'x-api-key': credential.value }
    : { ...base, authorization: `Bearer ${credential.value}`, 'anthropic-beta': 'oauth-2025-04-20' };
}

/** `<base>` with trailing slashes stripped from its path, plus `/v1/models` and the paging query. */
function pageUrl(baseUrl: string, afterId: string | null): URL {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/models`;
  url.search = '';
  url.hash = '';
  url.searchParams.set('limit', '1000');
  if (afterId !== null) url.searchParams.set('after_id', afterId);
  return url;
}

export async function listClaudeModels(
  fetchImpl: typeof fetch,
  input: { credential: { type: AgentCredentialType; value: string }; baseUrl: string | null },
): Promise<AgentModelOption[]> {
  const { credential, baseUrl } = input;
  // An address the contract would refuse never gets a request (defense in depth behind the API's validation).
  if (baseUrl !== null && !isAllowedBaseUrl(baseUrl)) throw new AgentModelsError('unreachable');
  const headers = requestHeaders(credential);
  const seen = new Set<string>();
  const models: AgentModelOption[] = [];
  let afterId: string | null = null;
  const deadline = Date.now() + LIST_TIMEOUT_MS;
  for (let page = 0; page < MAX_PAGES; page++) {
    const left = deadline - Date.now();
    if (left <= 0) throw new AgentModelsError('unreachable');
    let res: Response;
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), left);
    try {
      res = await fetchImpl(pageUrl(baseUrl ?? CLAUDE_DEFAULT_BASE_URL, afterId).href, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: abort.signal,
      });
    } catch {
      clearTimeout(timer);
      // Any transport failure (guarded refusal, timeout, network, bad address) reads as unreachable; the cause is dropped on purpose.
      throw new AgentModelsError('unreachable');
    }
    if (res.status === 401 || res.status === 403) {
      clearTimeout(timer);
      throw new AgentModelsError('rejected');
    }
    // A redirect is never followed: it could carry the credential to another host.
    if (res.status >= 300 && res.status < 400) {
      clearTimeout(timer);
      throw new AgentModelsError('unreachable');
    }
    if (res.status < 200 || res.status >= 300) {
      clearTimeout(timer);
      throw new AgentModelsError('invalid');
    }
    let json: unknown;
    try {
      // The timer stays armed while the body is read, so a stalled body is cut at the same budget.
      json = await res.json();
    } catch {
      throw new AgentModelsError(abort.signal.aborted ? 'unreachable' : 'invalid');
    } finally {
      clearTimeout(timer);
    }
    const parsed = ModelsPage.safeParse(json);
    if (!parsed.success) throw new AgentModelsError('invalid');
    for (const m of parsed.data.data) {
      // The contract trims ids, so the trimmed value is the model; keep that one everywhere.
      const id = m.id.trim();
      if (!MODEL_ID.test(id) || seen.has(id)) continue;
      seen.add(id);
      models.push({ id, label: m.display_name ?? id });
    }
    const next = parsed.data.last_id;
    if (!parsed.data.has_more || !next) break;
    afterId = next;
  }
  return models;
}
