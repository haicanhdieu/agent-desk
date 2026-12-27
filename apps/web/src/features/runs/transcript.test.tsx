import type { AgentTranscriptStyle, RunTranscriptEntryDto, RunTranscriptResponse } from '@agentdesk/contracts';
import { InfiniteQueryObserver, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { mockDb } from '@/mocks/msw/db';
import { jsonResponse, routeHandler } from '@/mocks/msw/http';
import { server } from '@/mocks/msw/node';
import { FINAL_LOG_RECHECK_MS } from './useRunEvents';
import { runsQueries, TRANSCRIPT_PAGE_SIZE } from './queries';
import { transcriptConnection, transcriptItems, useTranscriptReload } from './transcript';
import type { TerminalArea } from './detail.map';

const org = 'alice';
const projectId = ids.project.invoicerApi;

const at = (h: number, m: number) => new Date(2026, 10, 19, h, m).toISOString();
const entry = (seq: number, over: Partial<RunTranscriptEntryDto> = {}): RunTranscriptEntryDto => ({
  seq,
  at: at(14, 13),
  kind: 'agent',
  tool: null,
  text: `message ${seq}`,
  truncated: false,
  callId: null,
  failed: false,
  format: null,
  moreLines: null,
  note: null,
  subagentEntries: 0,
  ...over,
});
const page = (items: RunTranscriptEntryDto[], nextBefore: number | null = null): RunTranscriptResponse => ({
  items,
  nextBefore,
});

describe('transcriptItems', () => {
  it('items are oldest first across pages with You, Prompt and the agent name', () => {
    const newest = page([entry(3, { kind: 'user' }), entry(4)], 3);
    const older = page([entry(1, { kind: 'user' }), entry(2)]);
    const items = transcriptItems([newest, older], 'Claude');
    expect(items.map((i) => [i.key, i.kind, i.label])).toEqual([
      ['1', 'user', 'Prompt'],
      ['2', 'agent', 'Claude'],
      ['3', 'user', 'You'],
      ['4', 'agent', 'Claude'],
    ]);
  });

  it('Prompt only labels the lowest-seq user entry once no older page exists', () => {
    const newestOnly = page([entry(3, { kind: 'user' })], 3);
    expect(transcriptItems([newestOnly], 'Claude')[0]?.label).toBe('You');
    const both = [newestOnly, page([entry(1, { kind: 'user' }), entry(2, { kind: 'user' })])];
    expect(transcriptItems(both, 'Claude').map((i) => i.label)).toEqual(['Prompt', 'You', 'You']);
  });

  it('times are local HH:MM', () => {
    expect(transcriptItems([page([entry(1, { at: at(9, 5) })])], 'Claude')[0]?.time).toBe('09:05');
  });

  it('tool and notice items carry no label', () => {
    const items = transcriptItems(
      [page([entry(1, { kind: 'tool', tool: 'Bash', text: 'dotnet test' }), entry(2, { kind: 'notice' })])],
      'Claude',
    );
    expect(items[0]).toMatchObject({ kind: 'tool', tool: 'Bash' });
    expect(items[0]?.label).toBeUndefined();
    expect(items[1]?.label).toBeUndefined();
    expect(items[1]?.tool).toBeUndefined();
  });

  it('text loses control and bidi characters and truncated is carried', () => {
    const [item] = transcriptItems([page([entry(1, { text: 'a‮b\u0007c', truncated: true })])], 'Claude');
    expect(item).toMatchObject({ text: 'abc', truncated: true });
  });
});

describe('transcriptItems, results and subagents', () => {
  const items = (...entries: RunTranscriptEntryDto[]) => transcriptItems([page(entries)], 'Claude');

  it("puts a call's result in the call's item, also when other calls stand between them", () => {
    const got = items(
      entry(1, { kind: 'tool', tool: 'Bash', callId: 'a' }),
      entry(2, { kind: 'tool', tool: 'Read', callId: 'b' }),
      entry(3, { kind: 'result', callId: 'b', text: 'two' }),
      entry(4, {
        kind: 'result',
        callId: 'a',
        text: 'one\u0007',
        failed: true,
        format: 'diff',
        moreLines: 3,
        note: 'Exit\u202e code: 1',
        truncated: true,
      }),
    );
    expect(got.map((i) => [i.key, i.result?.text])).toEqual([
      ['1', 'one'],
      ['2', 'two'],
    ]);
    expect(got[0]?.result).toEqual({
      text: 'one',
      failed: true,
      format: 'diff',
      moreLines: 3,
      note: 'Exit code: 1',
      truncated: true,
    });
  });

  it('shows a result alone until the older page brings its call', () => {
    const newest = page([entry(3, { kind: 'result', callId: 'a', text: 'out' }), entry(4)], 3);
    expect(transcriptItems([newest], 'Claude').map((i) => i.kind)).toEqual(['result', 'agent']);
    const older = page([entry(2, { kind: 'tool', tool: 'Bash', callId: 'a' })]);
    const both = transcriptItems([newest, older], 'Claude');
    expect(both.map((i) => [i.key, i.kind, i.result?.text])).toEqual([
      ['2', 'tool', 'out'],
      ['4', 'agent', undefined],
    ]);
  });

  it('a call that started a subagent carries its thread and size', () => {
    const got = items(
      entry(1, { kind: 'tool', tool: 'Agent', callId: 'a', subagentEntries: 9 }),
      entry(2, { kind: 'tool', tool: 'Bash', callId: 'b' }),
    );
    expect(got.map((i) => i.subagent)).toEqual([{ call: 'a', entries: 9 }, undefined]);
  });
});

const TAGGED: AgentTranscriptStyle = {
  userMark: '',
  agentMark: '',
  toolMark: '',
  resultMark: '',
  toolLabel: 'call',
  layout: 'lines',
  oldTaggedText: true,
};

describe('transcriptItems, runs saved before the runner drew the conversation', () => {
  const one = (over: Partial<RunTranscriptEntryDto>) => transcriptItems([page([entry(1, over)])], 'Claude', TAGGED)[0];
  const note = (inner: string) => `<task-notification>\n<task-id>x</task-id>\n${inner}`;

  it('a background task that finished is a notice with its answer folded, not something a person typed', () => {
    const text = note('<summary>Agent "Find" finished</summary>\n<result>Two\ncallers</result>\n</task-notification>');
    expect(one({ kind: 'user', text })).toEqual({
      key: '1',
      time: '14:13',
      kind: 'notice',
      text: '● Agent "Find" finished',
      truncated: false,
      result: { text: 'Two\ncallers', report: true, truncated: false },
    });
    expect(
      one({ kind: 'user', text: note('<summary>Done</summary>\n<result>cut he'), truncated: true })?.result,
    ).toEqual({
      text: 'cut he',
      report: true,
      truncated: true,
    });
    expect(one({ kind: 'user', text: note('') })).toMatchObject({ text: '● A background task finished' });
    expect(one({ kind: 'user', text: note('') })?.result).toBeUndefined();
  });

  it('a notice does not take the Prompt label', () => {
    const got = transcriptItems(
      [page([entry(1, { kind: 'user', text: note('') }), entry(2, { kind: 'user', text: 'Hi' })])],
      'Claude',
      TAGGED,
    );
    expect(got.map((i) => i.label)).toEqual([undefined, 'Prompt']);
  });

  it('an agent whose manifest does not say so keeps such a text as it was typed', () => {
    const text = note('<summary>Done</summary>');
    const plain = { ...TAGGED, oldTaggedText: false };
    for (const look of [undefined, plain]) {
      const [item] = transcriptItems([page([entry(1, { kind: 'user', text })])], 'Codex', look);
      expect(item).toMatchObject({ kind: 'user', text });
    }
  });

  it('a slash command reads as it was typed', () => {
    const text =
      '<command-message>dev</command-message>\n<command-name>/dev</command-name>\n<command-args>fix it</command-args>';
    expect(one({ kind: 'user', text })).toMatchObject({ kind: 'user', text: '/dev fix it', label: 'Prompt' });
    expect(one({ kind: 'user', text: '<command-name>/clear</command-name>' })?.text).toBe('/clear');
    expect(one({ kind: 'user', text: '<command-name>' })?.text).toBe('<command-name>');
  });

  it("a subagent call shows its description, and a new run's call is left as it is", () => {
    const text = '{"description":"Find \\"all\\" callers","prompt":"List every';
    expect(one({ kind: 'tool', tool: 'Agent', text, truncated: true })).toMatchObject({
      text: 'Find "all" callers',
      truncated: false,
    });
    expect(one({ kind: 'tool', tool: 'x', text, callId: 'c' })?.text).toBe(text);
    expect(one({ kind: 'tool', tool: 'Grep', text: '{"pattern":"foo"}' })?.text).toBe('{"pattern":"foo"}');
    expect(one({ kind: 'tool', tool: 'x', text: '{"description":"cut he' })?.text).toBe('{"description":"cut he');
  });
});

describe('transcriptConnection', () => {
  it('gives Ending…, Paused, read-only, Paused, Ended, read-only and Ended', () => {
    expect(transcriptConnection('pausing', false)).toEqual({ state: 'none', label: 'Ending…' });
    expect(transcriptConnection('paused', false)).toEqual({ state: 'ended', label: 'Paused, read-only' });
    expect(transcriptConnection('paused', true)).toEqual({ state: 'ended', label: 'Paused' });
    expect(transcriptConnection('ended', false)).toEqual({ state: 'ended', label: 'Ended, read-only' });
    expect(transcriptConnection('expired', false)).toEqual({ state: 'ended', label: 'Ended, read-only' });
    expect(transcriptConnection('ended', true)).toEqual({ state: 'ended', label: 'Ended' });
  });
});

describe('runsQueries.transcript', () => {
  afterEach(() => mockDb.reset());

  it('fetches the newest page, then the older page with before', async () => {
    const calls: Array<{ before: string | null; limit: string | null }> = [];
    server.use(
      routeHandler('runs.transcript', (request) => {
        const url = new URL(request.url);
        const before = url.searchParams.get('before');
        calls.push({ before, limit: url.searchParams.get('limit') });
        return Promise.resolve(
          jsonResponse(before === null ? page([entry(5), entry(6)], 5) : page([entry(1), entry(2)])),
        );
      }),
    );
    const qc = new QueryClient();
    const options = runsQueries.transcript(org, projectId, 61);
    expect(options.queryKey).toEqual([...runsQueries.detail(org, projectId, 61).queryKey, 'transcript']);
    const observer = new InfiniteQueryObserver(qc, options);
    const first = await observer.refetch();
    expect(first.data?.pages[0]?.items.map((e) => e.seq)).toEqual([5, 6]);
    expect(first.data?.pages.at(-1)?.nextBefore).toBe(5);
    const next = await observer.fetchNextPage();
    expect(next.data?.pages.map((p) => p.items.map((e) => e.seq))).toEqual([
      [5, 6],
      [1, 2],
    ]);
    expect(next.data?.pages.at(-1)?.nextBefore).toBeNull();
    expect(calls).toEqual([
      { before: null, limit: String(TRANSCRIPT_PAGE_SIZE) },
      { before: '5', limit: String(TRANSCRIPT_PAGE_SIZE) },
    ]);
  });

  it("asks for a subagent's thread by its call, under the run's transcript key", async () => {
    const parents: Array<string | null> = [];
    server.use(
      routeHandler('runs.transcript', (request) => {
        parents.push(new URL(request.url).searchParams.get('parent'));
        return Promise.resolve(jsonResponse(page([entry(9)])));
      }),
    );
    const options = runsQueries.transcript(org, projectId, 61, 'call-1');
    const main = runsQueries.transcript(org, projectId, 61).queryKey;
    expect(options.queryKey.slice(0, main.length)).toEqual([...main]);
    await new QueryClient().fetchInfiniteQuery(options);
    expect(parents).toEqual(['call-1']);
  });

  it('refetches cached pages when it is mounted again', async () => {
    let requests = 0;
    server.use(
      routeHandler('runs.transcript', () => {
        requests += 1;
        return Promise.resolve(jsonResponse(page([entry(requests)])));
      }),
    );
    const qc = new QueryClient();
    const options = runsQueries.transcript(org, projectId, 61);
    await qc.fetchInfiniteQuery(options);
    expect(requests).toBe(1);
    const observer = new InfiniteQueryObserver(qc, options);
    const unsubscribe = observer.subscribe(() => undefined);
    await vi.waitFor(() => expect(requests).toBe(2));
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.pages[0]?.items[0]?.seq).toBe(2));
    unsubscribe();
  });
});

describe('useTranscriptReload', () => {
  afterEach(() => vi.useRealTimers());

  const setup = () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const hook = renderHook(({ area }: { area: TerminalArea }) => useTranscriptReload(org, projectId, 61, area), {
      wrapper,
      initialProps: { area: 'live' as TerminalArea },
    });
    return { spy, hook };
  };
  const key = runsQueries.transcript(org, projectId, 61).queryKey;

  it('invalidates when a pausing run becomes paused and not while it stays live', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { spy, hook } = setup();
    hook.rerender({ area: 'live' });
    hook.rerender({ area: 'pausing' });
    expect(spy).not.toHaveBeenCalled();
    hook.rerender({ area: 'paused' });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith({ queryKey: key });
    act(() => vi.advanceTimersByTime(FINAL_LOG_RECHECK_MS));
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('a paused run that goes on to resume or start reloads nothing more', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { spy, hook } = setup();
    hook.rerender({ area: 'paused' });
    expect(spy).toHaveBeenCalledTimes(1);
    hook.rerender({ area: 'resuming' });
    hook.rerender({ area: 'starting' });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
