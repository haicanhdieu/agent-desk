import { KubeConfig, NetworkingV1Api, type V1NetworkPolicy } from '@kubernetes/client-node';
import type { Config } from '../config';
import { kubeStatusOf } from './gateway';

/** The one NetworkPolicy the worker keeps in RUNS_NAMESPACE (ADR 0107). */
export const RUN_NETWORK_POLICY_NAME = 'agentdesk-run-pods';

/** Run and setup-test pods both carry this label, and nothing else in RUNS_NAMESPACE does. */
const SANDBOX_POD_LABELS = { 'app.kubernetes.io/managed-by': 'agentdesk' } as const;

/**
 * IPv4 ranges a sandbox pod never reaches: private and shared address space (the cluster's pods, services and
 * nodes, Postgres, Temporal, the API), link-local (the cloud metadata endpoint), loopback, and reserved space.
 */
export const RUN_EGRESS_BLOCKED_IPV4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  // Azure's wire server (DHCP, metadata and agent traffic of the node), outside the private ranges.
  '168.63.129.16/32',
  '224.0.0.0/4',
  '240.0.0.0/4',
] as const;

/**
 * The IPv6 counterparts: unique-local, link-local, site-local, loopback, IPv4-mapped and NAT64 (both ways back into the
 * ranges above).
 */
export const RUN_EGRESS_BLOCKED_IPV6 = [
  '::1/128',
  '::ffff:0:0/96',
  '64:ff9b::/96',
  'fc00::/7',
  'fe80::/10',
  'fec0::/10',
] as const;

/**
 * The sandbox NetworkPolicy: nothing connects in; out, only cluster DNS, the public internet (model APIs, the code
 * host, package and plugin registries) and the operator's extra CIDRs. Pods run untrusted code (the agent, repo
 * scripts, setup scripts), so nothing inside the cluster or the cloud account is reachable from them.
 */
export function buildRunNetworkPolicy(o: { allowCidrs: readonly string[] }): V1NetworkPolicy {
  return {
    apiVersion: 'networking.k8s.io/v1',
    kind: 'NetworkPolicy',
    metadata: { name: RUN_NETWORK_POLICY_NAME, labels: { ...SANDBOX_POD_LABELS } },
    spec: {
      podSelector: { matchLabels: { ...SANDBOX_POD_LABELS } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [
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
            { ipBlock: { cidr: '0.0.0.0/0', except: [...RUN_EGRESS_BLOCKED_IPV4] } },
            { ipBlock: { cidr: '::/0', except: [...RUN_EGRESS_BLOCKED_IPV6] } },
          ],
        },
        ...(o.allowCidrs.length > 0 ? [{ to: o.allowCidrs.map((cidr) => ({ ipBlock: { cidr } })) }] : []),
      ],
    },
  };
}

export type NetworkPolicyApi = Pick<
  NetworkingV1Api,
  'createNamespacedNetworkPolicy' | 'replaceNamespacedNetworkPolicy'
>;

/** Creates the policy, or replaces one of the same name so a changed allow-list or block-list takes effect at start. */
export async function ensureRunNetworkPolicy(
  api: NetworkPolicyApi,
  namespace: string,
  policy: V1NetworkPolicy,
): Promise<void> {
  try {
    await api.createNamespacedNetworkPolicy({ namespace, body: policy });
  } catch (err) {
    if (kubeStatusOf(err) !== 409) throw err;
    await api.replaceNamespacedNetworkPolicy({ name: RUN_NETWORK_POLICY_NAME, namespace, body: policy });
  }
}

/**
 * What the worker does at start: with `RUN_NETWORK_POLICY=managed` on a real cluster, keep the sandbox policy in
 * RUNS_NAMESPACE. A failure (most often missing RBAC on networkpolicies) stops the worker, so no run starts unfenced.
 * Returns what it did, for the start-up log.
 */
export async function applyRunNetworkPolicy(
  cfg: Pick<Config, 'KUBE_MODE' | 'KUBECONFIG' | 'RUNS_NAMESPACE' | 'RUN_NETWORK_POLICY' | 'RUN_EGRESS_ALLOW_CIDRS'>,
  api?: NetworkPolicyApi,
): Promise<'applied' | 'skipped'> {
  if (cfg.KUBE_MODE === 'fake' || cfg.RUN_NETWORK_POLICY !== 'managed') return 'skipped';
  const policy = buildRunNetworkPolicy({ allowCidrs: cfg.RUN_EGRESS_ALLOW_CIDRS });
  await ensureRunNetworkPolicy(api ?? networkingApi(cfg.KUBE_MODE, cfg.KUBECONFIG), cfg.RUNS_NAMESPACE, policy);
  return 'applied';
}

function networkingApi(mode: 'kubeconfig' | 'incluster', kubeconfig?: string): NetworkPolicyApi {
  const kc = new KubeConfig();
  if (mode === 'incluster') kc.loadFromCluster();
  else if (kubeconfig) kc.loadFromFile(kubeconfig);
  else kc.loadFromDefault();
  return kc.makeApiClient(NetworkingV1Api);
}
