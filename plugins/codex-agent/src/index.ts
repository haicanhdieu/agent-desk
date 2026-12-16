// Placeholder until the plugin is implemented.
import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createCodexRuntime } from './adapter';
import { manifest } from './manifest';

export const codexAgent: AgentPackage = defineAgentPackage({ manifest, create: createCodexRuntime });

export { AgentModelsError } from './models';
