// Minimal types for the one `pg` call the local e2e specs make (the package ships none; @types/pg is not approved).
declare module 'pg' {
  export class Client {
    constructor(config: { connectionString: string });
    connect(): Promise<void>;
    query(sql: string, values: readonly unknown[]): Promise<{ command: string; rowCount: number | null }>;
    end(): Promise<void>;
  }
  const pg: { Client: typeof Client };
  export default pg;
}
