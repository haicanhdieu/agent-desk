import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { BUILTIN_MODELS } from './manifest';
import { codexPodAccess } from './pod-access';
import { refreshSignIn, signInExpiresAt } from './sign-in';
import { OPENAI_MODELS_URL, fetchBearerModelList, statusOf } from './models';

export function createCodexRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    installsPluginsWithoutRunningCode: true,
    // auth_json is delivered as $CODEX_HOME/auth.json, not an env var.
    credentialEnv: (type) => (type === 'api_key' ? 'CODEX_API_KEY' : null),
    // Both kinds reach the pod through the credential broker.
    podAccess: ({ credential, baseUrl }) => codexPodAccess(credential, baseUrl),
    // Codex has no address field: the address is never read.
    launchEnv: ({ model, effort, credentialType }) => [
      { name: 'AGENT', value: 'codex' },
      // The CLI would open a WebSocket, which the credential broker refuses: commands.sh names the same backend with
      // WebSockets off.
      ...(credentialType === 'api_key'
        ? [{ name: 'AGENTDESK_CODEX_BASE_URL', value: 'https://api.openai.com/v1' }]
        : []),
      ...(credentialType === 'auth_json'
        ? [{ name: 'AGENTDESK_CODEX_BASE_URL', value: 'https://chatgpt.com/backend-api/codex' }]
        : []),
      ...(model !== '' ? [{ name: 'AGENT_MODEL', value: model }] : []),
      ...(effort ? [{ name: 'AGENT_EFFORT', value: effort }] : []),
    ],
    signInExpiresAt: ({ type, value }) => (type === 'auth_json' ? signInExpiresAt(value) : null),
    refreshSignIn: ({ value }) => refreshSignIn(value, deps),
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
