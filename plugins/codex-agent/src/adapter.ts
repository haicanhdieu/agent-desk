import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './manifest';
import { codexPodAccess } from './pod-access';
import { OPENAI_MODELS_URL, fetchBearerModelList, statusOf } from './models';

export function createCodexRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    // auth_json is delivered as $CODEX_HOME/auth.json, not an env var.
    credentialEnv: (type) => (type === 'api_key' ? 'CODEX_API_KEY' : null),
    // An API key reaches the pod through the credential broker; a sign-in file has no pod access until a later step.
    podAccess: ({ credential, baseUrl }) => codexPodAccess(credential, baseUrl),
    // Codex has no address field: the address is never read.
    launchEnv: ({ model, effort, credentialType }) => [
      { name: 'AGENT', value: 'codex' },
      // With a key the CLI would open a WebSocket, which the credential broker refuses (commands.sh).
      ...(credentialType === 'api_key' ? [{ name: 'AGENTDESK_CODEX_HTTP', value: '1' }] : []),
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
