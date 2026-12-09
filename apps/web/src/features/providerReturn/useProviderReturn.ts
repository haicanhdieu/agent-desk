import { useState } from 'react';
import { forgetReturn, takeReturn } from './landing';

export type ProviderReturnState =
  | { kind: 'working' }
  /** Nothing to finish: the address holds no state or no token (opened by hand, reloaded, or the provider refused). */
  | { kind: 'missing' }
  | { kind: 'failed'; requestId?: string };

/** Where the person goes next; a seam so tests can watch the address without leaving the page. */
export const landing = {
  go: (path: string): void => window.location.replace(path),
};

/**
 * The API no longer finishes a connect from the address fragment (the route is gone: connections are made with a form or
 * an installation), so nothing is sent. The signed state and any token are still taken out of the address bar and
 * dropped, so they do not stay in the address, history or a reload, and the page says there is nothing to finish.
 */
export function useProviderReturn(): ProviderReturnState {
  useState(() => {
    takeReturn();
    forgetReturn();
  });
  return { kind: 'missing' };
}
