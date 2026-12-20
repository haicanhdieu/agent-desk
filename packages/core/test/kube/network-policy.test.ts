import { describe, expect, it, vi } from 'vitest';
import {
  RUN_EGRESS_BLOCKED_IPV4,
  RUN_NETWORK_POLICY_NAME,
  applyRunNetworkPolicy,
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
      pluginMarketplaces: {},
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
      pluginMarketplaces: {},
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
