import type { ReturnRequest, ReturnResponse } from '@agentdesk/contracts';
import { ApiError } from '@agentdesk/contracts/client';
import { useEffect, useState } from 'react';
import { api } from '../api';
import { forgetReturn, nextPath, takeReturn, type ProviderReturnKind } from './landing';

export type ProviderReturnState =
  | { kind: 'working' }
  /** Nothing to finish: the address holds no state or no token (opened by hand, reloaded, or the provider refused). */
  | { kind: 'missing' }
  | { kind: 'failed'; requestId?: string };

/** Where the person goes next; a seam so tests can watch the address without leaving the page. */
export const landing = {
  go: (path: string): void => window.location.replace(path),
};

// One call per state, however many times the page mounts: a link state works once, so a second call would be refused.
const calls = new Map<string, Promise<ReturnResponse>>();

function completeOnce(kind: ProviderReturnKind, provider: string, body: ReturnRequest): Promise<ReturnResponse> {
  const key = `${kind}:${provider}:${body.state}`;
  const found = calls.get(key);
  if (found) return found;
  const started =
    kind === 'connect'
      ? api.connections.complete({ params: { provider }, body })
      : api.me.completeLink({ params: { provider }, body });
  calls.set(key, started);
  return started;
}

/** Passes the provider's return to the API and then moves on to the page the API names. The token is only ever in the body. */
export function useProviderReturn(kind: ProviderReturnKind, provider: string): ProviderReturnState {
  // Read once, on the first render: the address is scrubbed by the read, and `takeReturn` keeps the values for a repeat.
  const [values] = useState(takeReturn);
  const [failed, setFailed] = useState<{ requestId?: string } | null>(null);
  useEffect(() => {
    if (!values) return;
    let live = true;
    completeOnce(kind, provider, values).then(
      ({ location }) => {
        forgetReturn();
        if (live) landing.go(nextPath(location));
      },
      (e: unknown) => {
        forgetReturn();
        if (live) setFailed(e instanceof ApiError && e.requestId !== undefined ? { requestId: e.requestId } : {});
      },
    );
    return () => {
      live = false;
    };
  }, [kind, provider, values]);
  if (!values) return { kind: 'missing' };
  return failed ? { kind: 'failed', ...failed } : { kind: 'working' };
}
