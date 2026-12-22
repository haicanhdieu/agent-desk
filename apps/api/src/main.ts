// Tracing first: it registers the OTel provider before anything else loads (no-op unless configured).
import './tracing';
import 'reflect-metadata';
import { createApp } from './bootstrap';
import { systemClock } from '@agentdesk/core';
import { CONFIG, type Config } from './config/config.module';
import { devControls } from './dev/fake.controller';
import { startDevFakeHosts } from './dev/fake-hosts';

async function main(): Promise<void> {
  const app = await createApp();
  const config = app.get<Config>(CONFIG);
  await app.listen(config.PORT, config.HOST);
  // Dev only (a fake plugin, not production): the fake provider hosts over HTTPS, closed with the app.
  const hosts = await startDevFakeHosts({ config, store: devControls(config).store, clock: systemClock });
  if (hosts) {
    const closeHosts = (): void => void hosts.close();
    process.once('SIGTERM', closeHosts);
    process.once('SIGINT', closeHosts);
  }
}

main().catch((err: unknown) => {
  console.error('api: failed to start', err instanceof Error ? err.message : err);
  process.exit(1);
});
