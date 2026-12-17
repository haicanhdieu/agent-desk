import type { ActivityItem } from '@agentdesk/contracts';
import { describe, expect, it } from 'vitest';
import { deriveCurrentTask } from './derive-current-task';

const item = (id: string, text: string, status: ActivityItem['status'] = 'running'): ActivityItem => ({
  id,
  text,
  status,
  source: 'declared',
  startedAt: null,
  endedAt: null,
});
const base = { tasks: [], subagents: [], focus: null, action: null, runStatus: 'running' };

describe('deriveCurrentTask', () => {
  it('returns null when nothing is reported', () => {
    expect(deriveCurrentTask(base)).toBeNull();
  });

  it('uses the running task as declared', () => {
    expect(deriveCurrentTask({ ...base, tasks: [item('a', 'done', 'completed'), item('b', 'Write tests')] })).toEqual({
      text: 'Write tests',
      source: 'declared',
    });
  });

  it('uses the focus item as declared', () => {
    expect(deriveCurrentTask({ ...base, focus: item('f', 'Fix bug') })).toEqual({
      text: 'Fix bug',
      source: 'declared',
    });
  });

  it('prefers a task over subagents and the action', () => {
    expect(
      deriveCurrentTask({
        ...base,
        tasks: [item('b', 'Task')],
        subagents: [item('s', 'Sub')],
        action: item('x', 'Edit file'),
      }),
    ).toEqual({ text: 'Task', source: 'declared' });
  });

  it('joins running subagents as delegated', () => {
    expect(
      deriveCurrentTask({
        ...base,
        subagents: [item('s1', 'Explore'), item('s2', 'Old', 'completed'), item('s3', 'Review')],
        action: item('x', 'Edit file'),
      }),
    ).toEqual({ text: 'Explore, Review', source: 'delegated' });
  });

  it('uses the action as observed only while running', () => {
    const action = item('x', 'Edit file');
    expect(deriveCurrentTask({ ...base, action })).toEqual({ text: 'Edit file', source: 'observed' });
    expect(deriveCurrentTask({ ...base, action, runStatus: 'paused' })).toBeNull();
  });

  it('skips a focus or action that a pause cancelled, so a resumed run shows no stale line', () => {
    expect(deriveCurrentTask({ ...base, focus: item('f', 'Old goal', 'cancelled') })).toBeNull();
    expect(deriveCurrentTask({ ...base, action: item('x', 'Old action', 'cancelled') })).toBeNull();
  });

  it('caps the delegated text of many long helpers at the text limit with an ellipsis', () => {
    const subagents = Array.from({ length: 30 }, (_, n) => item(`s${n}`, `${'d'.repeat(150)}${n}`));
    const out = deriveCurrentTask({ ...base, subagents });
    expect(out?.source).toBe('delegated');
    expect([...(out?.text ?? '')].length).toBeLessThanOrEqual(200);
    expect(out?.text.endsWith('…')).toBe(true);
  });
});
