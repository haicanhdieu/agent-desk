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

interface Started {
  requestId: string;
  /** The provider's page for the first step (install). */
  url: string;
}

/** The provider or the network did not answer: the start still stands, so the page keeps reading. */
const isTransient = (e: unknown) => !(e instanceof ApiError) || e.status >= 500 || e.status === 429;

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
    refetchInterval: (query) => {
      if (query.state.error !== null && !isTransient(query.state.error)) return false;
      const status = query.state.data?.status;
      if (status === 'found' || status === 'connected') return false;
      return query.state.dataUpdateCount > FAST_READS ? SLOW_POLL_MS : POLL_MS;
    },
  });
  const completion = useMutation<ConnectionRequestDto, unknown, { requestId: string; accountId: string }>({
    mutationFn: ({ requestId: id, accountId }) =>
      api.projectConnections.requestCompletionsCreate({ params: { projectId, requestId: id }, body: { accountId } }),
    onSuccess: (data, { requestId: id }) => {
      queryClient.setQueryData([...projectConnectionsKey(org, projectId), 'requests', id], data);
    },
  });

  const stop = () => {
    setStarted(null);
    setTabs({});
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
  const failure = request.error ?? completion.error;
  useEffect(() => {
    if (started === null) return;
    const readFailed = request.error !== null && (data === undefined || !isTransient(request.error));
    if (completion.error !== null || readFailed) {
      once('failed', () => {
        stop();
        callbacks.current.onFailed(failure);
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
  if (started !== null && data !== undefined && !completion.isPending) {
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
