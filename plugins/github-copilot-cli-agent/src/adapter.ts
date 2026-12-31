import type { AgentCredentialType, AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { AgentModelsError, BUILTIN_MODELS, fetchProviderModels, modelsUrl, statusOf } from './models';
import { copilotPodAccess } from './pod-access';

// Copilot takes no sign-in file.
const CREDENTIAL_ENV: Record<AgentCredentialType, string | null> = {
  oauth_token: 'COPILOT_GITHUB_TOKEN',
  api_key: 'COPILOT_PROVIDER_API_KEY',
  auth_json: null,
};

export function createGithubCopilotCliRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    credentialEnv: (type) => CREDENTIAL_ENV[type],
    // Both sign-in choices reach the pod through the credential broker.
    podAccess: ({ credential, baseUrl }) => copilotPodAccess(credential, baseUrl),
    // No effort setting. The address is set for the own provider only: the runner's scripts read it as that choice.
    launchEnv: ({ model, baseUrl, credentialType }) => [
      { name: 'AGENT', value: 'github-copilot-cli' },
      ...(model !== '' ? [{ name: 'AGENT_MODEL', value: model }] : []),
      ...(credentialType === 'api_key' && baseUrl ? [{ name: 'AGENTDESK_COPILOT_BASE_URL', value: baseUrl }] : []),
    ],
    async listModels({ credential, baseUrl }) {
      // Only an own provider has a list to ask.
      if (credential.type !== 'api_key') return [...BUILTIN_MODELS];
      if (baseUrl === null) throw new AgentModelsError('unreachable');
      return fetchProviderModels(deps.fetch, modelsUrl(baseUrl), credential.value);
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
