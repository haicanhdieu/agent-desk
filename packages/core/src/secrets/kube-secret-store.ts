import type { CoreV1Api } from '@kubernetes/client-node';
import { assertSecretName, type SecretStore } from './secret-store';

/** The slice of CoreV1Api used here (object-parameter style of @kubernetes/client-node v2). */
export type SecretsApi = Pick<
  CoreV1Api,
  'createNamespacedSecret' | 'replaceNamespacedSecret' | 'readNamespacedSecret' | 'deleteNamespacedSecret'
>;

export const SECRET_LABELS = {
  'app.kubernetes.io/managed-by': 'agentdesk',
  'agentdesk/kind': 'credential',
} as const;

function statusOf(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  if ('code' in err && typeof err.code === 'number') return err.code;
  if ('statusCode' in err && typeof err.statusCode === 'number') return err.statusCode;
  return undefined;
}

const decode = (data: Record<string, string> | undefined): Record<string, string> =>
  Object.fromEntries(Object.entries(data ?? {}).map(([k, v]) => [k, Buffer.from(v, 'base64').toString('utf8')]));

/** Credentials as Kubernetes Secrets in the app namespace (create-or-replace). */
export class KubeSecretStore implements SecretStore {
  constructor(
    private readonly api: SecretsApi,
    private readonly namespace: string,
  ) {}

  private body(name: string, data: Record<string, string>) {
    return {
      metadata: { name, namespace: this.namespace, labels: { ...SECRET_LABELS } },
      type: 'Opaque',
      stringData: data,
    };
  }

  private async read(name: string) {
    assertSecretName(name);
    try {
      return await this.api.readNamespacedSecret({ name, namespace: this.namespace });
    } catch (err) {
      if (statusOf(err) === 404) return null;
      throw err;
    }
  }

  async put(name: string, data: Record<string, string>): Promise<void> {
    assertSecretName(name);
    const body = this.body(name, data);
    try {
      await this.api.createNamespacedSecret({ namespace: this.namespace, body });
    } catch (err) {
      if (statusOf(err) !== 409) throw err;
      await this.api.replaceNamespacedSecret({ name, namespace: this.namespace, body });
    }
  }

  async get(name: string): Promise<Record<string, string> | null> {
    const secret = await this.read(name);
    return secret === null ? null : decode(secret.data);
  }

  async getVersioned(name: string): Promise<{ data: Record<string, string>; version: string } | null> {
    const secret = await this.read(name);
    if (secret === null) return null;
    const version = secret.metadata?.resourceVersion;
    if (version === undefined) throw new Error('secret has no resourceVersion');
    return { data: decode(secret.data), version };
  }

  async replaceIfVersion(
    name: string,
    data: Record<string, string>,
    version: string,
  ): Promise<'replaced' | 'conflict'> {
    assertSecretName(name);
    const body = this.body(name, data);
    try {
      await this.api.replaceNamespacedSecret({
        name,
        namespace: this.namespace,
        body: { ...body, metadata: { ...body.metadata, resourceVersion: version } },
      });
      return 'replaced';
    } catch (err) {
      const status = statusOf(err);
      if (status === 409 || status === 404) return 'conflict';
      throw err;
    }
  }

  async delete(name: string): Promise<void> {
    assertSecretName(name);
    try {
      await this.api.deleteNamespacedSecret({ name, namespace: this.namespace });
    } catch (err) {
      if (statusOf(err) !== 404) throw err;
    }
  }
}
