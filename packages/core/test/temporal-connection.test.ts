import { describe, expect, it } from 'vitest';
import { temporalConnectionOptions } from '../src/temporal-connection';

const plain = {
  TEMPORAL_ADDRESS: 'temporal:7233',
  TEMPORAL_TLS: false,
  TEMPORAL_TLS_CA_FILE: undefined,
  TEMPORAL_TLS_CERT_FILE: undefined,
  TEMPORAL_TLS_KEY_FILE: undefined,
  TEMPORAL_TLS_SERVER_NAME: undefined,
  TEMPORAL_API_KEY: undefined,
};
const files: Record<string, string> = { '/ca.pem': 'CA', '/crt.pem': 'CRT', '/key.pem': 'KEY' };
const read = (path: string): Buffer => {
  const v = files[path];
  if (v === undefined) throw new Error(`ENOENT ${path}`);
  return Buffer.from(v);
};

describe('temporalConnectionOptions', () => {
  it('is the address alone when nothing is configured (dev)', () => {
    expect(temporalConnectionOptions(plain, read)).toEqual({ address: 'temporal:7233' });
  });

  it('turns on TLS with the system CAs', () => {
    expect(temporalConnectionOptions({ ...plain, TEMPORAL_TLS: true }, read)).toEqual({
      address: 'temporal:7233',
      tls: true,
    });
  });

  it('reads the CA, the client certificate pair and the server name for mTLS', () => {
    const o = temporalConnectionOptions(
      {
        ...plain,
        TEMPORAL_TLS_CA_FILE: '/ca.pem',
        TEMPORAL_TLS_CERT_FILE: '/crt.pem',
        TEMPORAL_TLS_KEY_FILE: '/key.pem',
        TEMPORAL_TLS_SERVER_NAME: 'temporal.internal',
      },
      read,
    );
    expect(o.tls).toEqual({
      serverRootCACertificate: Buffer.from('CA'),
      clientCertPair: { crt: Buffer.from('CRT'), key: Buffer.from('KEY') },
      serverNameOverride: 'temporal.internal',
    });
  });

  it('never sends an API key without TLS', () => {
    expect(temporalConnectionOptions({ ...plain, TEMPORAL_API_KEY: 'key-1' }, read)).toEqual({
      address: 'temporal:7233',
      tls: true,
      apiKey: 'key-1',
    });
  });

  it('throws on a missing file rather than falling back to a plain connection', () => {
    expect(() => temporalConnectionOptions({ ...plain, TEMPORAL_TLS_CA_FILE: '/missing.pem' }, read)).toThrow(/ENOENT/);
  });
});
