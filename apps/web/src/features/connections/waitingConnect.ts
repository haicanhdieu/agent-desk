import { useEffect, useRef, useState } from 'react';
import type { ConnectionRequestDto } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ConnectWaiting } from '@/components/ConnectPane';
import { api } from '../api';
import { redirects, settled } from './mutations';
import { projectConnectionsKey } from './queries';

const POLL_MS = 3000;
/** After this many reads (some ten minutes) the person is waiting for somebody else: read less often. */
const FAST_READS = 200;
const SLOW_POLL_MS = 15_000;
/** The last read got no answer: give the provider or the network a moment. */
const UNANSWERED_POLL_MS = 10_000;
/** Told to slow down (429). */
const RATE_LIMITED_MS = 60_000;

interface Started {
  requestId: string;
  /** The provider's page for the first step (install). */
  url: string;
}

/** The provider or the network did not answer: the start still stands, so the page keeps reading. */
/** Status 0: the request never reached the API (the laptop woke, or the Wi-Fi or VPN switched). */
const isUnsent = (e: unknown) => e instanceof ApiError && e.status === 0;
const isTransient = (e: unknown) => !(e instanceof ApiError) || isUnsent(e) || e.status >= 500 || e.status === 429;
const isRateLimited = (e: unknown) => e instanceof ApiError && e.status === 429;

/** How long until the request is read again; false ends the reading. */
export function nextReadIn(state: {
  error: unknown;
  data: ConnectionRequestDto | undefined;
  dataUpdateCount: number;
}): number | false {
  if (state.error !== null && !isTransient(state.error)) return false;
  const status = state.data?.status;
  if (status === 'found' || status === 'connected') return false;
  if (state.error !== null) return isRateLimited(state.error) ? RATE_LIMITED_MS : UNANSWERED_POLL_MS;
  return state.dataUpdateCount > FAST_READS ? SLOW_POLL_MS : POLL_MS;
}

/**
 * A started connect that the provider may never send the person back from. It opens the provider in a new tab, reads the
 * request while the person is there and completes it once it is found, so the page that asked is the one that says so.
 * `onFailed` ends it: the form is shown again with what went wrong.
 */
export function useWaitingConnect(i: {
  org: string;
  projectId: string;
  onConnected: () => void;
  onFailed: (e: unknown) => void;
}) {
  const { org, projectId } = i;
  const queryClient = useQueryClient();
  const [started, setStarted] = useState<Started | null>(null);
  /** The pages opened in a new tab for this start, and whether the browser let each one open. */
  const [tabs, setTabs] = useState<Record<string, boolean>>({});
  const handled = useRef(new Set<string>());
  /** The completion got no answer and is sent again. */
  const [retrying, setRetrying] = useState(false);
  const callbacks = useRef(i);
  useEffect(() => {
    callbacks.current = i;
  });

  const requestId = started?.requestId ?? '';
  const queryKey = [...projectConnectionsKey(org, projectId), 'requests', requestId] as const;
  const request = useQuery({
    queryKey,
    queryFn: () => api.projectConnections.requestsGet({ params: { projectId, requestId } }),
    enabled: started !== null,
    retry: false,
    staleTime: 0,
    gcTime: 0,
    // The person is in the other tab while this waits, so it reads in the background too.
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: 'always',
    refetchInterval: (query) => nextReadIn(query.state),
  });
  const completion = useMutation<ConnectionRequestDto, unknown, { requestId: string; accountId: string }>({
    // Offline, a send fails instead of being paused: a paused one outlives Back and is sent when the network returns.
    networkMode: 'always',
    mutationFn: ({ requestId: id, accountId }) =>
      api.projectConnections.requestCompletionsCreate({ params: { projectId, requestId: id }, body: { accountId } }),
    onSuccess: (data, { requestId: id }) => {
      setRetrying(false);
      queryClient.setQueryData([...projectConnectionsKey(org, projectId), 'requests', id], data);
    },
    onError: (e) => {
      setRetrying(isTransient(e));
      // The API may have saved something before it failed: the list is read again. Not while the completion is sent
      // again, because that would also read this request, and so call the provider, on every retry.
      if (!isTransient(e)) void settled(queryClient, org, projectId);
    },
  });

  // As a read that gets no answer: the start still stands, so the same completion is sent again until it is answered.
  const { mutate, error: completionError, variables } = completion;
  const unanswered = completionError !== null && isTransient(completionError);
  useEffect(() => {
    if (!unanswered || variables === undefined) return;
    const timer = setTimeout(() => mutate(variables), isRateLimited(completionError) ? RATE_LIMITED_MS : POLL_MS);
    return () => clearTimeout(timer);
  }, [unanswered, completionError, variables, mutate]);

  const stop = () => {
    // Left during the retries: what an unanswered completion saved is read now.
    if (retrying) void settled(queryClient, org, projectId);
    setStarted(null);
    setTabs({});
    setRetrying(false);
    completion.reset();
  };

  /** Runs `act` once for each `key` of this start, however often the effect below runs. */
  const once = (key: string, act: () => void) => {
    const full = `${requestId} ${key}`;
    if (handled.current.has(full)) return;
    handled.current.add(full);
    act();
  };
  const open = (page: 'install' | 'confirm', url: string) => {
    // Opened here, not in the state updater: React may run an updater twice.
    const opened = redirects.open(url);
    setTabs((cur) => ({ ...cur, [page]: opened }));
  };
  const data = request.data;
  useEffect(() => {
    if (started === null) return;
    // A first read the API answered with a failure ends the start: the details have not been tried at all.
    const readFailed =
      request.error !== null && (!isTransient(request.error) || (data === undefined && !isUnsent(request.error)));
    const refused = completion.error !== null && !unanswered;
    if (refused || readFailed) {
      once('failed', () => {
        stop();
        callbacks.current.onFailed(refused ? completion.error : request.error);
      });
      return;
    }
    if (data === undefined) return;
    if (data.status === 'waiting') {
      once('install', () => open('install', started.url));
    } else if (data.status === 'found' && data.accountId !== null) {
      const { accountId } = data;
      once('complete', () => completion.mutate({ requestId, accountId }));
    } else if (data.status === 'confirm') {
      once('confirm', () => open('confirm', data.url));
    } else if (data.status === 'connected') {
      once('connected', () => {
        stop();
        void settled(queryClient, org, projectId);
        callbacks.current.onConnected();
      });
    }
  });

  let waiting: ConnectWaiting | undefined;
  // The first read got no answer, or the completion is sent again: Back stays usable, and there is nothing to open. The
  // count, not the error: a read without data has no error while it is read again.
  if (started !== null && (retrying || (data === undefined && request.errorUpdateCount > 0))) {
    waiting = { step: 'retrying' };
  } else if (started !== null && data !== undefined && !completion.isPending) {
    const silent = request.error !== null;
    if (data.status === 'waiting') {
      waiting = {
        step: data.approval ? 'approval' : 'waiting',
        url: started.url,
        opened: tabs.install === true,
        silent,
      };
    } else if (data.status === 'confirm') {
      waiting = { step: 'confirm', url: data.url, opened: tabs.confirm === true, silent };
    } else if (data.status === 'found' && data.accountId === null) {
      waiting = { step: 'choose', url: started.url, accounts: data.accounts };
    }
  }

  return {
    start: (next: Started) => {
      setTabs({});
      setRetrying(false);
      completion.reset();
      setStarted(next);
    },
    stop,
    choose: (accountId: string) => completion.mutate({ requestId, accountId }),
    waiting,
    /** Something runs that the person only waits for: the first read, or the completion. */
    busy: started !== null && waiting === undefined,
  };
}
