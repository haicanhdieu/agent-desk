import { CONTRACT_VERSION, type LoginPackage } from '@agentdesk/plugin-sdk';

const major = (v: string): string => v.split('.')[0] ?? '';

export interface LoginRegistryOptions {
  /** Dev login only: a plugin may then accept an http issuer. Ignored when `production` is true. */
  allowInsecureHttp?: boolean;
  production?: boolean;
}

/** The login plugin packages the host knows, by id. */
export class LoginRegistry {
  private readonly byId = new Map<string, LoginPackage>();

  constructor(packages: readonly LoginPackage[], opts: LoginRegistryOptions = {}) {
    const allowInsecureHttp = opts.allowInsecureHttp === true && opts.production !== true;
    for (const pkg of packages) {
      const { id, contractVersion } = pkg.manifest;
      if (major(contractVersion) !== major(CONTRACT_VERSION)) {
        throw new Error(
          `login plugin ${id}: unsupported contract version ${contractVersion} (supported ${CONTRACT_VERSION})`,
        );
      }
      if (this.byId.has(id)) throw new Error(`duplicate login plugin id ${id}`);
      // The flag is set here, by the host, and only when on: a plugin never decides it for itself.
      // The saved-config check (resolve, the save path) reads `config`, so the dev schema goes there too.
      this.byId.set(
        id,
        allowInsecureHttp
          ? {
              ...pkg,
              config: pkg.configFor?.(true) ?? pkg.config,
              create: (deps) => pkg.create({ ...deps, allowInsecureHttp }),
            }
          : pkg,
      );
    }
  }

  get(id: string): LoginPackage | undefined {
    return this.byId.get(id);
  }

  list(): readonly LoginPackage[] {
    return [...this.byId.values()];
  }
}
