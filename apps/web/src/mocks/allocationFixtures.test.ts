import {
  AuditEntryDto,
  PlatformAuditAction,
  PlatformAuditEntryDto,
  ProjectDto,
  RunDto,
  WaitReasonSchema,
} from '@agentdesk/contracts';
import { toAuditRow } from '@/features/audit/map';
import { PLATFORM_AUDIT_ACTION_LABELS } from '@/features/platform/map';
import { resourceAuditRows } from './audit';
import { AUDIT_MOCK_NOW, resourceAuditFixtures } from './dto/audit';
import { platformAuditFixtures } from './dto/platform';
import { projectFixtures } from './dto/projects';
import { platformAuditActions, platformAuditResourceRows } from './platform/audit';
import { queuedRunFixtures, runFixtures, tooBigRunFixture } from './dto/runs';

// The fixtures of the resource allocation change (#367): the runner size on a project and why a queued run waits.

describe('project fixtures', () => {
  it('parse with the contract and carry a runner size field on every project', () => {
    for (const p of projectFixtures) {
      expect(() => ProjectDto.parse(p)).not.toThrow();
      expect(p).toHaveProperty('runnerSize');
    }
  });

  it('give invoicer-api a runner size that fits its two runs at once', () => {
    const api = projectFixtures[0];
    expect(api.runnerSize).toEqual({ cpuMillicores: 4000, memoryMiB: 16384 });
    expect(api.maxConcurrentRuns).toBe(2);
  });
});

describe('run fixtures', () => {
  it('parse with the contract; none waits for capacity unless it is queued', () => {
    for (const r of runFixtures) {
      expect(() => RunDto.parse(r)).not.toThrow();
      if (r.status !== 'queued') {
        expect(r.waitReason).toBeNull();
        expect(r.queuePosition).toBeNull();
      }
    }
  });

  it('has a queued run for each of the six reasons, with its place in the queue', () => {
    expect(Object.keys(queuedRunFixtures).sort()).toEqual([...WaitReasonSchema.options].sort());
    for (const [reason, run] of Object.entries(queuedRunFixtures)) {
      expect(() => RunDto.parse(run)).not.toThrow();
      expect(run.status).toBe('queued');
      expect(run.waitReason).toBe(reason);
      expect(run.queuePosition).toBeGreaterThanOrEqual(1);
    }
  });

  it('has a run that failed at admission for being larger than the project maximum', () => {
    expect(() => RunDto.parse(tooBigRunFixture)).not.toThrow();
    expect(tooBigRunFixture.status).toBe('failed');
    expect(tooBigRunFixture.failureCode).toBe('run_exceeds_allocation');
    expect(tooBigRunFixture.waitReason).toBeNull();
  });
});

describe('audit fixtures', () => {
  it('org and project audit entries for the allocation events parse and read as sentences, not raw keys', () => {
    const entries = resourceAuditFixtures();
    expect(entries.map((e) => e.action)).toEqual(['resource_allocation.updated', 'project.runner_size.updated']);
    for (const e of entries) {
      expect(() => AuditEntryDto.parse(e)).not.toThrow();
      expect(toAuditRow(e, new Date(AUDIT_MOCK_NOW)).what.kind).toBe('sentence');
    }
  });

  it('the platform audit fixtures cover resource_allocation.updated and read as the labelled sentence', () => {
    const e = platformAuditFixtures.find((x) => x.action === 'resource_allocation.updated');
    expect(e).toBeDefined();
    expect(() => PlatformAuditEntryDto.parse(e)).not.toThrow();
    expect(PLATFORM_AUDIT_ACTION_LABELS['resource_allocation.updated']).toBe('Resource limits updated');
  });

  it('the Action select offers Resource limits updated with its action key, and the story rows carry the sentence', () => {
    expect(platformAuditActions).toContainEqual({
      value: 'resource_allocation.updated',
      label: 'Resource limits updated',
    });
    expect(platformAuditActions.map((a) => a.value).sort()).toEqual([...PlatformAuditAction.options].sort());
    expect(platformAuditResourceRows[0]?.what).toMatchObject({ kind: 'sentence' });
    expect(resourceAuditRows.map((r) => (r.what.kind === 'sentence' ? r.what.title : ''))).toEqual([
      'Alice Doe updated resource limits for invoicer-api, docs-site',
      'Alice Doe changed the runner size for invoicer-api',
    ]);
  });
});
