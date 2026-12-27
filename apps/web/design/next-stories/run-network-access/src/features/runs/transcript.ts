import type { AgentTranscriptStyle, RunTranscriptEntryDto, RunTranscriptResponse } from '@agentdesk/contracts';
import { useQueryClient, type InfiniteData, type UseInfiniteQueryResult } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { ApiError } from '@agentdesk/contracts/client';
import type { TranscriptItem, TranscriptResult, TranscriptThreadProps } from '../../components';
import type { RunDetailData } from '../../mocks/types';
import { plainText, type TerminalArea } from './detail.map';
import { clockTime } from './map';
import { runsQueries } from './queries';
import { FINAL_LOG_RECHECK_MS } from './useRunEvents';

const NOTIFICATION = '<task-notification>';

/** What the first `<name>` tag of the text holds; to the end of a text that was cut before the tag closed. */
function tag(text: string, name: string): string | undefined {
  const from = text.indexOf(`<${name}>`);
  if (from < 0) return undefined;
  const start = from + name.length + 2;
  const to = text.indexOf(`</${name}>`, start);
  return (to < 0 ? text.slice(start) : text.slice(start, to)).trim();
}

/** A JSON string value inside a JSON text that may be cut. */
function jsonString(text: string, key: string): string | undefined {
  const found = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`).exec(text);
  try {
    return found?.[1] === undefined ? undefined : (JSON.parse(found[1]) as string);
  } catch {
    return undefined;
  }
}

/**
 * Runs saved before the runner drew these itself: an entry typed by no one was saved as a person's message (only read
 * this way for an agent whose manifest says so, `oldTaggedText`), and a subagent call as cut JSON. Told apart by the text
 * alone, so what the runner sends now passes through unchanged.
 */
function readable(
  e: RunTranscriptEntryDto,
  taggedText: boolean,
): Pick<TranscriptItem, 'kind' | 'text' | 'truncated' | 'result'> {
  const same = { kind: e.kind, text: e.text, truncated: e.truncated };
  if (e.kind === 'user' && taggedText) {
    const text = e.text.trimStart();
    if (text.startsWith(NOTIFICATION)) {
      const result = tag(text, 'result');
      return {
        kind: 'notice',
        text: `● ${tag(text, 'summary') ?? 'A background task finished'}`,
        truncated: false,
        ...(result !== undefined &&
          result !== '' && { result: { text: result, folded: true, truncated: e.truncated } }),
      };
    }
    const command = /^<command-(?:name|message)>/.test(text) ? tag(text, 'command-name') : undefined;
    if (command) return { ...same, text: `${command} ${tag(text, 'command-args') ?? ''}`.trim() };
  }
  if (e.kind === 'tool' && e.callId === null && e.text.startsWith('{"')) {
    const description = jsonString(e.text, 'description');
    if (description !== undefined) return { ...same, text: description, truncated: false };
  }
  return same;
}

const resultOf = (e: RunTranscriptEntryDto): TranscriptResult => ({
  text: plainText(e.text),
  failed: e.failed,
  ...(e.format !== null && { format: e.format }),
  ...(e.moreLines !== null && { moreLines: e.moreLines }),
  truncated: e.truncated,
  ...(e.note !== null && { note: plainText(e.note) }),
});

/**
 * Pages (pages[0] is the newest) as oldest-first items. A call's result is part of the call's item; one whose call is
 * on an older page is an item of its own until that page loads. The lowest-seq user entry is the prompt once no older
 * page exists; later user entries are the person's messages. Text is untrusted and goes through plainText.
 */
export function transcriptItems(
  pages: RunTranscriptResponse[],
  agentName: string,
  look?: AgentTranscriptStyle,
): TranscriptItem[] {
  const entries = [...pages].reverse().flatMap((p) => p.items);
  const oldest = pages.at(-1);
  const complete = oldest !== undefined && oldest.nextBefore === null;
  const items: TranscriptItem[] = [];
  const calls = new Map<string, TranscriptItem>();
  let prompt = complete;
  for (const e of entries) {
    const base = { key: String(e.seq), time: clockTime(e.at) };
    if (e.kind === 'result') {
      const call = e.callId === null ? undefined : calls.get(e.callId);
      if (call && !call.result) call.result = resultOf(e);
      else items.push({ ...base, kind: 'result', text: '', truncated: false, result: resultOf(e) });
      continue;
    }
    const { result, ...shown } = readable(e, look?.oldTaggedText === true);
    const item: TranscriptItem = {
      ...base,
      ...shown,
      ...(shown.kind === 'user' && { label: prompt ? 'Prompt' : 'You' }),
      ...(shown.kind === 'agent' && { label: agentName }),
      ...(e.kind === 'tool' && e.tool !== null && { tool: plainText(e.tool) }),
      text: plainText(shown.text),
      ...(result && { result: { ...result, text: plainText(result.text) } }),
      ...(e.callId !== null && e.subagentEntries > 0 && { subagent: { call: e.callId, entries: e.subagentEntries } }),
    };
    if (shown.kind === 'user') prompt = false;
    if (e.kind === 'tool' && e.callId !== null) calls.set(e.callId, item);
    items.push(item);
  }
  return items;
}

/** A transcript query as the view's props: loading, failed with a Retry, or its items. */
export function transcriptView(
  query: UseInfiniteQueryResult<InfiniteData<RunTranscriptResponse>>,
  agentName: string,
  look?: AgentTranscriptStyle,
): TranscriptThreadProps {
  // A failed refetch keeps the pages already loaded; only a load that never succeeded shows the error.
  if (query.data === undefined) {
    if (!query.isError) return { state: 'loading', items: [] };
    return {
      state: 'error',
      items: [],
      ...(query.error instanceof ApiError &&
        query.error.requestId !== undefined && { requestId: query.error.requestId }),
      onRetry: () => void query.refetch(),
    };
  }
  return {
    state: 'ready',
    items: transcriptItems(query.data.pages, agentName, look),
    hasEarlier: query.hasNextPage,
    loadingEarlier: query.isFetchingNextPage,
    onShowEarlier: () => void query.fetchNextPage(),
  };
}

/** The terminal bar's connection while the Transcript shows. */
export function transcriptConnection(area: TerminalArea, empty: boolean): RunDetailData['connection'] {
  if (area === 'pausing') return { state: 'none', label: 'Ending…' };
  if (area === 'paused') return { state: 'ended', label: empty ? 'Paused' : 'Paused, read-only' };
  return { state: 'ended', label: empty ? 'Ended' : 'Ended, read-only' };
}

const GONE: TerminalArea[] = ['paused', 'ended', 'expired'];

/**
 * Refetches the transcript when the pod goes away (the area turns from live or pausing to paused, ended or
 * expired), and once more after FINAL_LOG_RECHECK_MS in case the last lines were stored just after.
 */
export function useTranscriptReload(org: string, projectId: string, number: number, area: TerminalArea): void {
  const qc = useQueryClient();
  const prev = useRef({ area, number });
  useEffect(() => {
    const before = prev.current;
    prev.current = { area, number };
    const turned =
      before.number === number && (before.area === 'live' || before.area === 'pausing') && GONE.includes(area);
    if (!turned) return undefined;
    const queryKey = runsQueries.transcript(org, projectId, number).queryKey;
    void qc.invalidateQueries({ queryKey });
    const recheck = setTimeout(() => void qc.invalidateQueries({ queryKey }), FINAL_LOG_RECHECK_MS);
    return () => clearTimeout(recheck);
  }, [area, qc, org, projectId, number]);
}
