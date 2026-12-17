import { describe, expect, it } from 'vitest';
import {
  ACTIVITY_CAPS,
  ACTIVITY_ID_RE,
  ActivityKind,
  ActivityWireLine,
  AgentActivity,
  ProjectRunEvent,
  RunActivityEvent,
  RunDto,
} from '../index';

const op = (i: number) => ({ kind: 'task', id: `t${i}`, status: 'running', seq: i });
const activity = {
  currentTask: null,
  tasks: [],
  subagents: [],
  background: [],
  capabilities: { tasks: 'reported', subagents: 'unknown', background: 'unsupported' },
  capReached: false,
  rev: 0,
};

describe('activity contracts', () => {
  it.each([
    ['itemsPerKind', 100],
    ['textChars', 200],
    ['opsPerLine', 20],
    ['wireChars', 8000],
  ] as const)('pins cap %s to %d', (key, value) => {
    expect(ACTIVITY_CAPS[key]).toBe(value);
  });

  it.each([
    ['a', true],
    ['task-1.2:x_y', true],
    ['a'.repeat(128), true],
    ['a'.repeat(129), false],
    ['', false],
    ['has space', false],
    ['bad/slash', false],
  ])('id regex on %j is %s', (id, ok) => {
    expect(ACTIVITY_ID_RE.test(id)).toBe(ok);
  });

  it('ActivityKind accepts focus and action', () => {
    expect(ActivityKind.safeParse('focus').success).toBe(true);
    expect(ActivityKind.safeParse('action').success).toBe(true);
    expect(ActivityKind.safeParse('other').success).toBe(false);
  });

  it('AgentActivity capabilities accept unknown', () => {
    expect(AgentActivity.safeParse(activity).success).toBe(true);
  });

  it('wire line caps reject unknown', () => {
    const caps = { tasks: 'reported', subagents: 'unsupported', background: 'reported' };
    expect(ActivityWireLine.safeParse({ v: 1, caps, ops: [] }).success).toBe(true);
    expect(ActivityWireLine.safeParse({ v: 1, caps: { ...caps, tasks: 'unknown' }, ops: [] }).success).toBe(false);
  });

  it('AgentActivity rejects a focus key', () => {
    expect(AgentActivity.safeParse({ ...activity, focus: null }).success).toBe(false);
  });

  it('a wire line with 21 ops fails and 20 passes', () => {
    const ops = (n: number) => Array.from({ length: n }, (_, i) => op(i));
    expect(ActivityWireLine.safeParse({ v: 1, ops: ops(20) }).success).toBe(true);
    expect(ActivityWireLine.safeParse({ v: 1, ops: ops(21) }).success).toBe(false);
  });

  it('RunDto.activity accepts null and a summary', () => {
    expect(RunDto.shape.activity.safeParse(null).success).toBe(true);
    expect(
      RunDto.shape.activity.safeParse({ currentTask: { text: 'x', source: 'declared' }, activeHelpers: 2 }).success,
    ).toBe(true);
  });

  it('ProjectRunEvent carries agentNote, activity and activityRev', () => {
    const shape = ProjectRunEvent.shape;
    expect(shape.agentNote.safeParse(null).success).toBe(true);
    expect(shape.activity.safeParse(null).success).toBe(true);
    expect(shape.activityRev.safeParse(3).success).toBe(true);
  });

  it('RunActivityEvent is a snapshot or a patch', () => {
    expect(RunActivityEvent.safeParse({ mode: 'snapshot', activity }).success).toBe(true);
    expect(
      RunActivityEvent.safeParse({ mode: 'patch', rev: 2, items: [], currentTask: null, capReached: false }).success,
    ).toBe(true);
    expect(RunActivityEvent.safeParse({ mode: 'other' }).success).toBe(false);
  });

  it('a patch carries the capabilities, so a stream that opened before the first report learns them', () => {
    const patch = { mode: 'patch', rev: 2, items: [], currentTask: null, capReached: false };
    const parsed = RunActivityEvent.safeParse({ ...patch, capabilities: activity.capabilities });
    expect(parsed.success && parsed.data.mode === 'patch' ? parsed.data.capabilities : null).toEqual(
      activity.capabilities,
    );
    expect(
      RunActivityEvent.safeParse({ ...patch, capabilities: { ...activity.capabilities, tasks: 'bogus' } }).success,
    ).toBe(false);
  });
});
