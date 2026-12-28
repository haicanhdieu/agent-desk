import type { AgentRuntime, PluginDeps } from '@agentdesk/plugin-sdk';
import { claudePodAccess } from './pod-access';
import { AgentModelsError, listClaudeModels } from './models';

export function createClaudeRuntime(deps: PluginDeps): AgentRuntime {
  const runtime: AgentRuntime = {
    installsPluginsWithoutRunningCode: true,
    credentialEnv: (type) => (type === 'oauth_token' ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'ANTHROPIC_API_KEY'),
    podAccess: ({ credential, baseUrl }) => claudePodAccess(credential, baseUrl),
    launchEnv: ({ model, baseUrl, effort }) => [
      { name: 'AGENT', value: 'claude' },
      ...(model !== ''
        ? [
            { name: 'AGENT_MODEL', value: model },
            { name: 'ANTHROPIC_MODEL', value: model },
          ]
        : []),
      ...(effort ? [{ name: 'AGENT_EFFORT', value: effort }] : []),
      ...(baseUrl ? [{ name: 'ANTHROPIC_BASE_URL', value: baseUrl }] : []),
    ],
    listModels: (input) => listClaudeModels(deps.fetch, input),
    async checkConnection({ credential, baseUrl }) {
      if (credential === null) return 'unsupported';
      try {
        await runtime.listModels({ credential, baseUrl });
        return 'ok';
      } catch (e) {
        // Only the status word leaves; an unexpected error (for example a bad address) reads as unreachable.
        return e instanceof AgentModelsError ? e.kind : 'unreachable';
      }
    },
  };
  return runtime;
}
