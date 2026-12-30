import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createGeminiCliRuntime } from './adapter';
import { manifest } from './manifest';

export const geminiCliAgent: AgentPackage = defineAgentPackage({ manifest, create: createGeminiCliRuntime });

export { AgentModelsError } from './models';
