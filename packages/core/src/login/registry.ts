import { CONTRACT_VERSION, type LoginPackage } from '@agentdesk/plugin-sdk';

const major = (v: string): string => v.split('.')[0] ?? '';

/** The login plugin packages the host knows, by id. */
export class LoginRegistry {
  private readonly byId = new Map<string, LoginPackage>();

  constructor(packages: readonly LoginPackage[]) {
    for (const pkg of packages) {
      const { id, contractVersion } = pkg.manifest;
      if (major(contractVersion) !== major(CONTRACT_VERSION)) {
        throw new Error(
          `login plugin ${id}: unsupported contract version ${contractVersion} (supported ${CONTRACT_VERSION})`,
        );
      }
      if (this.byId.has(id)) throw new Error(`duplicate login plugin id ${id}`);
      this.byId.set(id, pkg);
    }
  }

  get(id: string): LoginPackage | undefined {
    return this.byId.get(id);
  }

  list(): readonly LoginPackage[] {
    return [...this.byId.values()];
  }
}
