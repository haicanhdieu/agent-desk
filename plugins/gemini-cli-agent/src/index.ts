import { defineAgentPackage, type AgentPackage } from '@agentdesk/plugin-sdk';
import { createGeminiCliRuntime } from './adapter';
import { manifest } from './manifest';
import { GOOGLE_CLIENT_ID_ENV, GOOGLE_CLIENT_SECRET_ENV } from './sign-in';

export const geminiCliAgent: AgentPackage = defineAgentPackage({
  manifest,
  create: createGeminiCliRuntime,
  configKeys: [GOOGLE_CLIENT_ID_ENV, GOOGLE_CLIENT_SECRET_ENV],
});

export { AgentModelsError } from './models';
