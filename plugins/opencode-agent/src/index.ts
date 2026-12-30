import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createOpencodeRuntime } from './adapter';
import { manifest } from './manifest';
import { previewOpencodePlugins } from './preview';

export const opencodeAgent: AgentPackage = defineAgentPackage({
  manifest,
  create: createOpencodeRuntime,
  previewPlugins: previewOpencodePlugins,
});

export { AgentModelsError } from './models';
