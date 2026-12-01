import { describe, expect, it } from 'vitest';
import { effectiveProjectNode, figures } from '../../src/resources/accounting';

const v = (cpuMillicores: number, memoryMiB: number) => ({ cpuMillicores, memoryMiB });
const limits = (cg: number, cm: number, mg: number, mm: number) => ({
  cpu: { guaranteed: cg, maximum: cm },
  memory: { guaranteed: mg, maximum: mm },
});

describe('figures (BR-14, BR-29, BR-30)', () => {
  it('borrowed is reserved above guaranteed, available is maximum minus reserved', () => {
    const f = figures({ limits: limits(2000, 8000, 4096, 16384), reserved: v(5000, 4096) });
    expect(f.cpu).toEqual({ guaranteed: 2000, maximum: 8000, reserved: 5000, borrowed: 3000, available: 3000 });
    expect(f.memory).toEqual({ guaranteed: 4096, maximum: 16384, reserved: 4096, borrowed: 0, available: 12288 });
  });

  it('nothing reserved gives zero borrowed and full availability', () => {
    const f = figures({ limits: limits(2000, 8000, 4096, 16384), reserved: v(0, 0) });
    expect(f.cpu).toMatchObject({ reserved: 0, borrowed: 0, available: 8000 });
  });

  it('over-reserved after a lowered limit never goes negative', () => {
    const f = figures({ limits: limits(1000, 2000, 1024, 2048), reserved: v(5000, 9000) });
    expect(f.cpu).toMatchObject({ reserved: 5000, borrowed: 4000, available: 0 });
    expect(f.memory).toMatchObject({ reserved: 9000, borrowed: 7976, available: 0 });
  });

  it('an unset pool (0 and 0) has nothing available', () => {
    const f = figures({ limits: limits(0, 0, 0, 0), reserved: v(0, 0) });
    expect(f.cpu).toEqual({ guaranteed: 0, maximum: 0, reserved: 0, borrowed: 0, available: 0 });
  });

  it('reserved, borrowed and available are null when reserved cannot be read', () => {
    const f = figures({ limits: limits(2000, 8000, 4096, 16384), reserved: null });
    expect(f.cpu).toEqual({ guaranteed: 2000, maximum: 8000, reserved: null, borrowed: null, available: null });
  });
});

describe('effectiveProjectNode (BR-27)', () => {
  const org = limits(4000, 8000, 8192, 16384);

  it('a project with no row has guaranteed 0 and the org maximum', () => {
    expect(effectiveProjectNode({ project: null, org, reserved: v(1000, 1024) })).toEqual({
      guaranteed: v(0, 0),
      maximum: v(8000, 16384),
      reserved: v(1000, 1024),
    });
  });

  it('a project with a row uses its own limits', () => {
    expect(effectiveProjectNode({ project: limits(1000, 2000, 2048, 4096), org, reserved: v(0, 0) })).toEqual({
      guaranteed: v(1000, 2048),
      maximum: v(2000, 4096),
      reserved: v(0, 0),
    });
  });
});
