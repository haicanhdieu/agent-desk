import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createClaudeRuntime } from './adapter';
import { claudeManifest } from './manifest';

export { AgentModelsError, CLAUDE_DEFAULT_BASE_URL, LIST_TIMEOUT_MS, type AgentModelsErrorKind } from './models';

export const claudeAgent: AgentPackage = defineAgentPackage({
  manifest: claudeManifest,
  create: createClaudeRuntime,
});
