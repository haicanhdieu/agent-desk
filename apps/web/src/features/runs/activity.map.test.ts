import type { ActivityCapability, ActivityItem, AgentActivity, CurrentTask } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import type { RunActivityView } from '@/mocks/types';
import { mapActivity, mapRunChip } from './activity.map';

/** A local-time ISO string, so HH:mm assertions hold in any time zone. */
const local = (h: number, m: number) => new Date(2026, 10, 12, h, m).toISOString();
const now = new Date(2026, 10, 12, 14, 20);

const item = (over: Partial<ActivityItem> & Pick<ActivityItem, 'id'>): ActivityItem => ({
  text: `Item ${over.id}`,
  status: 'running',
  source: 'declared',
  startedAt: local(14, 6),
  endedAt: null,
  ...over,
});

const dto = (over: Partial<AgentActivity> = {}): AgentActivity => ({
  currentTask: null,
  tasks: [],
  subagents: [],
  background: [],
  capabilities: { tasks: 'reported', subagents: 'reported', background: 'reported' },
  capReached: false,
  rev: 1,
  ...over,
});

const ready = (view: RunActivityView) => {
  if (view.state !== 'ready') throw new Error(`expected ready, got ${view.state}`);
  return view;
};

describe('mapActivity, active helpers', () => {
  it('counts a running background job as a helper, as the API summary does', () => {
    const view = ready(mapActivity(dto({ background: [item({ id: 'b1', status: 'running' })] }), now));
    expect(view.activeHelpers).toBe(1);
  });

  it('counts running subagents and running background jobs together, not finished ones', () => {
    const view = ready(
      mapActivity(
        dto({
          subagents: [item({ id: 's1' }), item({ id: 's2', status: 'completed', endedAt: local(14, 10) })],
          background: [item({ id: 'b1' })],
        }),
        now,
      ),
    );
    expect(view.activeHelpers).toBe(2);
  });
});

describe('mapActivity, capability per kind (BR-7, BR-21, BR-22)', () => {
  const cases: [ActivityCapability, unknown][] = [
    ['unsupported', { supported: false }],
    ['unknown', { supported: false, legacy: true }],
    ['reported', { supported: true, items: [] }],
  ];

  it.each(cases)('a %s kind with no items maps to %j, for every kind', (capability, expected) => {
    const view = ready(
      mapActivity(dto({ capabilities: { tasks: capability, subagents: capability, background: capability } }), now),
    );
    expect(view.tasks).toEqual(expected);
    expect(view.subagents).toEqual(expected);
    expect(view.background).toEqual(expected);
  });

  it('keeps the capabilities apart: a mixed run renders each group by its own capability', () => {
    const view = ready(
      mapActivity(dto({ capabilities: { tasks: 'unsupported', subagents: 'reported', background: 'unknown' } }), now),
    );
    expect(view.tasks).toEqual({ supported: false });
    expect(view.subagents).toEqual({ supported: true, items: [] });
    expect(view.background).toEqual({ supported: false, legacy: true });
  });
});

describe('mapActivity, items', () => {
  it('maps text, status and times, with the clock for today and the date for another day', () => {
    const old = new Date(2026, 10, 10, 9, 5).toISOString();
    const view = ready(
      mapActivity(
        dto({
          tasks: [
            item({
              id: 't1',
              text: 'Read the page',
              status: 'completed',
              startedAt: local(14, 2),
              endedAt: local(14, 3),
            }),
            item({ id: 't2', text: 'Write tests', startedAt: old }),
          ],
        }),
        now,
      ),
    );
    expect(view.tasks).toEqual({
      supported: true,
      items: [
        {
          id: 't1',
          text: 'Read the page',
          status: 'completed',
          startedAt: '14:02',
          endedAt: '14:03',
          startedMs: Date.parse(local(14, 2)),
        },
        { id: 't2', text: 'Write tests', status: 'running', startedAt: '10 Nov, 09:05', startedMs: Date.parse(old) },
      ],
    });
  });

  it('gives an unparseable start time no startedMs, so the item sorts last', () => {
    const view = ready(mapActivity(dto({ tasks: [item({ id: 't1', text: 'Odd', startedAt: 'not a date' })] }), now));
    if (!view.tasks.supported) throw new Error('tasks should be supported');
    expect(view.tasks.items[0]).not.toHaveProperty('startedMs');
  });

  it('shows markup as it came, for a text node to render (BR-14)', () => {
    const text = '<img src=x onerror=alert(1)> [link](http://x.test) **bold**';
    const view = ready(mapActivity(dto({ background: [item({ id: 'b1', text })] }), now));
    expect(view.background).toMatchObject({ items: [{ text }] });
  });

  it('names a subagent with no text "Subagent N" by its place in the list (BR-8)', () => {
    const view = ready(
      mapActivity(
        dto({
          subagents: [
            item({ id: 's1', text: '' }),
            item({ id: 's2', text: 'Review the migration' }),
            item({ id: 's3', text: '  ' }),
          ],
        }),
        now,
      ),
    );
    const names = view.subagents.supported ? view.subagents.items.map((i) => i.text) : [];
    expect(names).toEqual(['Subagent 1', 'Review the migration', 'Subagent 3']);
  });

  it('counts the running subagents as the active helpers', () => {
    const view = ready(
      mapActivity(
        dto({
          subagents: [
            item({ id: 's1' }),
            item({ id: 's2', status: 'completed' }),
            item({ id: 's3', status: 'running' }),
          ],
        }),
        now,
      ),
    );
    expect(view.activeHelpers).toBe(2);
  });

  it('has no active helpers for a kind the provider does not report', () => {
    const view = ready(
      mapActivity(
        dto({
          subagents: [item({ id: 's1' })],
          capabilities: { tasks: 'reported', subagents: 'unsupported', background: 'reported' },
        }),
        now,
      ),
    );
    expect(view.activeHelpers).toBe(0);
  });
});

describe('mapActivity, the rest of the DTO', () => {
  it('takes currentTask from the DTO as it is and derives nothing', () => {
    const view = ready(
      mapActivity(
        dto({
          currentTask: { text: 'Declared by the agent', source: 'declared' },
          subagents: [item({ id: 's1', text: 'A helper' })],
        }),
        now,
      ),
    );
    expect(view.currentTask).toEqual({ text: 'Declared by the agent', source: 'declared' });
  });

  it('passes capReached on and is not stale', () => {
    const view = ready(mapActivity(dto({ capReached: true }), now));
    expect(view).toMatchObject({ state: 'ready', capReached: true, stale: false });
  });
});

describe('mapRunChip', () => {
  const task: CurrentTask = { text: 'Add the CSV export', source: 'declared' };
  const summary = (currentTask: CurrentTask | null, activeHelpers = 0) => ({
    currentTask,
    activeHelpers,
  });

  it.each([
    ['declared', { text: 'Add the CSV export', source: 'declared' as const }],
    ['delegated', { text: 'Review the migration, Check totals', source: 'delegated' as const }],
    ['observed', { text: 'Edit src/billing.ts', source: 'observed' as const }],
  ])('a running run shows "Working on" with the %s task (BR-1, BR-2, BR-3)', (_, currentTask) => {
    expect(mapRunChip({ status: 'running', activity: summary(currentTask, 1) }, undefined)).toEqual({
      lead: 'Working on',
      ...currentTask,
    });
  });

  it('an idle run with an active helper shows "Still on" (BR-25, BR-30)', () => {
    expect(
      mapRunChip({ status: 'idle', activity: summary({ text: 'Review', source: 'delegated' }, 1) }, undefined),
    ).toEqual({ lead: 'Still on', text: 'Review', source: 'delegated' });
  });

  it('an idle run with a question only has no chip (BR-25)', () => {
    expect(mapRunChip({ status: 'idle', activity: summary(null, 0) }, undefined)).toBeNull();
    expect(mapRunChip({ status: 'idle', activity: summary(task, 0) }, undefined)).toBeNull();
  });

  it('an idle run does not show an observed action', () => {
    expect(
      mapRunChip({ status: 'idle', activity: summary({ text: 'Edit a.ts', source: 'observed' }, 1) }, undefined),
    ).toBeNull();
  });

  it.each(['done', 'paused', 'succeeded', 'failed', 'cancelled', 'queued', 'expired', 'timed_out'] as const)(
    'a %s run has no chip (BR-4)',
    (status) => {
      expect(mapRunChip({ status, activity: summary(task, 1) }, undefined)).toBeNull();
    },
  );

  it('a run with no activity (legacy) has no chip', () => {
    expect(mapRunChip({ status: 'running', activity: null }, undefined)).toBeNull();
  });

  it('prefers the loaded activity over the run summary, so live patches change the chip', () => {
    const live = mapActivity(dto({ currentTask: { text: 'Newer task', source: 'declared' } }), now);
    expect(mapRunChip({ status: 'running', activity: summary(task, 0) }, live)).toEqual({
      lead: 'Working on',
      text: 'Newer task',
      source: 'declared',
    });
  });

  it('falls back to the run summary while the activity loads or failed to load', () => {
    const expected = { lead: 'Working on', ...task };
    expect(mapRunChip({ status: 'running', activity: summary(task, 0) }, { state: 'loading' })).toEqual(expected);
    expect(
      mapRunChip({ status: 'running', activity: summary(task, 0) }, { state: 'error', message: 'x', requestId: 'r' }),
    ).toEqual(expected);
  });
});
