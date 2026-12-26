import { describe, expect, it, vi } from 'vitest';
import type { V1NetworkPolicy } from '@kubernetes/client-node';
import {
  BROKER_NETWORK_POLICY_NAME,
  RUN_EGRESS_BLOCKED_IPV4,
  RUN_NETWORK_POLICY_NAME,
  applyRunNetworkPolicy,
  buildBrokerNetworkPolicy,
  buildRunNetworkPolicy,
  ensureRunNetworkPolicy,
  type NetworkPolicyApi,
} from '../../src/kube/network-policy';
import { buildRunJob, buildSetupTestJob } from '../../src/kube/job-spec';

const conflict = Object.assign(new Error('exists'), { code: 409 });

function fakeApi(create: () => Promise<unknown> = async () => ({})) {
  const calls: string[] = [];
  const api = {
    createNamespacedNetworkPolicy: vi.fn(async () => {
      calls.push('create');
      return create();
    }),
    replaceNamespacedNetworkPolicy: vi.fn(async () => {
      calls.push('replace');
      return {};
    }),
  };
  return { api: api as unknown as NetworkPolicyApi, raw: api, calls };
}

const cfg = {
  KUBE_MODE: 'incluster' as const,
  KUBECONFIG: undefined,
  RUNS_NAMESPACE: 'agentdesk-runs',
  RUN_NETWORK_POLICY: 'managed' as const,
  RUN_EGRESS_ALLOW_CIDRS: [] as string[],
  RUN_CREDENTIAL_BROKER: 'off' as const,
  BROKER_POD_SELECTOR: undefined,
  BROKER_PROXY_PORT: 3128,
  BROKER_HEALTH_PORT: 3129,
};

describe('buildRunNetworkPolicy', () => {
  const policy = buildRunNetworkPolicy({ allowCidrs: [] });

  it('lets nothing connect in and fences egress', () => {
    expect(policy.metadata?.name).toBe(RUN_NETWORK_POLICY_NAME);
    expect(policy.spec?.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(policy.spec?.ingress).toEqual([]);
  });

  it('blocks private, link-local and loopback ranges, including the cloud metadata endpoint', () => {
    const v4 = policy.spec?.egress?.flatMap((r) => r.to ?? []).find((p) => p.ipBlock?.cidr === '0.0.0.0/0');
    expect(v4?.ipBlock?.except).toEqual(expect.arrayContaining(['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16']));
    expect(v4?.ipBlock?.except).toEqual(expect.arrayContaining(['169.254.0.0/16', '127.0.0.0/8', '100.64.0.0/10']));
    const v6 = policy.spec?.egress?.flatMap((r) => r.to ?? []).find((p) => p.ipBlock?.cidr === '::/0');
    expect(v6?.ipBlock?.except).toEqual(
      expect.arrayContaining(['fc00::/7', 'fe80::/10', '::ffff:0:0/96', '64:ff9b::/96']),
    );
    expect(v4?.ipBlock?.except).toContain('168.63.129.16/32');
  });

  it('allows cluster DNS on port 53 only', () => {
    const dns = policy.spec?.egress?.[0];
    expect(dns?.to?.[0]?.podSelector?.matchLabels).toEqual({ 'k8s-app': 'kube-dns' });
    expect(dns?.ports).toEqual([
      { protocol: 'UDP', port: 53 },
      { protocol: 'TCP', port: 53 },
    ]);
  });

  it('adds one rule for the operator CIDRs only when there are some', () => {
    expect(policy.spec?.egress).toHaveLength(2);
    const extra = buildRunNetworkPolicy({ allowCidrs: ['10.1.2.0/24'] }).spec?.egress;
    expect(extra).toHaveLength(3);
    expect(extra?.[2]?.to).toEqual([{ ipBlock: { cidr: '10.1.2.0/24' } }]);
  });

  it('selects both run pods and setup-test pods', () => {
    const selector = policy.spec?.podSelector?.matchLabels ?? {};
    const pod = { cpuRequest: '1', cpuLimit: '1', memoryRequest: '1Gi', memoryLimit: '1Gi' };
    const sized = { ...pod, ephemeralStorageLimit: '1Gi', workspaceSizeLimit: '1Gi' };
    const id = '00000000-0000-4000-8000-000000000001';
    const run = buildRunJob({
      runId: id,
      orgId: id,
      projectId: id,
      image: 'i',
      prompt: 'p',
      checkoutRef: 'main',
      credentialEnvKeys: [],
      gitUsername: 'x',
      gitHost: 'h',
      cliTokenEnvName: 'GH_TOKEN',
      maxTurns: null,
      agentEnv: [],
      deadlineSeconds: 60,
      resume: false,
      botName: 'b',
      botEmail: 'e',
      author: { name: 'a', email: 'e', authorizedBy: 'a' },
      setupTimeoutSeconds: 60,
      setupScript: null,
      pod: sized,
    });
    const test = buildSetupTestJob({
      setupTestId: id,
      orgId: id,
      projectId: id,
      image: 'i',
      checkoutRef: 'main',
      script: '',
      setupTimeoutSeconds: 60,
      botName: 'b',
      botEmail: 'e',
      gitUsername: 'x',
      gitHost: 'h',
      cliTokenEnvName: 'GH_TOKEN',
      pod: sized,
    });
    for (const job of [run, test]) {
      const labels = job.spec?.template.metadata?.labels ?? {};
      for (const [k, v] of Object.entries(selector)) expect(labels[k]).toBe(v);
    }
  });

  it('lists the metadata range in the IPv4 block-list', () => {
    expect(RUN_EGRESS_BLOCKED_IPV4).toContain('169.254.0.0/16');
  });
});

describe('ensureRunNetworkPolicy', () => {
  const policy = buildRunNetworkPolicy({ allowCidrs: [] });

  it('creates the policy in the runs namespace', async () => {
    const f = fakeApi();
    await ensureRunNetworkPolicy(f.api, 'agentdesk-runs', policy);
    expect(f.calls).toEqual(['create']);
    expect(f.raw.createNamespacedNetworkPolicy).toHaveBeenCalledWith({ namespace: 'agentdesk-runs', body: policy });
  });

  it('replaces an existing one so a changed allow-list takes effect', async () => {
    const f = fakeApi(() => Promise.reject(conflict));
    await ensureRunNetworkPolicy(f.api, 'agentdesk-runs', policy);
    expect(f.calls).toEqual(['create', 'replace']);
    expect(f.raw.replaceNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: RUN_NETWORK_POLICY_NAME,
      namespace: 'agentdesk-runs',
      body: policy,
    });
  });

  it('passes any other error on, so the worker does not start unfenced', async () => {
    const forbidden = Object.assign(new Error('forbidden'), { code: 403 });
    const f = fakeApi(() => Promise.reject(forbidden));
    await expect(ensureRunNetworkPolicy(f.api, 'agentdesk-runs', policy)).rejects.toBe(forbidden);
    expect(f.calls).toEqual(['create']);
  });
});

describe('applyRunNetworkPolicy', () => {
  it('applies the policy with the configured CIDRs when managed on a real cluster', async () => {
    const f = fakeApi();
    await expect(applyRunNetworkPolicy({ ...cfg, RUN_EGRESS_ALLOW_CIDRS: ['10.9.0.0/16'] }, f.api)).resolves.toBe(
      'applied',
    );
    expect(f.raw.createNamespacedNetworkPolicy).toHaveBeenCalledWith({
      namespace: 'agentdesk-runs',
      body: buildRunNetworkPolicy({ allowCidrs: ['10.9.0.0/16'] }),
    });
  });

  it('skips the fake cluster and a policy the operator ships or turned off', async () => {
    const f = fakeApi();
    await expect(applyRunNetworkPolicy({ ...cfg, KUBE_MODE: 'fake' }, f.api)).resolves.toBe('skipped');
    await expect(applyRunNetworkPolicy({ ...cfg, RUN_NETWORK_POLICY: 'external' }, f.api)).resolves.toBe('skipped');
    await expect(applyRunNetworkPolicy({ ...cfg, RUN_NETWORK_POLICY: 'off' }, f.api)).resolves.toBe('skipped');
    expect(f.calls).toEqual([]);
  });
});

const broker = {
  namespace: 'agentdesk-broker',
  labels: { 'app.kubernetes.io/name': 'credential-broker' },
  proxyPort: 3128,
};

describe('buildRunNetworkPolicy broker egress', () => {
  it("the only in-cluster destinations are DNS and the broker's proxy port", () => {
    const egress = buildRunNetworkPolicy({ allowCidrs: [], broker }).spec?.egress ?? [];
    const inCluster = egress.filter((r) => r.to?.some((p) => p.ipBlock === undefined));
    expect(inCluster.map((r) => ({ to: r.to, ports: r.ports }))).toEqual([
      {
        to: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'kube-system' } },
            podSelector: { matchLabels: { 'k8s-app': 'kube-dns' } },
          },
        ],
        ports: [
          { protocol: 'UDP', port: 53 },
          { protocol: 'TCP', port: 53 },
        ],
      },
      {
        to: [
          {
            namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'agentdesk-broker' } },
            podSelector: { matchLabels: { 'app.kubernetes.io/name': 'credential-broker' } },
          },
        ],
        ports: [{ protocol: 'TCP', port: 3128 }],
      },
    ]);
    const cidrs = egress.flatMap((r) => r.to ?? []).flatMap((p) => (p.ipBlock ? [p.ipBlock.cidr] : []));
    expect(cidrs).toEqual(['0.0.0.0/0', '::/0']);
  });

  it('adds one rule to the broker pods on the proxy port only', () => {
    const base = buildRunNetworkPolicy({ allowCidrs: [] }).spec?.egress ?? [];
    const withBroker = buildRunNetworkPolicy({ allowCidrs: [], broker }).spec?.egress ?? [];
    expect(withBroker).toHaveLength(base.length + 1);
    expect(withBroker).toContainEqual({
      to: [
        {
          namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'agentdesk-broker' } },
          podSelector: { matchLabels: { 'app.kubernetes.io/name': 'credential-broker' } },
        },
      ],
      ports: [{ protocol: 'TCP', port: 3128 }],
    });
  });
});

describe('buildBrokerNetworkPolicy', () => {
  const policy = buildBrokerNetworkPolicy({
    namespace: 'agentdesk-broker',
    labels: broker.labels,
    runsNamespace: 'agentdesk-runs',
    proxyPort: 3128,
    healthPort: 3129,
  });

  it('selects only the broker pods and types exactly Ingress', () => {
    expect(policy.metadata?.name).toBe(BROKER_NETWORK_POLICY_NAME);
    expect(policy.metadata?.name).toBe('agentdesk-broker');
    expect(policy.metadata?.namespace).toBe('agentdesk-broker');
    expect(policy.spec?.podSelector).toEqual({ matchLabels: broker.labels });
    expect(policy.spec?.policyTypes).toEqual(['Ingress']);
  });

  it('lets one AND peer (runs namespace and sandbox pods) reach the proxy port', () => {
    const rule = policy.spec?.ingress?.find((r) => r.ports?.some((p) => p.port === 3128));
    expect(rule?.ports).toEqual([{ protocol: 'TCP', port: 3128 }]);
    expect(rule?._from).toEqual([
      {
        namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'agentdesk-runs' } },
        podSelector: { matchLabels: { 'app.kubernetes.io/managed-by': 'agentdesk' } },
      },
    ]);
  });

  it('leaves the health port open to any source', () => {
    const rule = policy.spec?.ingress?.find((r) => r.ports?.some((p) => p.port === 3129));
    expect(rule?.ports).toEqual([{ protocol: 'TCP', port: 3129 }]);
    expect(rule?._from).toBeUndefined();
    expect(policy.spec?.ingress).toHaveLength(2);
  });
});

describe('ensureRunNetworkPolicy name', () => {
  it('replaces by the policy own name', async () => {
    const p = buildBrokerNetworkPolicy({
      namespace: 'agentdesk-broker',
      labels: broker.labels,
      runsNamespace: 'agentdesk-runs',
      proxyPort: 3128,
      healthPort: 3129,
    });
    const f = fakeApi(() => Promise.reject(conflict));
    await ensureRunNetworkPolicy(f.api, 'agentdesk-broker', p);
    expect(f.raw.replaceNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: 'agentdesk-broker',
      namespace: 'agentdesk-broker',
      body: p,
    });
  });
});

describe('applyRunNetworkPolicy with the broker', () => {
  const brokerCfg = {
    ...cfg,
    RUN_CREDENTIAL_BROKER: 'on' as const,
    BROKER_POD_SELECTOR: { namespace: 'agentdesk-broker', labels: broker.labels },
    BROKER_PROXY_PORT: 3128,
    BROKER_HEALTH_PORT: 3129,
  };

  it('creates both policies under managed, the broker one in the broker namespace', async () => {
    const f = fakeApi();
    await expect(applyRunNetworkPolicy(brokerCfg, f.api)).resolves.toBe('applied');
    const bodies = f.raw.createNamespacedNetworkPolicy.mock.calls.map(
      (c) => c as unknown as [{ namespace: string; body: { metadata: { name: string } } }],
    );
    expect(bodies.map(([a]) => [a.namespace, a.body.metadata.name])).toEqual([
      ['agentdesk-runs', 'agentdesk-run-pods'],
      ['agentdesk-broker', 'agentdesk-broker'],
    ]);
    const run = bodies[0]?.[0].body as unknown as V1NetworkPolicy;
    expect(run.spec?.egress?.some((r) => r.ports?.some((p) => p.port === 3128))).toBe(true);
  });

  it('applies neither under external or the fake cluster', async () => {
    const f = fakeApi();
    await applyRunNetworkPolicy({ ...brokerCfg, RUN_NETWORK_POLICY: 'external' }, f.api);
    await applyRunNetworkPolicy({ ...brokerCfg, KUBE_MODE: 'fake' }, f.api);
    expect(f.calls).toEqual([]);
  });

  it('passes on an apply error of the broker policy', async () => {
    const forbidden = Object.assign(new Error('forbidden'), { code: 403 });
    let n = 0;
    const f = fakeApi(() => (++n === 2 ? Promise.reject(forbidden) : Promise.resolve({})));
    await expect(applyRunNetworkPolicy(brokerCfg, f.api)).rejects.toBe(forbidden);
  });

  it('passes on an apply error of the run policy', async () => {
    const forbidden = Object.assign(new Error('forbidden'), { code: 403 });
    const f = fakeApi(() => Promise.reject(forbidden));
    await expect(applyRunNetworkPolicy(brokerCfg, f.api)).rejects.toBe(forbidden);
  });

  it('keeps the broker policy out with the broker off', async () => {
    const f = fakeApi();
    await applyRunNetworkPolicy({ ...brokerCfg, RUN_CREDENTIAL_BROKER: 'off' }, f.api);
    expect(f.calls).toEqual(['create']);
  });
});
