import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './manifest';
import { OPENAI_MODELS_URL, fetchBearerModelList, statusOf } from './models';

export function createCodexRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    // auth_json is delivered as $CODEX_HOME/auth.json, not an env var.
    credentialEnv: (type) => (type === 'api_key' ? 'CODEX_API_KEY' : null),
    // An API key goes through the pod's credential proxy (ADR 0107); a sign-in file is refreshed by the CLI, so it stays.
    credentialProxy: (type) =>
      type === 'api_key'
        ? {
            upstream: 'https://api.openai.com/v1',
            auth: 'bearer',
            placeholder: 'sk-agentdesk-credential-proxy',
            baseUrlEnv: 'OPENAI_BASE_URL',
          }
        : null,
    // Codex has no address field: the address is never read.
    launchEnv: ({ model, effort }) => [
      { name: 'AGENT', value: 'codex' },
      ...(model !== '' ? [{ name: 'AGENT_MODEL', value: model }] : []),
      ...(effort ? [{ name: 'AGENT_EFFORT', value: effort }] : []),
    ],
    async listModels({ credential }) {
      // A sign-in file has no API scope, so there is nothing to ask.
      if (credential.type !== 'api_key') return [...BUILTIN_MODELS];
      return fetchBearerModelList(deps.fetch, OPENAI_MODELS_URL, credential.value);
    },
    async checkConnection({ credential, baseUrl }) {
      if (credential === null || credential.type !== 'api_key') return 'unsupported';
      try {
        await runtime.listModels({ credential, baseUrl });
        return 'ok';
      } catch (e) {
        return statusOf(e);
      }
    },
  };
  return runtime;
}
