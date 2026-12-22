import { describe, expect, it } from 'vitest';
import { checkBrokerHealth, type BrokerHealthDeps } from '../src/activities/broker-health.activity';

const URL_OK = 'http://broker.internal:9091/healthz';

function deps(over: Partial<BrokerHealthDeps> & { fetch: BrokerHealthDeps['fetch'] }): BrokerHealthDeps {
  return { config: { RUN_CREDENTIAL_BROKER: 'on', BROKER_HEALTH_URL: URL_OK }, ...over };
}

describe('checkBrokerHealth', () => {
  it('reports healthy when the broker answers 200 on its health URL', async () => {
    const asked: string[] = [];
    const result = await checkBrokerHealth(
      deps({
        fetch: async (url) => {
          asked.push(String(url));
          return new Response('ok', { status: 200 });
        },
      }),
    );
    expect(result).toEqual({ healthy: true });
    expect(asked).toEqual([URL_OK]);
  });

  it('reports unhealthy when the broker answers 500', async () => {
    const result = await checkBrokerHealth(deps({ fetch: async () => new Response('no', { status: 500 }) }));
    expect(result).toEqual({ healthy: false });
  });

  it('reports unhealthy when the connection fails', async () => {
    const result = await checkBrokerHealth(
      deps({
        fetch: async () => {
          throw new TypeError('fetch failed');
        },
      }),
    );
    expect(result).toEqual({ healthy: false });
  });

  it('reports unhealthy when the broker does not answer within the timeout', async () => {
    const result = await checkBrokerHealth(
      deps({
        timeoutMs: 20,
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      }),
    );
    expect(result).toEqual({ healthy: false });
  });

  it('is always healthy and asks nothing when the broker is off', async () => {
    let asked = 0;
    const result = await checkBrokerHealth({
      config: { RUN_CREDENTIAL_BROKER: 'off', BROKER_HEALTH_URL: URL_OK },
      fetch: async () => {
        asked += 1;
        return new Response('no', { status: 500 });
      },
    });
    expect(result).toEqual({ healthy: true });
    expect(asked).toBe(0);
  });

  it('leaves a broker with no health URL to the start check that names the missing setting', async () => {
    const result = await checkBrokerHealth({
      config: { RUN_CREDENTIAL_BROKER: 'on' },
      fetch: async () => new Response('no', { status: 500 }),
    });
    expect(result).toEqual({ healthy: true });
  });
});
