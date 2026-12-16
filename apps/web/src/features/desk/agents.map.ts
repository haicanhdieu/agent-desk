import type { AgentDto, AgentPluginDto } from '@agentdesk/contracts';
import { agentRowView } from '@/mocks/agent';
import type { AgentRowView } from '@/mocks/types';

/**
 * One row of the Agents list, built from the DTO and the effective agent plugins (names are text, never markup). A
 * provider that is in no plugin list still renders, with its id as the label.
 */
export function toAgentRowView(agent: AgentDto, plugins?: readonly AgentPluginDto[]): AgentRowView {
  return agentRowView(agent, plugins);
}
