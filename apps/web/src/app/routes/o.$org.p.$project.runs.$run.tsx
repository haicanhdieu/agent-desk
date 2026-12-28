import { can, type AgentActivity, type RunListItem } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useInfiniteQuery, useQuery, useSuspenseQuery, type UseQueryResult } from '@tanstack/react-query';
import { createFileRoute, notFound } from '@tanstack/react-router';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { toastFromError } from '@/app/boundaries';
import {
  PageSearch,
  pageOfSearch,
  pageToSearch,
  useClampToLastPage,
  usePaginationProps,
  usePageSize,
  WHOLE_SET,
} from '@/app/pagination';
import { useNow } from '@/app/useNow';
import type { RunBlockedSitesProps, TerminalKey, TranscriptProps } from '@/components';
import type { LiveTerminalHandle, TerminalSize } from '@/components/LiveTerminal';
import { ProjectNotices } from '@/components/ProjectNotices';
import { BELOW_DESKTOP, Banner, Skeleton, useMediaQuery, useToast } from '@/ds';
import { useAccess } from '@/features/access/guards';
import { providersQuery } from '@/features/connections/queries';
import { projectNoticesOf } from '@/features/projects/map';
import { useProjectPlugins } from '@/features/projects/plugins';
import { mapActivity, mapRunChip } from '@/features/runs/activity.map';
import {
  scrollbackLines,
  scrollbackText,
  streamConnection,
  terminalArea,
  terminalConnection,
  toBlockedSiteViews,
  toRunDetail,
  waitingOf,
  withDetailPrStates,
} from '@/features/runs/detail.map';
import { isFinal, numberOfRef, prRefsOf, runRefsOf, sideNoticesOf } from '@/features/runs/map';
import {
  useCancelRun,
  useCloseSession,
  useExtendSession,
  useFinishRun,
  useResumeRun,
  useStopRun,
} from '@/features/runs/mutations';
import { useProjectPage } from '@/features/runs/page';
import { runsQueries, usePrStates } from '@/features/runs/queries';
import { SubagentTranscript } from '@/features/runs/SubagentTranscript';
import { transcriptConnection, transcriptView, useTranscriptReload } from '@/features/runs/transcript';
import { useFinalLogReload, useRunEventsView } from '@/features/runs/useRunEvents';
import { useTerminal } from '@/features/runs/useTerminal';
import { useVisualViewportHeight } from '@/features/runs/useVisualViewportHeight';
import type { RunActivityView } from '@/mocks/types';
import { RunDetail } from '@/screens';

// xterm downloads only when a run detail shows a terminal.
const LiveTerminal = lazy(() => import('@/components/LiveTerminal'));

const GAVE_UP_BODY = 'The agent keeps working; tmux holds the session. Reconnect to attach to the terminal again.';

/** `$run` is the per-project run number. */
const NO_RUNS: RunListItem[] = [];

const RunParam = z.string().regex(/^[1-9]\d{0,8}$/);

export const Route = createFileRoute('/o/$org/p/$project/runs/$run')({
  staticData: {
    chrome: { mode: 'standard', scope: 'project', item: 'runs', parent: true, fill: true, startCollapsed: true },
  },
  // `page`: of the Blocked sites list; an invalid one is page 1.
  validateSearch: PageSearch,
  beforeLoad: ({ params }) => {
    if (!RunParam.safeParse(params.run).success) throw notFound();
  },
  loader: async ({ context: { queryClient }, params: { org, project, run } }) => {
    const number = Number(run);
    // An unknown number, or another org's run (the API answers 404), is not found.
    const dto = await queryClient.ensureQueryData(runsQueries.detail(org, project, number)).catch((e: unknown) => {
      throw e instanceof ApiError && e.status === 404 ? notFound() : e;
    });
    await Promise.all([
      queryClient.ensureQueryData(runsQueries.events(org, project, number, isFinal(dto.status))),
      // The chain: every run on the same ticket. A ticketless run (a spawner's) has no chain to load.
      dto.ticket === null
        ? undefined
        : queryClient.ensureQueryData(
            runsQueries.list(org, project, { filter: 'all', ticket: dto.ticket.ref, ...WHOLE_SET }),
          ),
    ]);
  },
  component: RunDetailRoute,
});

/** The Activity section's state: loading, the mapped activity (marked stale while the stream reconnects) or an error. */
function activityViewOf(
  query: Pick<UseQueryResult<AgentActivity>, 'data' | 'error' | 'isError'>,
  stale: boolean,
  now: Date,
): RunActivityView {
  if (query.data !== undefined) {
    const view = mapActivity(query.data, now);
    return view.state === 'ready' ? { ...view, stale } : view;
  }
  if (!query.isError) return { state: 'loading' };
  // Never an invented id: the section shows one only when the API gave it.
  const requestId = query.error instanceof ApiError ? (query.error.requestId ?? '') : '';
  return { state: 'error', message: 'The activity could not be loaded.', requestId };
}

/**
 * The Blocked sites section's props. `count` is the run's: a higher one than the shown page knows reloads that page,
 * unless it is full. A page past the end (an old link) gives way to the last one.
 */
function useBlockedSites(org: string, runId: string, count: number): RunBlockedSitesProps {
  const page = pageOfSearch(Route.useSearch());
  const navigate = Route.useNavigate();
  const [pageSize] = usePageSize();
  const query = useQuery({ ...runsQueries.blockedSites(org, runId, { page, pageSize }), enabled: count > 0 });
  const { data, isPlaceholderData, refetch } = query;
  const go = useCallback((next: number) => void navigate({ search: { page: pageToSearch(next) } }), [navigate]);
  const clamp = useCallback(
    (last: number) => void navigate({ search: { page: pageToSearch(last) }, replace: true }),
    [navigate],
  );
  useClampToLastPage(page, pageSize, data !== undefined && !isPlaceholderData ? data.total : 0, clamp);
  // Asked for once per count and page, so a server that still answers the old total is not asked in a loop.
  const asked = useRef<string>(undefined);
  const behind = data !== undefined && !isPlaceholderData && count > data.total && data.items.length < data.pageSize;
  useEffect(() => {
    const key = `${runId}:${page}:${pageSize}:${count}`;
    if (!behind || asked.current === key) return;
    asked.current = key;
    void refetch();
  }, [behind, runId, page, pageSize, count, refetch]);
  const pagination = usePaginationProps({
    page: data?.page ?? page,
    pageSize: data?.pageSize,
    total: count,
    busy: isPlaceholderData,
    go,
  });
  // The last list stays through a failed reload.
  const state: RunBlockedSitesProps['state'] =
    data !== undefined
      ? { kind: 'ready', sites: toBlockedSiteViews(data.items) }
      : query.isError
        ? {
            kind: 'error',
            ...(query.error instanceof ApiError &&
              query.error.requestId !== undefined && { requestId: query.error.requestId }),
          }
        : { kind: 'loading' };
  return { count, state, onRetry: () => void refetch(), pagination };
}

function RunDetailRoute() {
  const { org, project: projectId, run } = Route.useParams();
  const number = Number(run);
  const now = useNow();
  const toast = useToast();
  const page = useProjectPage(org, projectId, now);
  const { data: dto } = useSuspenseQuery(runsQueries.detail(org, projectId, number));
  const final = isFinal(dto.status);
  const { data: events } = useSuspenseQuery(runsQueries.events(org, projectId, number, final));
  // The chain: only a run with a ticket has one (the loader already holds it). A ticketless run asks for nothing.
  const { data: ticketRuns } = useQuery({
    ...runsQueries.list(org, projectId, { filter: 'all', ticket: dto.ticket?.ref, ...WHOLE_SET }),
    enabled: dto.ticket !== null,
  });
  // The list filter takes a ref alone: a repository issue and a board ticket may share one, so keep this run's side.
  const ticketRunItems = useMemo(
    () => ticketRuns?.items.filter((r) => r.ticketSide === dto.ticketSide) ?? NO_RUNS,
    [ticketRuns, dto.ticketSide],
  );
  // The PR's live state: a separate, non-blocking request in the component (never the loader); neutral until it lands.
  // The ticket's linked tickets come with this run's entry in the list; their PRs are asked for too.
  const linkedTickets = ticketRunItems.find((r) => r.id === dto.id)?.linkedTickets ?? [];
  const prStates = usePrStates(
    org,
    projectId,
    prRefsOf([dto.ticket, ...linkedTickets].map((t) => t && { kind: t.kind, number: numberOfRef(t.ref) })),
  );
  // Live status and log while the run is not final.
  const { connection: stream, stale } = useRunEventsView(org, projectId, number, dto.id, !final);
  // The run's activity: its own request, so a failure shows in the Activity section only. The stream patches the same
  // cache entry; `stale` marks it while the stream reconnects.
  const activityQuery = useQuery(runsQueries.activity(org, dto.id));
  const activityView = activityViewOf(activityQuery, stale, now);
  const blockedSites = useBlockedSites(org, dto.id, dto.blockedSiteCount);
  // The chip comes from the run's summary until the activity arrives, so it shows before the GET answers.
  const chip = mapRunChip({ status: dto.status, activity: dto.activity ?? null }, activityView);
  // Turned final while open: the run and its log (the final scrollback) reload.
  useFinalLogReload(org, projectId, number, final);
  // The live terminal, while the run is running or idle and its session is not ending (then the page says "Pausing"
  // and opens no socket; the run stream brings the park). The socket opens once the (lazy) terminal has mounted, so
  // no output arrives before there is a terminal to write it to.
  // The terminal's colour hint comes from the run agent's manifest (`terminal.themeRemap`), never from its name.
  // The terminal waits for the manifest to settle (answered or failed), so a late hint never disposes and reopens it.
  const pluginsQuery = useProjectPlugins(projectId);
  const manifestPending = pluginsQuery.isPending;
  const pluginAgents = pluginsQuery.data?.agents;
  const runAgent = pluginAgents?.find((p) => p.id === dto.agent.provider);
  const themeRemap = runAgent?.terminal?.themeRemap;
  // The terminal is named by the manifest's label ("Claude Code terminal"), never by an agent name written here.
  const terminalLabel = runAgent ? `${runAgent.capabilities.label} terminal` : undefined;
  const agentLabel = runAgent?.capabilities.label;
  const area = terminalArea(dto, events);
  const live = area === 'live';
  const pausing = area === 'pausing';
  const termRef = useRef<LiveTerminalHandle | null>(null);
  const [termReady, setTermReady] = useState(false);
  const attachTerm = useCallback((handle: LiveTerminalHandle | null) => {
    termRef.current = handle;
    if (handle) setTermReady(true);
  }, []);
  const term = useTerminal(dto.id, live && termReady, termRef, { org, projectId, number });
  // The size the live terminal fitted to, for the bar ("132×44"). Kept with its run, so another run never shows it.
  const [fitted, setFitted] = useState<{ runId: string; size: string } | undefined>(undefined);
  const { onResize: sendResize } = term;
  const onTermResize = useCallback(
    (next: TerminalSize) => {
      setFitted({ runId: dto.id, size: `${next.cols}×${next.rows}` });
      sendResize(next);
    },
    [dto.id, sendResize],
  );
  // The saved Transcript: asked for only once there is no pod to ask (not live, starting or resuming), and reloaded
  // when the pod goes away.
  const wantsTranscript = area !== 'live' && area !== 'starting' && area !== 'resuming';
  const transcriptQuery = useInfiniteQuery({
    ...runsQueries.transcript(org, projectId, number),
    enabled: wantsTranscript,
  });
  useTranscriptReload(org, projectId, number, area);
  const [confirmingCancel, setConfirmingCancel] = useState(false);
  const [confirmingStop, setConfirmingStop] = useState(false);
  // The Stop confirm belongs to the live run: once the run leaves the live terminal (pausing, paused, ended) it closes,
  // so it does not reopen unprompted when the run is live again.
  if (confirmingStop && !live) setConfirmingStop(false);
  // The fitted size belongs to one live terminal: once the run is not live it is dropped, so the run going live again
  // shows no size until its new terminal reports one.
  if (fitted !== undefined && !live) setFitted(undefined);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const onError = (e: unknown) => toast.show(toastFromError(e));
  const cancel = useCancelRun(org, projectId, { onError });
  const finish = useFinishRun(org, projectId, { onError });
  // A 409 (not resumable, already being resumed, no credential) toasts the server's message.
  const resume = useResumeRun(org, projectId, { onError });
  // A 409 (not started, already ending, not live, started before Stop session existed) toasts the server's message.
  const stop = useStopRun(org, projectId, { onError });
  // A 409 (not reopened any more, no longer active) toasts the server's message.
  const closeSession = useCloseSession(org, projectId, { onError });
  // A 409 (no longer waiting, ending, used up) or 403 toasts the server's message and the run is read again.
  const extend = useExtendSession(org, projectId, { onError });

  const { paths } = page;
  // A run from before the upgrade has no runner: its Setup links open the Runners page on the default runner's script.
  const scriptTab = paths.runner(undefined, 'script');
  const target = { id: dto.id, number };
  // The action buttons show only where the viewer holds the permission on this run: a member on their own runs, an
  // admin or owner on any, a viewer on none. The API decides; this only keeps buttons that would answer 403 away.
  const access = useAccess(org);
  const runTarget = { projectId, ownerUserId: dto.ownerUserId };
  const mayUpdate = access !== undefined && can(access, 'run:update', runTarget);
  const mayCancel = access !== undefined && can(access, 'run:cancel', runTarget);
  // The extra keys (phone): only while the socket is open and writable, and only for someone who may attach to this run.
  // Hiding is a convenience; the socket's own 4403 is the authority.
  const mayAttach = access !== undefined && can(access, 'terminal:attach', runTarget);
  const viewportHeight = useVisualViewportHeight(useMediaQuery(BELOW_DESKTOP));
  const onKey = useCallback((key: TerminalKey) => termRef.current?.sendKey(key), []);
  const mapped = {
    ...withDetailPrStates(
      toRunDetail(
        dto,
        events,
        page.dto,
        ticketRunItems,
        now,
        {
          runs: paths.runs,
          ...(page.desk.agent && { limits: paths.limits }),
          ...(page.desk.connections && { connections: paths.connections }),
          ...(page.desk.setup && {
            setup: scriptTab,
            ...(dto.runner?.id && { runner: paths.runner(dto.runner.id, 'script') }),
          }),
        },
        linkedTickets,
      ),
      prStates,
    ),
    activity: activityView,
  };
  // No pod (final, or paused): the terminal bar says so and the saved Transcript, or else the stored scrollback, shows.
  const stored = final || dto.status === 'paused';
  const scrollbackStored = stored ? scrollbackText(events) : undefined;
  const firstPage = transcriptQuery.data?.pages[0];
  // The CLI's look comes from the run agent's manifest (`transcript`), never from its name.
  const look = runAgent?.transcript;
  const view = transcriptView(transcriptQuery, dto.agent.name, look);
  const hasEntries = (firstPage?.items.length ?? 0) > 0;
  // An empty saved Transcript on a paused or ended run falls back to the stored scrollback when there is one (the
  // session ending always shows the Transcript: the end flush lands with the park and the page refetches then).
  const showTranscript =
    wantsTranscript && (pausing || hasEntries || view.state !== 'ready' || scrollbackStored === undefined);
  const transcript: TranscriptProps | undefined = showTranscript
    ? {
        ...view,
        ...(look && { look }),
        renderSubagent: (call) => (
          <SubagentTranscript
            org={org}
            projectId={projectId}
            number={number}
            call={call}
            agentName={dto.agent.name}
            look={look}
          />
        ),
      }
    : undefined;
  const data = transcript
    ? { ...mapped, connection: transcriptConnection(area, view.state === 'ready' && !hasEntries) }
    : stored
      ? mapped
      : {
          ...mapped,
          connection: live ? terminalConnection(term.state, stream) : streamConnection(stream),
          ...(live && fitted?.runId === dto.id && { termSize: fitted.size }),
        };
  const scrollback = transcript ? undefined : scrollbackStored;
  // Keyed by the scrollback event too, so a later (re-stored) scrollback opens a new terminal with it. Both keys carry
  // the colour hint: it is fixed for a terminal's lifetime, and the manifest can arrive after the terminal opened.
  const scrollbackSeq = events.filter((e) => e.type === 'scrollback').at(-1)?.seq;
  let terminal: ReactNode;
  if (live && term.state === 'forbidden') {
    terminal = <Banner tone="err" flush live="polite" title="You can't open this terminal" />;
  } else if ((live || scrollback !== undefined) && manifestPending) {
    terminal = <TerminalLoading />;
  } else if (live) {
    terminal = (
      <Suspense fallback={<TerminalLoading />}>
        <LiveTerminal
          key={`live:${dto.id}:${themeRemap ?? ''}`}
          ref={attachTerm}
          themeRemap={themeRemap}
          {...(terminalLabel !== undefined && { 'aria-label': terminalLabel })}
          onData={term.onData}
          onResize={onTermResize}
        />
      </Suspense>
    );
  } else if (scrollback !== undefined) {
    terminal = (
      <Suspense fallback={<TerminalLoading />}>
        <LiveTerminal
          key={`final:${dto.id}:${scrollbackSeq}:${themeRemap ?? ''}`}
          ref={attachTerm}
          readOnly
          initial={scrollback}
          themeRemap={themeRemap}
          {...(terminalLabel !== undefined && { 'aria-label': terminalLabel })}
        />
      </Suspense>
    );
  }
  const waiting = waitingOf(dto);
  const ticket = dto.ticket && `${dto.ticket.kind === 'pr' ? 'PR' : 'issue'} #${numberOfRef(dto.ticket.ref)}`;
  // A run that is still going cannot report back through a connection that needs a person or lost its plugin: the
  // page says so. A finished run has nothing left to report, so it shows none.
  const providers = useQuery(providersQuery(org));
  // The ticket and the change request, each with its own provider's name (they differ in a mixed project).
  const refs = runRefsOf(dto, providers.data ?? []);
  // A repository connection that needs reconnecting says so as "Git access needs reconnecting" (BR-27), in place of the
  // generic reconnect banner for the same provider. "Open Connections" (the project's Connections page) only for who
  // may connect on this project.
  const sideNotices = sideNoticesOf(page.dto, { runInProgress: !final }).filter((k) => k === 'git_access');
  const sides = projectNoticesOf(page.dto, providers.data ?? []);
  // The git_access notice stands in for the repository's reconnect banner only; a board on the same provider that
  // also needs reconnecting keeps its own.
  const boardNeedsReconnect =
    page.dto.boardProvider === page.dto.codeProvider &&
    page.dto.boardHealth === 'needs_reconnect' &&
    page.dto.boardConnectionMissing !== true;
  const notices =
    final || providers.isPending ? undefined : (
      <ProjectNotices
        {...sides}
        needsReconnect={
          sideNotices.length > 0 && !boardNeedsReconnect
            ? sides.needsReconnect.filter((p) => p.id !== page.dto.codeProvider)
            : sides.needsReconnect
        }
        notices={sideNotices}
        {...(access !== undefined &&
          can(access, 'connection:create', { projectId }) && {
            connectionsHref: `/o/${encodeURIComponent(org)}/p/${encodeURIComponent(projectId)}/desk/connections`,
          })}
      />
    );

  return (
    <RunDetail
      data={data}
      blockedSites={blockedSites}
      agentLabel={agentLabel}
      chip={chip}
      onRetryActivity={() => void activityQuery.refetch()}
      {...(refs && { refs })}
      notices={notices}
      {...(waiting && { waiting })}
      lines={stored && !transcript ? scrollbackLines(events) : undefined}
      transcript={transcript}
      terminal={terminal}
      // The "terminal lost" overlay belongs to a live terminal that gave up; never to queued, starting or final runs.
      onReconnect={live ? term.reconnect : undefined}
      reconnectOverlay={live && term.state === 'gave_up'}
      reconnectBody={live ? GAVE_UP_BODY : undefined}
      keepPending={extend.isPending}
      maxRunsPerTicket={page.dto.maxRunsPerTicket}
      links={{
        ...(page.desk.skills && { skills: paths.skills }),
        ...(page.desk.rules && { rules: paths.rules }),
        ...(page.desk.setup && {
          setup: scriptTab,
          ...(dto.runner?.id && { runner: paths.runner(dto.runner.id, 'script') }),
        }),
      }}
      pendingNote={dto.statusNote}
      panelCollapsed={panelCollapsed}
      onTogglePanel={() => setPanelCollapsed((c) => !c)}
      cancelConfirmOpen={confirmingCancel && !final}
      cancelBody={
        <>
          The pod is stopped now. Work the agent has not pushed is lost.
          {/* A ticketless run has no ticket to comment on. */}
          {ticket !== null && <> A &quot;cancelled&quot; comment is posted on {ticket}.</>}
        </>
      }
      {...(mayCancel && { onCancel: () => setConfirmingCancel(true) })}
      onCancelClose={() => setConfirmingCancel(false)}
      onCancelConfirm={() => {
        setConfirmingCancel(false);
        cancel(target);
      }}
      {...(mayUpdate && {
        onFinish: () => finish(target),
        onResume: () => resume.mutate(target),
        onStopOpen: () => setConfirmingStop(true),
        onStop: () => {
          setConfirmingStop(false);
          stop.mutate(target);
        },
        onCloseSession: () => closeSession.mutate(target),
        onKeepSession: () => extend.mutate(target),
      })}
      onKey={live && term.state === 'open' && mayAttach ? onKey : undefined}
      viewportHeight={viewportHeight}
      resuming={resume.isPending}
      stopConfirmOpen={confirmingStop && live}
      onStopClose={() => setConfirmingStop(false)}
      stopping={stop.isPending}
      closing={closeSession.isPending}
    />
  );
}

function TerminalLoading() {
  return (
    <div aria-busy="true" aria-label="Loading the terminal" role="status">
      <Skeleton variant="text" lines={6} width="100%" />
    </div>
  );
}
