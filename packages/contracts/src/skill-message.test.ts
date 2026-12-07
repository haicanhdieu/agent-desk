import { describe, expect, it } from 'vitest';
import { DeleteSkillQuery, PutSkillRequest, SKILL_MESSAGE_MAX } from './schemas/skills';

describe('skill commit message length', () => {
  it('accepts a message at the cap and refuses one over it, on a write and on a delete', () => {
    const at = 'x'.repeat(SKILL_MESSAGE_MAX);
    const over = `${at}x`;
    expect(PutSkillRequest.safeParse({ body: 'b', message: at }).success).toBe(true);
    expect(PutSkillRequest.safeParse({ body: 'b', message: over }).success).toBe(false);
    expect(DeleteSkillQuery.safeParse({ message: at }).success).toBe(true);
    expect(DeleteSkillQuery.safeParse({ message: over }).success).toBe(false);
    expect(DeleteSkillQuery.safeParse({}).success).toBe(true);
  });

  it('refuses a write whose message is only whitespace, and trims the rest', () => {
    expect(PutSkillRequest.safeParse({ body: 'b', message: '   ' }).success).toBe(false);
    expect(PutSkillRequest.parse({ body: 'b', message: ' Add x ' }).message).toBe('Add x');
    expect(DeleteSkillQuery.safeParse({ message: '' }).success).toBe(false);
    expect(DeleteSkillQuery.safeParse({ message: '   ' }).success).toBe(false);
    expect(DeleteSkillQuery.parse({ message: ' Drop x ' }).message).toBe('Drop x');
  });
});
