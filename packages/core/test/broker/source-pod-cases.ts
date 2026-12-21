/**
 * One table of source-pod cases, shared by the pod directory test and the connection-level guard test. Each case is a
 * sequence of watch events fed to a directory, then the check of one source address.
 */
export const RUNS_NAMESPACE = 'agentdesk-runs';
export const ORG_A = '11111111-1111-4111-8111-111111111111';
export const ORG_B = '99999999-9999-4999-8999-999999999999';
export const RUN_A = '22222222-2222-4222-8222-222222222222';
export const RUN_B = '33333333-3333-4333-8333-333333333333';
export const PROJECT = '44444444-4444-4444-8444-444444444444';

export interface PodSpec {
  uid: string;
  name: string;
  ip?: string;
  namespace?: string;
  labels?: Record<string, string>;
  phase?: string;
}

export interface PodEvent {
  phase: 'ADDED' | 'MODIFIED' | 'DELETED';
  pod: PodSpec;
}

export const runPodLabels = (orgId: string, runId: string): Record<string, string> => ({
  'app.kubernetes.io/managed-by': 'agentdesk',
  'agentdesk/org-id': orgId,
  'agentdesk/project-id': PROJECT,
  'agentdesk/run-id': runId,
});

export interface SourcePodCase {
  name: string;
  events: PodEvent[];
  ip: string;
  expect: { orgId: string; subject: 'run' | 'setup-test'; subjectId: string } | null;
  skip?: boolean;
  result: 'ok' | 'not_run_pod' | 'wrong_pod';
}

const expectA = { orgId: ORG_A, subject: 'run' as const, subjectId: RUN_A };
const podA: PodSpec = { uid: 'u-a', name: 'run-a', ip: '10.0.0.5', labels: runPodLabels(ORG_A, RUN_A) };

export const SOURCE_POD_CASES: SourcePodCase[] = [
  { name: 'unknown address', events: [], ip: '10.0.0.9', expect: expectA, result: 'not_run_pod' },
  {
    name: 'pod in another namespace',
    events: [{ phase: 'ADDED', pod: { ...podA, namespace: 'other' } }],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'not_run_pod',
  },
  {
    name: 'pod without the sandbox label',
    events: [{ phase: 'ADDED', pod: { ...podA, labels: { 'agentdesk/org-id': ORG_A, 'agentdesk/run-id': RUN_A } } }],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'not_run_pod',
  },
  {
    name: 'pod not yet seen',
    events: [{ phase: 'ADDED', pod: { ...podA, ip: undefined } }],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'not_run_pod',
  },
  {
    name: 'deleted pod',
    events: [
      { phase: 'ADDED', pod: podA },
      { phase: 'MODIFIED', pod: podA },
      { phase: 'DELETED', pod: podA },
    ],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'not_run_pod',
  },
  {
    name: 'reused IP maps to the new pod only',
    events: [
      { phase: 'ADDED', pod: podA },
      { phase: 'DELETED', pod: podA },
      { phase: 'ADDED', pod: { uid: 'u-b', name: 'run-b', ip: '10.0.0.5', labels: runPodLabels(ORG_B, RUN_B) } },
    ],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'wrong_pod',
  },
  {
    name: 'late delete of the old pod keeps the new pod on the reused IP',
    events: [
      { phase: 'ADDED', pod: podA },
      { phase: 'ADDED', pod: { uid: 'u-b', name: 'run-b', ip: '10.0.0.5', labels: runPodLabels(ORG_B, RUN_B) } },
      { phase: 'DELETED', pod: podA },
    ],
    ip: '10.0.0.5',
    expect: { orgId: ORG_B, subject: 'run', subjectId: RUN_B },
    result: 'ok',
  },
  { name: 'matching pod', events: [{ phase: 'ADDED', pod: podA }], ip: '10.0.0.5', expect: expectA, result: 'ok' },
  {
    name: 'other run pod',
    events: [{ phase: 'ADDED', pod: { ...podA, labels: runPodLabels(ORG_A, RUN_B) } }],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'wrong_pod',
  },
  {
    name: 'other org pod with the same run id',
    events: [{ phase: 'ADDED', pod: { ...podA, labels: runPodLabels(ORG_B, RUN_A) } }],
    ip: '10.0.0.5',
    expect: expectA,
    result: 'wrong_pod',
  },
  {
    name: 'run pod where a setup test is expected',
    events: [{ phase: 'ADDED', pod: podA }],
    ip: '10.0.0.5',
    expect: { orgId: ORG_A, subject: 'setup-test', subjectId: RUN_A },
    result: 'wrong_pod',
  },
  {
    name: 'setup-test pod',
    events: [
      {
        phase: 'ADDED',
        pod: {
          uid: 'u-t',
          name: 'st',
          ip: '10.0.0.6',
          labels: {
            'app.kubernetes.io/managed-by': 'agentdesk',
            'agentdesk/org-id': ORG_A,
            'agentdesk/kind': 'setup-test',
            'agentdesk/setup-test-id': RUN_B,
          },
        },
      },
    ],
    ip: '10.0.0.6',
    expect: { orgId: ORG_A, subject: 'setup-test', subjectId: RUN_B },
    result: 'ok',
  },
  {
    name: 'any sandbox pod passes when no grant is expected',
    events: [{ phase: 'ADDED', pod: podA }],
    ip: '10.0.0.5',
    expect: null,
    result: 'ok',
  },
  {
    name: 'skip mode accepts an unknown address',
    events: [],
    ip: '10.0.0.9',
    expect: expectA,
    skip: true,
    result: 'ok',
  },
];
