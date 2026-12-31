import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createGithubCopilotCliRuntime } from './adapter';
import { manifest } from './manifest';

export const githubCopilotCliAgent: AgentPackage = defineAgentPackage({
  manifest,
  create: createGithubCopilotCliRuntime,
});

export { AgentModelsError } from './models';
