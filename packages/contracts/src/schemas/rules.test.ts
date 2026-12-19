import { describe, expect, it } from 'vitest';
import { presetToCron, type SchedulePreset } from '../schedule';
import {
  CreateRuleRequest,
  RuleDto,
  ScheduleTriggerConfig,
  UpdateRuleRequest,
  parseTriggerConfig,
  triggerConfigColumns,
} from './rules';

const cmd = { type: 'command', command: 'triage', labelFilter: [], target: 'any' };
const base = { trigger: cmd, enabled: true };
const sched = { type: 'schedule', cron: '0 9 * * 1-5', timeZone: 'Europe/Berlin' };

describe('rule effort', () => {
  const skill = { ...base, kind: 'skill', skillName: 'fix' };
  it('CreateRuleRequest accepts a valid effort and null', () => {
    expect(CreateRuleRequest.safeParse({ ...skill, effort: 'high' }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...skill, effort: null }).success).toBe(true);
    expect(CreateRuleRequest.safeParse(skill).success).toBe(true);
  });
  it('CreateRuleRequest and UpdateRuleRequest reject an effort with a space or shell characters', () => {
    for (const effort of ['a b', 'x;rm', '', 'High', 'x'.repeat(33)]) {
      expect(CreateRuleRequest.safeParse({ ...skill, effort }).success).toBe(false);
      expect(UpdateRuleRequest.safeParse({ effort }).success).toBe(false);
    }
  });
  it('UpdateRuleRequest accepts effort null and a level', () => {
    expect(UpdateRuleRequest.safeParse({ effort: null }).success).toBe(true);
    expect(UpdateRuleRequest.parse({ effort: ' high ' }).effort).toBe('high');
  });
  it('RuleDto requires the effort key', () => {
    const dto = {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: '11111111-1111-4111-8111-111111111111',
      name: 'c',
      trigger: cmd,
      paused: null,
      runnerId: null,
      runnerName: null,
      agentId: null,
      model: null,
      kind: 'prompt',
      skillName: null,
      prompt: 'p',
      enabled: true,
      stats: { runs30d: 0, lastRunAt: null, nextRunAt: null },
    };
    expect(RuleDto.safeParse(dto).success).toBe(false);
    expect(RuleDto.safeParse({ ...dto, effort: null }).success).toBe(true);
    expect(RuleDto.safeParse({ ...dto, effort: 'high' }).success).toBe(true);
  });
});

describe('CreateRuleRequest', () => {
  it('accepts a skill rule and a prompt rule, and rejects a missing kind', () => {
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'skill', skillName: 'fix' }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'Triage it.' }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...base, skillName: 'fix' }).success).toBe(false);
  });

  it('trims the prompt and bounds it at 4000 characters', () => {
    const ok = CreateRuleRequest.safeParse({
      ...base,
      kind: 'prompt',
      prompt: ' '.repeat(3) + 'x'.repeat(4000) + '\n',
    });
    expect(ok.success && ok.data.kind === 'prompt' ? ok.data.prompt : null).toBe('x'.repeat(4000));

    const long = CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x'.repeat(4001) });
    expect(long.success).toBe(false);
    expect(!long.success && long.error.issues[0]?.path).toEqual(['prompt']);

    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: '   \n ' }).success).toBe(false);
  });

  it('keeps line breaks inside the prompt', () => {
    const r = CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'a\nb\n\nc' });
    expect(r.success && r.data.kind === 'prompt' ? r.data.prompt : null).toBe('a\nb\n\nc');
  });
});

describe('UpdateRuleRequest', () => {
  it.each([
    [{ kind: 'prompt' }, false, '/prompt'],
    [{ kind: 'skill' }, false, '/skillName'],
    [{ kind: 'skill', skillName: 's', prompt: 'p' }, false, '/prompt'],
    [{ kind: 'prompt', prompt: 'p', skillName: 's' }, false, null],
    [{ prompt: 'p', skillName: 's' }, false, null],
    [{ prompt: 'p' }, true, null],
    [{ enabled: false }, true, null],
    [{}, true, null],
  ])('kind must come with its own field and never the other: %j', (input, ok, pointer) => {
    const r = UpdateRuleRequest.safeParse(input);
    expect(r.success).toBe(ok);
    if (pointer && !r.success) {
      expect(r.error.issues.map((i) => `/${i.path.join('/')}`)).toContain(pointer);
    }
  });
});

describe('rule model and agent', () => {
  const agentId = '0190a7c2-0000-7000-8000-000000000001';
  it('CreateRuleRequest accepts model null, a model and an agentId on both kinds', () => {
    for (const k of [
      { kind: 'skill', skillName: 'fix' },
      { kind: 'prompt', prompt: 'Triage it.' },
    ]) {
      expect(CreateRuleRequest.safeParse({ ...base, ...k, model: null }).success).toBe(true);
      expect(CreateRuleRequest.safeParse({ ...base, ...k, model: 'haiku', agentId }).success).toBe(true);
    }
  });

  it('CreateRuleRequest rejects a bad model', () => {
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'skill', skillName: 'fix', model: '-opus' }).success).toBe(
      false,
    );
  });

  it('UpdateRuleRequest accepts model null and an agentId alone', () => {
    expect(UpdateRuleRequest.safeParse({ model: null }).success).toBe(true);
    expect(UpdateRuleRequest.safeParse({ agentId }).success).toBe(true);
  });
});

describe('rule agentId', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  it('is optional on create and never null', () => {
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x' }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x', agentId: ID }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x', agentId: null }).success).toBe(false);
  });
  it('is absent, null or a uuid on update, and nothing else', () => {
    expect(UpdateRuleRequest.safeParse({}).success).toBe(true);
    expect(UpdateRuleRequest.safeParse({ agentId: null }).success).toBe(true);
    expect(UpdateRuleRequest.parse({ agentId: ID }).agentId).toBe(ID);
    expect(UpdateRuleRequest.safeParse({ agentId: 'nope' }).success).toBe(false);
  });
  it('RuleDto carries a nullable agentId', () => {
    const dto = {
      id: ID,
      projectId: ID,
      name: 'c',
      trigger: cmd,
      paused: null,
      runnerId: null,
      runnerName: null,
      agentId: null,
      model: null,
      effort: null,
      kind: 'prompt',
      skillName: null,
      prompt: 'p',
      enabled: true,
      stats: { runs30d: 0, lastRunAt: null, nextRunAt: null },
    };
    expect(RuleDto.safeParse(dto).success).toBe(true);
  });
});

describe('reserved rule command reply', () => {
  const skill = { ...base, kind: 'skill', skillName: 'fix' };
  it('CreateRuleRequest and UpdateRuleRequest reject the command reply', () => {
    expect(CreateRuleRequest.safeParse({ ...skill, trigger: { ...cmd, command: 'reply' } }).success).toBe(false);
    expect(UpdateRuleRequest.safeParse({ trigger: { ...cmd, command: 'reply' } }).success).toBe(false);
  });
  it('still accepts a command that only starts with reply', () => {
    expect(CreateRuleRequest.safeParse({ ...skill, trigger: { ...cmd, command: 'review' } }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...skill, trigger: { ...cmd, command: 'reply-all' } }).success).toBe(true);
  });
});

const paths = (r: { success: boolean; error?: { issues: { path: PropertyKey[] }[] } }) =>
  r.error ? r.error.issues.map((i) => '/' + i.path.join('/')) : [];
const scheduleReq = (over: Record<string, unknown> = {}, trig: Record<string, unknown> = {}) => ({
  trigger: { ...sched, ...trig },
  name: 'Nightly',
  enabled: true,
  kind: 'prompt',
  prompt: 'Do it.',
  ...over,
});

describe('ScheduleTriggerConfig field length', () => {
  it.each(['cron', 'timeZone'] as const)('a 101-character %s fails and 100 passes', (field) => {
    const cfg = { cron: '0 9 * * 1-5', timeZone: 'Europe/Berlin' };
    expect(ScheduleTriggerConfig.safeParse({ ...cfg, [field]: 'x'.repeat(100) }).success).toBe(true);
    expect(ScheduleTriggerConfig.safeParse({ ...cfg, [field]: 'x'.repeat(101) }).success).toBe(false);
  });
});

const PRESETS: SchedulePreset[] = [
  { repeats: 'hourly', minute: 0 },
  { repeats: 'daily', time: '09:00' },
  { repeats: 'weekdays', time: '09:00' },
  { repeats: 'weekly', day: 1, time: '09:00' },
  { repeats: 'custom', cron: '*/15 * * * *' },
];
const SPAWNER_PRESET_EXAMPLES = PRESETS.map(presetToCron);

describe('schedule spawner request (BR-6, BR-7, BR-10, BR-11, BR-13)', () => {
  it.each(SPAWNER_PRESET_EXAMPLES)('the preset cron %s parses', (cron) => {
    expect(CreateRuleRequest.safeParse(scheduleReq({}, { cron })).success).toBe(true);
  });

  it.each([[''], ['   ']])('a schedule trigger with the name %j fails on /name', (name) => {
    const r = CreateRuleRequest.safeParse(scheduleReq({ name }));
    expect(r.success).toBe(false);
    expect(paths(r)).toContain('/name');
  });

  it('a schedule trigger without a name fails on /name', () => {
    expect(paths(CreateRuleRequest.safeParse(scheduleReq({ name: undefined })))).toContain('/name');
  });

  it('a command trigger with an empty name passes', () => {
    expect(CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x', name: '' }).success).toBe(true);
  });

  it('a 257-character name fails and 256 passes', () => {
    expect(CreateRuleRequest.safeParse(scheduleReq({ name: 'n'.repeat(257) })).success).toBe(false);
    expect(CreateRuleRequest.safeParse(scheduleReq({ name: 'n'.repeat(256) })).success).toBe(true);
  });

  it.each([['* * * *'], ['0 9 * * * *'], ['a b c d e'], ['; ls'], ['*/14 * * * *'], ['0,10 * * * *']])(
    'the cron %j fails on /trigger/cron',
    (cron) => {
      const r = CreateRuleRequest.safeParse(scheduleReq({}, { cron }));
      expect(r.success).toBe(false);
      expect(paths(r)).toContain('/trigger/cron');
    },
  );

  it('*/15 * * * * passes', () => {
    expect(CreateRuleRequest.safeParse(scheduleReq({}, { cron: '*/15 * * * *' })).success).toBe(true);
  });

  it('an unknown time zone fails on /trigger/timeZone', () => {
    const r = CreateRuleRequest.safeParse(scheduleReq({}, { timeZone: 'Mars/Base' }));
    expect(paths(r)).toContain('/trigger/timeZone');
  });

  it('a command trigger carrying cron, or a schedule trigger carrying command, fails', () => {
    expect(
      CreateRuleRequest.safeParse({ ...base, kind: 'prompt', prompt: 'x', trigger: { ...cmd, cron: '* * * * *' } })
        .success,
    ).toBe(false);
    expect(CreateRuleRequest.safeParse(scheduleReq({}, { command: 'triage' })).success).toBe(false);
  });

  it('UpdateRuleRequest checks a schedule trigger the same way', () => {
    expect(paths(UpdateRuleRequest.safeParse({ trigger: { ...sched, cron: '*/14 * * * *' } }))).toContain(
      '/trigger/cron',
    );
    expect(UpdateRuleRequest.safeParse({ trigger: sched }).success).toBe(true);
  });
});

describe('parseTriggerConfig and triggerConfigColumns', () => {
  it.each([
    ['unknown type', 'webhook', { command: 'a', target: 'any', labelFilter: [] }],
    ['extra key', 'command', { command: 'a', target: 'any', labelFilter: [], cron: 'x' }],
    ["target 'all'", 'command', { command: 'a', target: 'all', labelFilter: [] }],
    ['labelFilter not an array', 'command', { command: 'a', target: 'any', labelFilter: 'x' }],
    ['cron not a string', 'schedule', { cron: 5, timeZone: 'UTC' }],
  ])('rejects a bad row: %s', (_n, type, config) => {
    expect(() => parseTriggerConfig(type, config)).toThrow();
  });

  it('round-trips a command and a schedule trigger', () => {
    for (const t of [cmd, sched] as const) {
      const parsed = parseTriggerConfig(t.type, Object.fromEntries(Object.entries(t).filter(([k]) => k !== 'type')));
      expect(parsed).toEqual(t);
      const cols = triggerConfigColumns(parsed);
      expect(cols.triggerType).toBe(t.type);
      expect(parseTriggerConfig(cols.triggerType, cols.triggerConfig)).toEqual(t);
    }
  });
});

describe('RuleDto spawner fields', () => {
  const dto = {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '11111111-1111-4111-8111-111111111111',
    name: 'Nightly',
    trigger: sched,
    runnerId: null,
    runnerName: null,
    agentId: null,
    model: null,
    effort: null,
    kind: 'prompt',
    skillName: null,
    prompt: 'p',
    enabled: true,
    paused: { reason: 'connection' },
    stats: { runs30d: 0, lastRunAt: null, nextRunAt: '2026-01-01T00:00:00.000Z' },
  };
  it('carries a schedule trigger, a pause reason and the next run', () => {
    expect(RuleDto.safeParse(dto).success).toBe(true);
    expect(RuleDto.safeParse({ ...dto, paused: { reason: 'nope' } }).success).toBe(false);
    expect(RuleDto.safeParse({ ...dto, paused: null }).success).toBe(true);
  });
});

describe('RuleDto runner fields', () => {
  const ID = '00000000-0000-4000-8000-000000000001';
  const dto = {
    id: ID,
    projectId: ID,
    name: 'c',
    trigger: cmd,
    paused: null,
    agentId: null,
    model: null,
    effort: null,
    kind: 'prompt',
    skillName: null,
    prompt: 'p',
    enabled: true,
    stats: { runs30d: 0, lastRunAt: null, nextRunAt: null },
  };
  it('requires runnerId and runnerName, both nullable', () => {
    expect(RuleDto.safeParse(dto).success).toBe(false);
    expect(RuleDto.safeParse({ ...dto, runnerId: null, runnerName: null }).success).toBe(true);
    expect(RuleDto.safeParse({ ...dto, runnerId: ID, runnerName: 'Large' }).success).toBe(true);
    expect(RuleDto.safeParse({ ...dto, runnerId: 'x', runnerName: null }).success).toBe(false);
  });
});
