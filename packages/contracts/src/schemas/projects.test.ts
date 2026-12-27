import { describe, expect, it } from 'vitest';
import {
  CreateProjectRequest,
  ProjectConnectionDto,
  ProjectDto,
  UpdateProjectRequest,
  WEBHOOK_NOT_CONFIGURED,
} from './projects';
import { AUDIT_CHANGE_FIELDS } from './audit';

const project = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'app',
  repoPath: 'acme/app',
  repoUrl: 'https://git.example.com/acme/app',
  skillFileBaseUrl: 'https://git.example.com/acme/app/blob/main/',
  defaultBranch: 'main',
  codeConnectionId: '00000000-0000-4000-8000-000000000002',
  boardConnectionId: '00000000-0000-4000-8000-000000000002',
  boardProvider: 'github',
  boardPath: 'acme/app',
  boardName: null,
  codeHealth: 'working',
  boardHealth: 'working',
  boardAccountName: null,
  codeAccountName: null,
  triggerMode: 'webhook',
  pollIntervalSeconds: 300,
  codeTriggerMode: 'webhook',
  codePollIntervalSeconds: 300,
  maxConcurrentRuns: 2,
  runnerSize: null,
  defaultRunnerSize: { cpuMillicores: 1000, memoryMiB: 2048 },
  maxRunsPerTicket: 10,
  timeoutSeconds: 86400,
  pausedKeepSeconds: 604800,
  doneKeepSeconds: 86400,
  idleEndSeconds: 300,
  keptDoneSessionsMax: 10,
  autoRequeue: false,
  autoResumeMax: 5,
  setupStep: 'ready',
  createdAt: '2026-11-12T00:00:00.000Z',
  counts: { needsYou: 0, running: 0, queued: 0 },
  lastRunAt: null,
} as const;

describe('ProjectDto link flags', () => {
  it('does not carry the removed account link flags', () => {
    const parsed = ProjectDto.safeParse({
      ...project,
      codeProvider: 'github',
      boardLinkRequired: true,
      codeLinkRequired: true,
    });
    expect(parsed.success).toBe(true);
    expect(parsed.data).not.toHaveProperty('boardLinkRequired');
    expect(parsed.data).not.toHaveProperty('codeLinkRequired');
  });
});

describe('ProjectDto repository link', () => {
  it('requires the connected repository home URL and code provider', () => {
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github' }).success).toBe(true);
    expect(ProjectDto.safeParse({ ...project, repoUrl: undefined, codeProvider: 'github' }).success).toBe(false);
    expect(ProjectDto.safeParse({ ...project, repoUrl: 'not a url', codeProvider: 'github' }).success).toBe(false);
    expect(
      ProjectDto.safeParse({ ...project, repoUrl: null, skillFileBaseUrl: null, codeProvider: null }).success,
    ).toBe(true);
  });

  it('requires the skill file prefix to be an absolute URL or null', () => {
    expect(ProjectDto.safeParse({ ...project, skillFileBaseUrl: 'not a url' }).success).toBe(false);
    expect(ProjectDto.safeParse({ ...project, skillFileBaseUrl: undefined }).success).toBe(false);
  });
});

describe('ProjectDto runner size and derived concurrency', () => {
  it('carries the platform default runner size, which a project without its own size falls back to (#499)', () => {
    expect(ProjectDto.safeParse({ ...project, codeProvider: null }).success).toBe(true);
    expect(ProjectDto.safeParse({ ...project, codeProvider: null, defaultRunnerSize: undefined }).success).toBe(false);
    expect(ProjectDto.safeParse({ ...project, codeProvider: null, defaultRunnerSize: null }).success).toBe(false);
  });

  it('carries a runner size or null, and a derived concurrency that may be null (unlimited)', () => {
    expect(ProjectDto.safeParse({ ...project, codeProvider: null, runnerSize: null }).success).toBe(true);
    expect(
      ProjectDto.safeParse({
        ...project,
        codeProvider: null,
        runnerSize: { cpuMillicores: 500, memoryMiB: 1024 },
        maxConcurrentRuns: null,
      }).success,
    ).toBe(true);
    expect(ProjectDto.safeParse({ ...project, codeProvider: null, runnerSize: undefined }).success).toBe(false);
    expect(
      ProjectDto.safeParse({ ...project, codeProvider: null, runnerSize: { cpuMillicores: 500, memoryMiB: 1.5 } })
        .success,
    ).toBe(false);
  });
});

describe('ProjectDto nullable sides', () => {
  it('ProjectDto parses with all four side fields null', () => {
    const r = ProjectDto.safeParse({
      ...project,
      codeConnectionId: null,
      repoPath: null,
      boardConnectionId: null,
      boardPath: null,
      boardProvider: null,
      codeProvider: null,
    });
    expect(r.success).toBe(true);
  });
});

describe('UpdateProjectRequest repository and board', () => {
  const ID = '00000000-0000-4000-8000-000000000002';

  it('accepts repository null, board null and a full target', () => {
    expect(UpdateProjectRequest.safeParse({ repository: null }).success).toBe(true);
    expect(UpdateProjectRequest.safeParse({ board: null }).success).toBe(true);
    expect(UpdateProjectRequest.safeParse({ repository: { connectionId: ID, path: 'acme/app' } }).success).toBe(true);
  });

  it('refuses repository with path ""', () => {
    expect(UpdateProjectRequest.safeParse({ repository: { connectionId: ID, path: '' } }).success).toBe(false);
  });
});

describe('UpdateProjectRequest runner size', () => {
  it('update project request no longer accepts maxConcurrentRuns', () => {
    const r = UpdateProjectRequest.safeParse({ maxConcurrentRuns: 3, name: 'x' });
    expect(r.success).toBe(true);
    expect(r.success && 'maxConcurrentRuns' in r.data).toBe(false);
  });

  it('takes an optional runner size of at least 1 millicore and 1 MiB', () => {
    const ok = (cpuMillicores: number, memoryMiB: number) =>
      UpdateProjectRequest.safeParse({ runnerSize: { cpuMillicores, memoryMiB } }).success;
    expect(ok(1, 1)).toBe(true);
    expect(ok(0, 512)).toBe(false);
    expect(ok(500, 0)).toBe(false);
    expect(ok(500.5, 512)).toBe(false);
    expect(UpdateProjectRequest.safeParse({}).success).toBe(true);
  });
});

describe('ProjectDto board fields', () => {
  it('requires the board path, both healths and the board provider (nullable)', () => {
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github' }).success).toBe(true);
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github', boardProvider: null }).success).toBe(true);
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github', boardPath: undefined }).success).toBe(false);
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github', codeHealth: undefined }).success).toBe(false);
    expect(ProjectDto.safeParse({ ...project, codeProvider: 'github', boardHealth: 'bad' }).success).toBe(false);
  });
});

describe('CreateProjectRequest', () => {
  const ID = '00000000-0000-4000-8000-000000000002';
  const ID2 = '00000000-0000-4000-8000-000000000003';
  it('CreateProjectRequest strips codeConnectionId, connectionId, repoPath, boardConnectionId, boardPath', () => {
    const r = CreateProjectRequest.safeParse({
      name: 'app',
      triggerMode: 'webhook',
      codeConnectionId: ID,
      connectionId: ID,
      repoPath: 'acme/app',
      boardConnectionId: ID2,
      boardPath: 'acme/board',
    });
    expect(r.success && r.data).toEqual({ name: 'app', triggerMode: 'webhook' });
  });

  it('CreateProjectRequest parses with no fields at all', () => {
    expect(CreateProjectRequest.safeParse({}).success).toBe(true);
  });

  it('accepts codeTriggerMode and codePollIntervalSeconds', () => {
    const r = CreateProjectRequest.safeParse({
      codeTriggerMode: 'polling',
      codePollIntervalSeconds: 900,
    });
    expect(r.success && r.data.codeTriggerMode).toBe('polling');
    expect(r.success && r.data.codePollIntervalSeconds).toBe(900);
  });

  it('refuses codePollIntervalSeconds 120', () => {
    expect(CreateProjectRequest.safeParse({ codePollIntervalSeconds: 120 }).success).toBe(false);
    expect(UpdateProjectRequest.safeParse({ codePollIntervalSeconds: 120 }).success).toBe(false);
    expect(UpdateProjectRequest.safeParse({ codeTriggerMode: 'polling', codePollIntervalSeconds: 600 }).success).toBe(
      true,
    );
  });
});

const message = (body: Record<string, number>) => {
  const r = UpdateProjectRequest.safeParse(body);
  return r.success ? undefined : r.error.issues[0]?.message;
};

describe('ProjectConnectionDto per side', () => {
  const side = {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady: { ready: true, reason: null },
    webhook: { lastEventAt: null, lastEventAction: null },
    polling: null,
  } as const;
  const conn = {
    mode: 'webhook',
    modes: ['webhook', 'polling'],
    webhookReady: { ready: false, reason: 'not_configured' },
    webhook: null,
    polling: null,
  } as const;

  it('ProjectConnectionDto parses with code null and with a TriggerSideDto', () => {
    expect(ProjectConnectionDto.safeParse({ ...conn, code: null }).success).toBe(true);
    expect(ProjectConnectionDto.safeParse({ ...conn, code: side }).success).toBe(true);
    expect(ProjectConnectionDto.safeParse({ ...conn, code: { ...side, modes: [] } }).success).toBe(false);
    expect(ProjectConnectionDto.safeParse(conn).success).toBe(false);
  });

  it('webhookReady is required and its reason is one of the two not-ready reasons', () => {
    const { webhookReady: _w, ...noReady } = conn;
    expect(ProjectConnectionDto.safeParse({ ...noReady, code: null }).success).toBe(false);
    const ready = (webhookReady: unknown) =>
      ProjectConnectionDto.safeParse({ ...conn, webhookReady, code: null }).success;
    expect(ready({ ready: false, reason: 'deployment_not_ready' })).toBe(true);
    expect(ready({ ready: false, reason: 'provider says no' })).toBe(false);
    expect(ready({ ready: false, reason: 'secret_missing' })).toBe(false);
  });

  it('the retired delivery and registration fields are not in the answer', () => {
    const parsed = ProjectConnectionDto.parse({
      ...conn,
      code: null,
      delivery: 'per_target',
      registration: { status: 'registered', reason: null, checkedAt: null },
    });
    expect(parsed).not.toHaveProperty('delivery');
    expect(parsed).not.toHaveProperty('registration');
  });

  it('WEBHOOK_NOT_CONFIGURED is the machine code webhook_not_configured', () => {
    expect(WEBHOOK_NOT_CONFIGURED).toBe('webhook_not_configured');
  });
});

describe('UpdateProjectRequest limits carry the readable messages', () => {
  it('names the bound of each refused limit', () => {
    expect(message({ timeoutSeconds: 604801 })).toBe('The run time limit can be at most 7 days');
    expect(message({ timeoutSeconds: 59 })).toBe('The run time limit must be at least 1 minute');
    expect(message({ pausedKeepSeconds: 2592001 })).toBe('A paused run must be kept between 1 hour and 30 days');
    expect(message({ doneKeepSeconds: 604801 })).toBe("A finished run's session can be kept for at most 7 days");
    expect(message({ idleEndSeconds: 29 })).toBe('Idle runs must pause after 30 to 600 whole seconds');
    expect(message({ autoResumeMax: 11 })).toBe('Automatic resumes must be between 0 and 10');
  });

  it('accepts values in range', () => {
    expect(UpdateProjectRequest.safeParse({ timeoutSeconds: 3600, autoResumeMax: 0, doneKeepSeconds: 0 }).success).toBe(
      true,
    );
  });

  it('runs per ticket: 0 means unlimited, up to 50, whole numbers only', () => {
    const ok = (n: number) => UpdateProjectRequest.safeParse({ maxRunsPerTicket: n }).success;
    expect(ok(0)).toBe(true);
    expect(ok(1)).toBe(true);
    expect(ok(50)).toBe(true);
    expect(ok(-1)).toBe(false);
    expect(ok(1.5)).toBe(false);
    expect(ok(51)).toBe(false);
  });

  it('runs per ticket: a bad value gets a readable message', () => {
    const msg = (n: number) => {
      const r = UpdateProjectRequest.safeParse({ maxRunsPerTicket: n });
      return r.success ? '' : r.error.issues.map((i) => i.message).join('|');
    };
    const want = 'Runs per ticket must be a whole number from 0 to 50 (0 is unlimited)';
    expect(msg(-1)).toBe(want);
    expect(msg(1.5)).toBe(want);
    expect(msg(51)).toBe(want);
  });
});

describe('idle pod release settings', () => {
  it('bounds the idle time to 30..600 whole seconds', () => {
    const parse = (idleEndSeconds: number) => UpdateProjectRequest.safeParse({ idleEndSeconds });
    expect(parse(30).success).toBe(true);
    expect(parse(600).success).toBe(true);
    for (const bad of [29, 601, 45.5]) {
      const r = parse(bad);
      expect(r.success ? [] : r.error.issues.map((i) => i.message), String(bad)).toEqual([
        'Idle runs must pause after 30 to 600 whole seconds',
      ]);
    }
  });

  it('takes keptDoneSessionsMax and autoRequeue', () => {
    for (const keptDoneSessionsMax of [0, 25, 2_147_483_647]) {
      expect(UpdateProjectRequest.safeParse({ keptDoneSessionsMax, autoRequeue: true }).success).toBe(true);
    }
    for (const keptDoneSessionsMax of [-1, 2.5, 2_147_483_648]) {
      expect(UpdateProjectRequest.safeParse({ keptDoneSessionsMax }).success).toBe(false);
    }
    expect(UpdateProjectRequest.safeParse({ autoRequeue: 'yes' }).success).toBe(false);
    expect(ProjectDto.shape.keptDoneSessionsMax.safeParse(0).success).toBe(true);
    expect(ProjectDto.shape.autoRequeue.safeParse(undefined).success).toBe(false);
  });
});

describe('idle pod release audit fields', () => {
  it('names the kept count and auto requeue as audit change fields', () => {
    expect(AUDIT_CHANGE_FIELDS).toEqual(expect.arrayContaining(['keptDoneSessionsMax', 'autoRequeue']));
  });
});
