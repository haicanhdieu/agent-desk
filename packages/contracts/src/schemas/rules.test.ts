import { describe, expect, it } from 'vitest';
import { CreateRuleRequest, RuleDto, UpdateRuleRequest } from './rules';

const base = { command: 'triage', labelFilter: [], target: 'any', enabled: true };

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
      command: 'c',
      labelFilter: [],
      target: 'any',
      agentId: null,
      model: null,
      kind: 'prompt',
      skillName: null,
      prompt: 'p',
      enabled: true,
      stats: { runs30d: 0, lastRunAt: null },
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
      command: 'c',
      labelFilter: [],
      target: 'any',
      agentId: null,
      model: null,
      effort: null,
      kind: 'prompt',
      skillName: null,
      prompt: 'p',
      enabled: true,
      stats: { runs30d: 0, lastRunAt: null },
    };
    expect(RuleDto.safeParse(dto).success).toBe(true);
  });
});

describe('reserved rule command reply', () => {
  const skill = { ...base, kind: 'skill', skillName: 'fix' };
  it('CreateRuleRequest and UpdateRuleRequest reject the command reply', () => {
    expect(CreateRuleRequest.safeParse({ ...skill, command: 'reply' }).success).toBe(false);
    expect(UpdateRuleRequest.safeParse({ command: 'reply' }).success).toBe(false);
  });
  it('still accepts a command that only starts with reply', () => {
    expect(CreateRuleRequest.safeParse({ ...skill, command: 'review' }).success).toBe(true);
    expect(CreateRuleRequest.safeParse({ ...skill, command: 'reply-all' }).success).toBe(true);
  });
});
