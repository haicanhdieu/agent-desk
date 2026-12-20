import { readFileSync } from 'node:fs';
import type { Config } from './config';

/** The TLS part of a Temporal connection, in the shape `@temporalio/client` and `@temporalio/worker` both take. */
export interface TemporalTlsOptions {
  serverRootCACertificate?: Buffer;
  clientCertPair?: { crt: Buffer; key: Buffer };
  serverNameOverride?: string;
}

/** What every Temporal connection of the api and the worker is opened with (ADR 0113). */
export interface TemporalConnectionOptions {
  address: string;
  tls?: TemporalTlsOptions | true;
  apiKey?: string;
}

type TemporalConfig = Pick<
  Config,
  | 'TEMPORAL_ADDRESS'
  | 'TEMPORAL_TLS'
  | 'TEMPORAL_TLS_CA_FILE'
  | 'TEMPORAL_TLS_CERT_FILE'
  | 'TEMPORAL_TLS_KEY_FILE'
  | 'TEMPORAL_TLS_SERVER_NAME'
  | 'TEMPORAL_API_KEY'
>;

/**
 * The connection options from config: TLS when any TLS key or an API key is set (an API key never travels in clear),
 * a client certificate for mTLS, the API key as given. The files are read once here; a missing file throws, so a
 * process with a broken mount never falls back to a plain connection.
 */
export function temporalConnectionOptions(
  cfg: TemporalConfig,
  read: (path: string) => Buffer = (path) => readFileSync(path),
): TemporalConnectionOptions {
  const tls: TemporalTlsOptions = {
    ...(cfg.TEMPORAL_TLS_CA_FILE !== undefined ? { serverRootCACertificate: read(cfg.TEMPORAL_TLS_CA_FILE) } : {}),
    ...(cfg.TEMPORAL_TLS_CERT_FILE !== undefined && cfg.TEMPORAL_TLS_KEY_FILE !== undefined
      ? { clientCertPair: { crt: read(cfg.TEMPORAL_TLS_CERT_FILE), key: read(cfg.TEMPORAL_TLS_KEY_FILE) } }
      : {}),
    ...(cfg.TEMPORAL_TLS_SERVER_NAME !== undefined ? { serverNameOverride: cfg.TEMPORAL_TLS_SERVER_NAME } : {}),
  };
  const useTls = cfg.TEMPORAL_TLS || cfg.TEMPORAL_API_KEY !== undefined || Object.keys(tls).length > 0;
  return {
    address: cfg.TEMPORAL_ADDRESS,
    ...(useTls ? { tls: Object.keys(tls).length > 0 ? tls : true } : {}),
    ...(cfg.TEMPORAL_API_KEY !== undefined ? { apiKey: cfg.TEMPORAL_API_KEY } : {}),
  };
}
