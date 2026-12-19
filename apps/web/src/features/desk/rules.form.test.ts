import type { ScheduleDraft } from '@/components';
import { describe, expect, it } from 'vitest';
import {
  browserTimeZone,
  changedFields,
  nextRunsOf,
  RULE_POINTERS,
  scheduleFromCron,
  scheduleToCron,
  supportedTimeZones,
  toCreateRequest,
  validateRule,
  type RuleValues,
} from './rules.form';

const saigonDaily: ScheduleDraft = {
  repeats: 'daily',
  minute: 0,
  time: '09:00',
  day: 'mon',
  timeZone: 'Asia/Saigon',
  cron: '0 9 * * *',
};

const skillRule: RuleValues = {
  name: '',
  trigger: 'command',
  schedule: saigonDaily,
  kind: 'skill',
  command: 'code-build',
  labelFilter: [],
  target: 'issue',
  skillName: 'code-build',
  prompt: '',
  enabled: true,
  agentId: '00000000-0000-4000-8000-0000000000a1',
  model: null,
  effort: null,
  runnerId: null,
};
const promptRule: RuleValues = { ...skillRule, kind: 'prompt', skillName: '', prompt: 'Triage it' };

describe('changedFields', () => {
  it('sends kind and the prompt when a skill rule switches to a prompt', () => {
    expect(changedFields(skillRule, { ...skillRule, kind: 'prompt', prompt: 'Do it' })).toEqual({
      kind: 'prompt',
      prompt: 'Do it',
    });
  });

  it('sends kind and the skill when a prompt rule switches to a skill', () => {
    expect(changedFields(promptRule, { ...promptRule, kind: 'skill', skillName: 'code-build' })).toEqual({
      kind: 'skill',
      skillName: 'code-build',
    });
  });

  it('sends only the prompt when a prompt rule edits its prompt', () => {
    expect(changedFields(promptRule, { ...promptRule, prompt: 'Triage it twice' })).toEqual({
      prompt: 'Triage it twice',
    });
  });

  it('never sends the other kind field for an edit, even when it differs', () => {
    expect(changedFields(skillRule, { ...skillRule, prompt: 'stale text' })).toEqual({});
  });

  it('sends nothing when nothing changed', () => {
    expect(changedFields(promptRule, { ...promptRule })).toEqual({});
  });
});

describe('rule model and agent', () => {
  it('changedFields sends only model when only the model changed', () => {
    expect(changedFields(skillRule, { ...skillRule, model: 'claude-opus-4-5-20251101' })).toEqual({
      model: 'claude-opus-4-5-20251101',
    });
  });

  it('changedFields sends the trimmed model and nothing when only spaces were added', () => {
    expect(changedFields({ ...skillRule, model: 'sonnet' }, { ...skillRule, model: ' sonnet ' })).toEqual({});
    expect(changedFields(skillRule, { ...skillRule, model: ' haiku ' })).toEqual({ model: 'haiku' });
  });

  it('Default model sends model null', () => {
    expect(changedFields({ ...skillRule, model: 'sonnet' }, { ...skillRule, model: null })).toEqual({ model: null });
  });

  it('changing agentId keeps the model', () => {
    const other = '00000000-0000-4000-8000-0000000000a2';
    expect(changedFields({ ...skillRule, model: 'sonnet' }, { ...skillRule, model: 'sonnet', agentId: other })).toEqual(
      {
        agentId: other,
      },
    );
  });

  it('create sends agentId, and model null for the default and the trimmed string otherwise', () => {
    expect(toCreateRequest(skillRule)).toMatchObject({ agentId: skillRule.agentId, model: null });
    expect(toCreateRequest({ ...skillRule, model: ' sonnet ' })).toMatchObject({ model: 'sonnet' });
  });

  it.each([
    ['', 'Enter a model name.'],
    ['   ', 'Enter a model name.'],
    ['bad model!', 'Use 1 to 200 letters, digits or . _ : / @ [ ] + -, starting with a letter or digit.'],
  ])('an invalid typed model %j is a model field error before any request', (model, message) => {
    expect(validateRule({ ...skillRule, model })?.fields.model).toBe(message);
  });

  it('a 200-character model is valid and a 201-character one is a model field error', () => {
    expect(validateRule({ ...skillRule, model: 'a'.repeat(200) })).toBeUndefined();
    expect(validateRule({ ...skillRule, model: 'a'.repeat(201) })?.fields.model).toMatch(/^Use 1 to 200 letters/);
  });

  it('a null or valid model has no model error', () => {
    expect(validateRule(skillRule)).toBeUndefined();
    expect(validateRule({ ...skillRule, model: 'sonnet' })).toBeUndefined();
  });
});

describe('rule agent: an agent or the project default', () => {
  const other = '00000000-0000-4000-8000-0000000000a2';

  it('create with Project default leaves agentId out, so the API stores null', () => {
    expect(toCreateRequest({ ...skillRule, agentId: null })).not.toHaveProperty('agentId');
    expect(validateRule({ ...skillRule, agentId: null })).toBeUndefined();
  });

  it('edit sends agentId null when the rule moves to Project default', () => {
    expect(changedFields(skillRule, { ...skillRule, agentId: null })).toEqual({ agentId: null });
  });

  it('edit sends the agent id when a default-following rule picks an agent, and nothing when unchanged', () => {
    const following = { ...skillRule, agentId: null };
    expect(changedFields(following, { ...following, agentId: other })).toEqual({ agentId: other });
    expect(changedFields(following, { ...following })).toEqual({});
  });
});

describe('rule effort', () => {
  it('create sends effort null for Default and the level otherwise', () => {
    expect(toCreateRequest(skillRule)).toMatchObject({ effort: null });
    expect(toCreateRequest({ ...skillRule, effort: 'high' })).toMatchObject({ effort: 'high' });
  });

  it('changedFields sends effort only when it changed', () => {
    expect(changedFields(skillRule, { ...skillRule })).toEqual({});
    expect(changedFields(skillRule, { ...skillRule, effort: 'low' })).toEqual({ effort: 'low' });
    expect(changedFields({ ...skillRule, effort: 'low' }, { ...skillRule, effort: null })).toEqual({ effort: null });
  });

  it('maps the /effort problem pointer to the effort field', () => {
    expect(RULE_POINTERS['/effort']).toBe('effort');
  });

  it('an effort name the contract rejects is an effort field error', () => {
    expect(validateRule({ ...skillRule, effort: 'Not Valid!' })?.fields.effort).toBeTruthy();
  });
});

describe('spawner trigger request', () => {
  const scheduled: RuleValues = { ...skillRule, name: 'Nightly docs', trigger: 'schedule' };

  it('a command spawner sends the whole command trigger and none of the schedule fields', () => {
    const body = toCreateRequest({ ...skillRule, labelFilter: ['docs'] });
    expect(body.trigger).toEqual({ type: 'command', command: 'code-build', labelFilter: ['docs'], target: 'issue' });
  });

  it('a schedule spawner sends the whole schedule trigger and none of the command fields', () => {
    expect(toCreateRequest(scheduled)).toMatchObject({
      name: 'Nightly docs',
      trigger: { type: 'schedule', cron: '0 9 * * *', timeZone: 'Asia/Saigon' },
    });
    expect(toCreateRequest(scheduled).trigger).not.toHaveProperty('command');
  });

  it('leaves an empty or spaces-only name out and sends a name trimmed', () => {
    expect(toCreateRequest(skillRule)).not.toHaveProperty('name');
    expect(toCreateRequest({ ...skillRule, name: '   ' })).not.toHaveProperty('name');
    expect(toCreateRequest({ ...skillRule, name: ' Wiki updater ' })).toMatchObject({ name: 'Wiki updater' });
  });

  it('a scheduled spawner with an empty or spaces-only name is a name field error, a command one is not', () => {
    expect(validateRule({ ...scheduled, name: '' })?.fields.name).toBe('Give the spawner a name.');
    expect(validateRule({ ...scheduled, name: '   ' })?.fields.name).toBe('Give the spawner a name.');
    expect(validateRule({ ...scheduled, name: 'a' })).toBeUndefined();
    expect(validateRule({ ...skillRule, name: '   ' })).toBeUndefined();
  });

  it.each([
    ['4 fields', '0 9 * *'],
    ['6 fields', '0 0 9 * * 1'],
    ['letters', '0 9 * * MON'],
    ['shell characters', '0 9 * * 1; ls'],
    ['every 14 minutes', '*/14 * * * *'],
    ['every minute', '* * * * *'],
    ['a 10-minute gap', '0,10 * * * *'],
  ])('a custom cron with %s is a cron field error', (_, cron) => {
    const value = { ...scheduled, schedule: { ...saigonDaily, repeats: 'custom' as const, cron } };
    expect(validateRule(value)?.fields.cron).toBeTruthy();
  });

  it('a custom cron every 15 minutes is valid', () => {
    const value = { ...scheduled, schedule: { ...saigonDaily, repeats: 'custom' as const, cron: '*/15 * * * *' } };
    expect(validateRule(value)).toBeUndefined();
  });

  it('an unknown time zone is a timeZone field error', () => {
    expect(
      validateRule({ ...scheduled, schedule: { ...saigonDaily, timeZone: 'Mars/Base' } })?.fields.timeZone,
    ).toBeTruthy();
  });

  it('maps the name and trigger problem pointers to their fields', () => {
    expect(RULE_POINTERS).toMatchObject({
      '/name': 'name',
      '/trigger/command': 'command',
      '/trigger/target': 'target',
      '/trigger/labelFilter': 'labelFilter',
      '/trigger/cron': 'cron',
      '/trigger/timeZone': 'timeZone',
    });
  });
});

describe('spawner changedFields', () => {
  const scheduled: RuleValues = { ...skillRule, name: 'Nightly docs', trigger: 'schedule' };

  it('sends nothing when a scheduled spawner is unchanged', () => {
    expect(changedFields(scheduled, { ...scheduled })).toEqual({});
  });

  it('sends the schedule trigger whole when only the time changed', () => {
    const next = { ...scheduled, schedule: { ...saigonDaily, time: '10:00' } };
    expect(changedFields(scheduled, next)).toEqual({
      trigger: { type: 'schedule', cron: '0 10 * * *', timeZone: 'Asia/Saigon' },
    });
  });

  it('switching a command spawner to a schedule sends only the schedule trigger', () => {
    expect(changedFields(skillRule, { ...skillRule, trigger: 'schedule', name: 'Wiki' })).toEqual({
      name: 'Wiki',
      trigger: { type: 'schedule', cron: '0 9 * * *', timeZone: 'Asia/Saigon' },
    });
  });

  it('switching a schedule spawner to a command sends only the command trigger', () => {
    expect(changedFields(scheduled, { ...scheduled, trigger: 'command', command: 'nightly-docs' })).toEqual({
      trigger: { type: 'command', command: 'nightly-docs', labelFilter: [], target: 'issue' },
    });
  });

  it('a change to the other type draft sends nothing', () => {
    expect(changedFields(scheduled, { ...scheduled, command: 'edited-while-hidden' })).toEqual({});
    expect(changedFields(skillRule, { ...skillRule, schedule: { ...saigonDaily, time: '10:00' } })).toEqual({});
  });

  it('sends the name trimmed only when it changed', () => {
    expect(changedFields(scheduled, { ...scheduled, name: ' Nightly docs ' })).toEqual({});
    expect(changedFields(scheduled, { ...scheduled, name: 'Weekly docs' })).toEqual({ name: 'Weekly docs' });
  });
});

describe('schedule draft and cron', () => {
  it.each([
    [{ ...saigonDaily, repeats: 'hourly' as const, minute: 15 }, '15 * * * *'],
    [{ ...saigonDaily, repeats: 'daily' as const, time: '09:30' }, '30 9 * * *'],
    [{ ...saigonDaily, repeats: 'weekdays' as const, time: '09:00' }, '0 9 * * 1-5'],
    [{ ...saigonDaily, repeats: 'weekly' as const, day: 'mon' as const, time: '09:00' }, '0 9 * * 1'],
    [{ ...saigonDaily, repeats: 'weekly' as const, day: 'sun' as const, time: '18:05' }, '5 18 * * 0'],
    [{ ...saigonDaily, repeats: 'custom' as const, cron: '0,30 8 * * 1' }, '0,30 8 * * 1'],
  ])('%j becomes the cron %s and reads back as the same preset', (draft, cron) => {
    expect(scheduleToCron(draft)).toBe(cron);
    expect(scheduleFromCron(cron, 'Asia/Saigon')).toMatchObject({
      repeats: draft.repeats,
      timeZone: 'Asia/Saigon',
      cron,
      ...(draft.repeats === 'hourly' && { minute: draft.minute }),
      ...(draft.repeats !== 'hourly' && draft.repeats !== 'custom' && { time: draft.time }),
      ...(draft.repeats === 'weekly' && { day: draft.day }),
    });
  });

  it('reads a cron no preset covers as Custom', () => {
    expect(scheduleFromCron('*/15 * * * *', 'UTC')).toMatchObject({ repeats: 'custom', cron: '*/15 * * * *' });
  });

  it('the time zone default is the browser zone and the list is the supported zones', () => {
    expect(browserTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(supportedTimeZones()).toContain('Europe/Berlin');
  });
});

describe('next runs of a draft', () => {
  // 2026-12-17 08:00 in Asia/Saigon.
  const now = new Date('2026-12-17T01:00:00.000Z');

  it('lists the next three times in the draft zone', () => {
    expect(nextRunsOf(saigonDaily, now)).toEqual({
      kind: 'valid',
      timeZone: 'Asia/Saigon',
      times: ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Sat 19 Dec, 09:00'],
    });
  });

  it('works out the times in another zone', () => {
    expect(nextRunsOf({ ...saigonDaily, timeZone: 'America/New_York' }, now)).toMatchObject({
      times: ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Sat 19 Dec, 09:00'],
    });
  });

  it('skips the weekend for Weekdays and follows a weekly day', () => {
    expect(nextRunsOf({ ...saigonDaily, repeats: 'weekdays' }, now)).toMatchObject({
      times: ['Thu 17 Dec, 09:00', 'Fri 18 Dec, 09:00', 'Mon 21 Dec, 09:00'],
    });
    expect(nextRunsOf({ ...saigonDaily, repeats: 'weekly', day: 'mon' }, now)).toMatchObject({
      times: ['Mon 21 Dec, 09:00', 'Mon 28 Dec, 09:00', 'Mon 4 Jan, 09:00'],
    });
  });

  it('is invalid for a malformed cron and for one under the 15-minute gap', () => {
    expect(nextRunsOf({ ...saigonDaily, repeats: 'custom', cron: '0 9 * *' }, now)).toEqual({ kind: 'invalid' });
    expect(nextRunsOf({ ...saigonDaily, repeats: 'custom', cron: '*/5 * * * *' }, now)).toEqual({ kind: 'invalid' });
  });
});

describe('spawner Where (runner)', () => {
  const runner = '00000000-0000-4000-8000-0000000000b1';
  const other = '00000000-0000-4000-8000-0000000000b2';

  it('BR-29: create sends the picked runnerId, and null for Project default', () => {
    expect(toCreateRequest({ ...skillRule, runnerId: runner })).toMatchObject({ runnerId: runner });
    expect(toCreateRequest({ ...skillRule, runnerId: null })).toMatchObject({ runnerId: null });
  });

  it('BR-35: create sends no runnerId when Where is locked', () => {
    expect(toCreateRequest({ ...skillRule, runnerId: null }, { sendRunner: false })).not.toHaveProperty('runnerId');
  });

  it('BR-29: edit sends runnerId only when it changed, null when the spawner moves to Project default', () => {
    const pinned = { ...skillRule, runnerId: runner };
    expect(changedFields(pinned, { ...pinned })).toEqual({});
    expect(changedFields(pinned, { ...pinned, runnerId: other })).toEqual({ runnerId: other });
    expect(changedFields(pinned, { ...pinned, runnerId: null })).toEqual({ runnerId: null });
    expect(changedFields(skillRule, { ...skillRule, runnerId: runner })).toEqual({ runnerId: runner });
  });

  it('BR-35: a locked Where keeps the runner the spawner has (an unchanged draft sends none)', () => {
    const pinned = { ...skillRule, runnerId: runner };
    expect(changedFields(pinned, { ...pinned, name: 'renamed' })).toEqual({ name: 'renamed' });
  });

  it('BR-44: the /runnerId problem pointer maps to the runnerId field', () => {
    expect(RULE_POINTERS['/runnerId']).toBe('runnerId');
  });
});
