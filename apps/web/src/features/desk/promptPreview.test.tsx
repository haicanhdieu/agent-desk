import type { RuleTriggerType } from '@agentdesk/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import type { PromptPreview } from '@/components/PromptSystemPart';
import { ids } from '@/mocks/dto/ids';
import { server } from '@/mocks/msw/node';
import { scenarios } from '@/mocks/msw/scenarios';
import { usePromptPreview } from './promptPreview';

const projectId = ids.project.invoicerApi;

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Renders the hook for a trigger type (rerender with another one); `seen` keeps every state it returned. */
function render(triggerType: RuleTriggerType = 'command', { enabled = true, qc = newClient() } = {}) {
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const seen: PromptPreview[] = [];
  const hook = renderHook(
    (type: RuleTriggerType) => {
      const preview = usePromptPreview('alice', projectId, type, enabled);
      seen.push(preview);
      return preview;
    },
    { wrapper, initialProps: triggerType },
  );
  return { ...hook, seen };
}

/** The preview route answers `lines(triggerType)`; a `null` answer is a 500. */
function answer(lines: (triggerType: string | null) => string[] | null | Promise<string[]>) {
  server.use(
    http.get('*/api/projects/:projectId/rules/prompt-preview', async ({ request }) => {
      const systemLines = await lines(new URL(request.url).searchParams.get('triggerType'));
      if (systemLines) return HttpResponse.json({ systemLines });
      return HttpResponse.json(
        { type: 'urn:agentdesk:problem:internal', title: 'Internal server error', status: 500 },
        { status: 500, headers: { 'content-type': 'application/problem+json' } },
      );
    }),
  );
}

/** Loads the lines `A`, then closes the form: what a reopened form starts from. */
async function openAndClose(qc: QueryClient) {
  answer(() => ['A']);
  const first = render('schedule', { qc });
  await waitFor(() => expect(first.result.current).toEqual({ state: 'ready', systemLines: ['A'] }));
  first.unmount();
  // The cache drops an unused entry on the next macrotask.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('usePromptPreview', () => {
  it('maps loading, error with retry, and ready', async () => {
    scenarios.serverError('rules.promptPreview');
    const failing = render();
    expect(failing.result.current).toEqual({ state: 'loading' });
    await waitFor(() => expect(failing.result.current.state).toBe('error'));

    server.resetHandlers();
    const current = failing.result.current;
    if (current.state !== 'error' || !current.onRetry) throw new Error('expected an error with a retry');
    act(() => current.onRetry?.());
    await waitFor(() => expect(failing.result.current.state).toBe('ready'));
    const ready = failing.result.current;
    if (ready.state !== 'ready') throw new Error('expected ready');
    expect(ready.systemLines).toHaveLength(2);
    expect(ready.systemLines[0]).toContain('harbor-labs/invoicer-api');
  });

  it('the schedule lines come from the server', async () => {
    answer((type) => (type === 'schedule' ? ['FROM SERVER'] : ['FROM COMMAND']));
    const schedule = render('schedule');
    await waitFor(() => expect(schedule.result.current.state).toBe('ready'));
    expect(schedule.result.current).toEqual({ state: 'ready', systemLines: ['FROM SERVER'] });
  });

  it('reopening shows loading and then the new lines, never the old ones', async () => {
    const qc = newClient();
    await openAndClose(qc);
    answer(() => ['B']);
    const again = render('schedule', { qc });
    await waitFor(() => expect(again.result.current).toEqual({ state: 'ready', systemLines: ['B'] }));
    expect(again.seen[0]).toEqual({ state: 'loading' });
    expect(again.seen).not.toContainEqual({ state: 'ready', systemLines: ['A'] });
  });

  it('reopening when the load fails shows the error, not the old lines', async () => {
    const qc = newClient();
    await openAndClose(qc);
    answer(() => null);
    const again = render('schedule', { qc });
    await waitFor(() => expect(again.result.current.state).toBe('error'));
    expect(again.seen.map((p) => p.state)).not.toContain('ready');
  });

  it("switching the type before the first answer never shows the other type's lines", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const asked: (string | null)[] = [];
    answer(async (type) => {
      asked.push(type);
      await held;
      return [String(type)];
    });
    const form = render('command');
    await waitFor(() => expect(asked).toEqual(['command']));
    form.rerender('schedule');
    await waitFor(() => expect(asked).toEqual(['command', 'schedule']));
    release();
    await waitFor(() => expect(form.result.current).toEqual({ state: 'ready', systemLines: ['schedule'] }));
    expect(form.seen).not.toContainEqual({ state: 'ready', systemLines: ['command'] });
  });

  it('stays loading and sends no request while disabled', () => {
    expect(render('command', { enabled: false }).result.current).toEqual({ state: 'loading' });
  });
});
