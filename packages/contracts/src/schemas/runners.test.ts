import { describe, expect, it } from 'vitest';
import {
  CreateRunnerRequest,
  NetworkProfile,
  PutRunnerSizeRequest,
  RUNNERS_MAX_PER_PROJECT,
  RunnerDescription,
  RunnerDto,
  RunnerName,
  UpdateRunnerRequest,
} from '../index';

const ID = '00000000-0000-4000-8000-000000000001';
const access = { level: 'limited', allowedRules: [], allowPackageManagers: true };
const networkProfiles = Object.fromEntries(NetworkProfile.options.map((profile) => [profile, access]));
const dto = {
  id: ID,
  projectId: ID,
  name: 'Large',
  description: null,
  isDefault: false,
  size: null,
  effectiveSize: { cpuMillicores: 1000, memoryMiB: 2048 },
  aboveMaximum: false,
  variables: 0,
  secrets: 0,
  exposedSecrets: 0,
  setupState: { version: null, lastTest: null },
  usage: { rules: 0, blockingRuns: 0 },
  networkAccess: { level: 'limited', allowedRules: [], allowPackageManagers: true },
  networkProfiles,
  createdAt: '2026-12-18T00:00:00.000Z',
  updatedAt: '2026-12-18T00:00:00.000Z',
};

describe('runner contract', () => {
  it('RunnerDto.exposedSecrets is a non-negative integer', () => {
    expect(RunnerDto.safeParse({ ...dto, exposedSecrets: 3 }).success).toBe(true);
    expect(RunnerDto.safeParse({ ...dto, exposedSecrets: -1 }).success).toBe(false);
    expect(RunnerDto.safeParse({ ...dto, exposedSecrets: 1.5 }).success).toBe(false);
    const { exposedSecrets: _omit, ...without } = dto;
    expect(RunnerDto.safeParse(without).success).toBe(false);
  });

  it('requires the network access setting of a runner', () => {
    expect(RunnerDto.safeParse(dto).success).toBe(true);
    const { networkAccess: _omit, ...without } = dto;
    expect(RunnerDto.safeParse(without).success).toBe(false);
    expect(RunnerDto.safeParse({ ...dto, networkAccess: { ...dto.networkAccess, level: 'open' } }).success).toBe(false);
  });

  it('networkProfiles needs every profile', () => {
    expect(Object.keys(RunnerDto.parse(dto).networkProfiles)).toEqual(NetworkProfile.options);
    for (const profile of NetworkProfile.options) {
      const partial = Object.fromEntries(Object.entries(networkProfiles).filter(([key]) => key !== profile));
      expect(RunnerDto.safeParse({ ...dto, networkProfiles: partial }).success).toBe(false);
    }
    const { networkAccess: _omit, ...without } = dto;
    expect(RunnerDto.safeParse(without).success).toBe(false);
  });

  it('allows 20 runners per project', () => {
    expect(RUNNERS_MAX_PER_PROJECT).toBe(20);
  });

  it('accepts names of 1 and 64 characters and rejects 0 and 65', () => {
    expect(RunnerName.safeParse('a').success).toBe(true);
    expect(RunnerName.safeParse('a'.repeat(64)).success).toBe(true);
    expect(RunnerName.safeParse('').success).toBe(false);
    expect(RunnerName.safeParse('a'.repeat(65)).success).toBe(false);
  });

  it('trims a name', () => {
    expect(RunnerName.parse('  Large  ')).toBe('Large');
    expect(RunnerName.safeParse('   ').success).toBe(false);
  });

  it('accepts a description of 200 characters and rejects 201', () => {
    expect(RunnerDescription.safeParse('a'.repeat(200)).success).toBe(true);
    expect(RunnerDescription.safeParse('a'.repeat(201)).success).toBe(false);
  });

  it('parses a runner and rejects a names or spawners key (strict)', () => {
    expect(RunnerDto.safeParse(dto).success).toBe(true);
    expect(RunnerDto.safeParse({ ...dto, names: ['x'] }).success).toBe(false);
    expect(RunnerDto.safeParse({ ...dto, spawners: [] }).success).toBe(false);
  });

  it('rejects a bad sourceRunnerId on create', () => {
    expect(CreateRunnerRequest.safeParse({ name: 'A', sourceRunnerId: ID }).success).toBe(true);
    expect(CreateRunnerRequest.safeParse({ name: 'A', description: null }).success).toBe(true);
    expect(CreateRunnerRequest.safeParse({ name: 'A', sourceRunnerId: 'nope' }).success).toBe(false);
  });

  it('accepts a partial update', () => {
    expect(UpdateRunnerRequest.safeParse({}).success).toBe(true);
    expect(UpdateRunnerRequest.safeParse({ name: '' }).success).toBe(false);
  });

  it('accepts a null size to clear it and rejects a zero size', () => {
    expect(PutRunnerSizeRequest.safeParse({ size: null }).success).toBe(true);
    expect(PutRunnerSizeRequest.safeParse({ size: { cpuMillicores: 500, memoryMiB: 512 } }).success).toBe(true);
    expect(PutRunnerSizeRequest.safeParse({ size: { cpuMillicores: 0, memoryMiB: 512 } }).success).toBe(false);
    expect(PutRunnerSizeRequest.safeParse({}).success).toBe(false);
  });
});
