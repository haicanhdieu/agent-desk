import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createOpencodeRuntime } from './adapter';
import { manifest } from './manifest';

export const opencodeAgent: AgentPackage = defineAgentPackage({ manifest, create: createOpencodeRuntime });

export { AgentModelsError } from './models';
