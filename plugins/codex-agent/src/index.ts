import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createCodexRuntime } from './adapter';
import { manifest } from './manifest';
import { previewCodexPlugins } from './preview';

export const codexAgent: AgentPackage = defineAgentPackage({
  manifest,
  create: createCodexRuntime,
  previewPlugins: previewCodexPlugins,
});

export { AgentModelsError } from './models';
