import type { AgentTranscriptStyle } from '@agentdesk/contracts';
import { useInfiniteQuery } from '@tanstack/react-query';
import { TranscriptThread } from '@/components';
import { runsQueries } from './queries';
import { transcriptView } from './transcript';

export interface SubagentTranscriptProps {
  org: string;
  projectId: string;
  number: number;
  /** The call that started the subagent. */
  call: string;
  agentName: string;
  look?: AgentTranscriptStyle | undefined;
}

/** What a subagent said and did, loaded when it is opened; a subagent it started itself opens the same way. */
export function SubagentTranscript(props: SubagentTranscriptProps) {
  const { org, projectId, number, call, agentName, look } = props;
  const query = useInfiniteQuery(runsQueries.transcript(org, projectId, number, call));
  return (
    <TranscriptThread
      {...transcriptView(query, agentName, look)}
      {...(look && { look })}
      renderSubagent={(nested) => <SubagentTranscript {...props} call={nested} />}
    />
  );
}
