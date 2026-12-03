import { describe, expect, it } from 'vitest';
import { admit } from '../../src/resources/admission';
import type { AdmitInput, TenantNode } from '../../src/resources/types';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const node = (
  guaranteed: [number, number],
  maximum: [number, number],
  reserved: [number, number] = [0, 0],
): TenantNode => ({
  guaranteed: v(...guaranteed),
  maximum: v(...maximum),
  reserved: v(...reserved),
});

const base = (over: Partial<AdmitInput> = {}): AdmitInput => ({
  vector: v(1000, 2048),
  kind: 'new',
  project: node([2000, 4096], [4000, 8192]),
  org: node([4000, 8192], [8000, 16384]),
  pool: node([0, 0], [16000, 32768]),
  lenderWaiting: false,
  ...over,
});

describe('admit', () => {
  it('grants when the vector fits project, org and pool', () => {
    expect(admit(base())).toEqual({ kind: 'grant', withinGuarantee: true });
  });

  it('grants at the exact boundary where every level becomes full', () => {
    const input = base({
      project: node([4000, 8192], [4000, 8192], [3000, 6144]),
      org: node([8000, 16384], [8000, 16384], [7000, 14336]),
      pool: node([0, 0], [16000, 32768], [15000, 30720]),
    });
    expect(admit(input)).toEqual({ kind: 'grant', withinGuarantee: true });
  });

  it.each([
    ['project_full', { project: node([2000, 4096], [4000, 8192], [3500, 4096]) }],
    ['org_full', { org: node([4000, 8192], [8000, 16384], [7500, 8192]) }],
    ['platform_full', { pool: node([0, 0], [16000, 32768], [15500, 1000]) }],
  ] as const)('waits with the full level named: %s', (reason, over) => {
    expect(admit(base(over))).toEqual({ kind: 'wait', reason });
  });

  const projectFull = node([2000, 4096], [4000, 8192], [3500, 4096]);
  const orgFull = node([4000, 8192], [8000, 16384], [7500, 8192]);
  const poolFull = node([0, 0], [16000, 32768], [15500, 1000]);

  it.each([
    ['project and org are full', { project: projectFull, org: orgFull }, 'org_full'],
    ['project and platform are full', { project: projectFull, pool: poolFull }, 'platform_full'],
    ['org and platform are full', { org: orgFull, pool: poolFull }, 'platform_full'],
    ['every level is full', { project: projectFull, org: orgFull, pool: poolFull }, 'platform_full'],
  ] as const)('names the largest full level first when %s', (_name, over, reason) => {
    expect(admit(base(over))).toEqual({ kind: 'wait', reason });
  });

  it('waits on memory alone when cpu fits', () => {
    expect(admit(base({ project: node([2000, 4096], [4000, 8192], [0, 7000]) }))).toEqual({
      kind: 'wait',
      reason: 'project_full',
    });
  });

  it('blocks with pool_unset when the pool is null, before any other reason', () => {
    expect(admit(base({ pool: null, org: node([0, 0], [0, 0]), project: node([0, 0], [0, 0]) }))).toEqual({
      kind: 'wait',
      reason: 'pool_unset',
    });
  });

  it('blocks with no_allocation_org before no_allocation_project', () => {
    expect(admit(base({ org: node([0, 0], [0, 0]), project: node([0, 0], [0, 0]) }))).toEqual({
      kind: 'wait',
      reason: 'no_allocation_org',
    });
  });

  it('blocks with no_allocation_project when only the project has no allocation', () => {
    expect(admit(base({ project: node([0, 0], [0, 0]) }))).toEqual({ kind: 'wait', reason: 'no_allocation_project' });
  });

  it.each([
    ['project', { project: node([0, 0], [500, 8192]) }],
    ['org', { org: node([0, 0], [8000, 1024]) }],
    ['platform', { pool: node([0, 0], [16000, 1024]) }],
  ] as const)('fails with run_exceeds_allocation when larger than a %s maximum above 0', (_level, over) => {
    expect(admit(base(over))).toEqual({ kind: 'fail', code: 'run_exceeds_allocation' });
  });

  it('fails after a maximum is lowered below the runner size even with guarantee left', () => {
    const lowered = base({ project: node([0, 0], [800, 8192], [0, 0]), vector: v(1000, 2048) });
    expect(admit(lowered)).toEqual({ kind: 'fail', code: 'run_exceeds_allocation' });
  });

  it('a maximum of 0 waits and does not fail', () => {
    const verdict = admit(base({ project: node([0, 0], [0, 8192]) }));
    expect(verdict.kind).toBe('wait');
  });

  it('borrowing is allowed up to maximum and withinGuarantee is false when borrowed', () => {
    const input = base({ project: node([1000, 2048], [4000, 8192], [1000, 2048]) });
    expect(admit(input)).toEqual({ kind: 'grant', withinGuarantee: false });
  });

  it('is not within guarantee when the org has used its guarantee even if the project has not', () => {
    const input = base({ org: node([1000, 2048], [8000, 16384], [1000, 2048]) });
    expect(admit(input)).toEqual({ kind: 'grant', withinGuarantee: false });
  });

  it('no borrowed grant while a lender waits inside its guarantee', () => {
    const input = base({ project: node([1000, 2048], [4000, 8192], [1000, 2048]), lenderWaiting: true });
    expect(admit(input)).toEqual({ kind: 'wait', reason: 'org_full' });
  });

  it('names platform_full when the org itself would be borrowing and a lender waits', () => {
    const input = base({ org: node([1000, 2048], [8000, 16384], [1000, 2048]), lenderWaiting: true });
    expect(admit(input)).toEqual({ kind: 'wait', reason: 'platform_full' });
  });

  it('a lender waiting does not stop a grant inside the guarantee', () => {
    expect(admit(base({ lenderWaiting: true }))).toEqual({ kind: 'grant', withinGuarantee: true });
  });

  it.each(['restart', 'reopen'] as const)('%s is exempt from waiting', (kind) => {
    const full = base({ kind, project: node([0, 0], [4000, 8192], [4000, 8192]), pool: null, lenderWaiting: true });
    expect(admit(full).kind).toBe('grant');
  });

  it.each(['new', 'resume'] as const)('%s is not exempt from waiting', (kind) => {
    const full = base({ kind, project: node([0, 0], [4000, 8192], [4000, 8192]) });
    expect(admit(full)).toEqual({ kind: 'wait', reason: 'project_full' });
  });

  it('an unset pool treats capacity as 0', () => {
    expect(admit(base({ pool: null }))).toEqual({ kind: 'wait', reason: 'pool_unset' });
  });
});
