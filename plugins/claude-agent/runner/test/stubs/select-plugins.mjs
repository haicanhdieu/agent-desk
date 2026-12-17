// Test stub for the runner's select-plugins.mjs: logs argv and prints env STUB_SELECTION (the tab-separated lines the
// real helper would print for the repo's settings file).
import { appendFileSync } from 'node:fs';

appendFileSync(process.env.STUB_LOG, `${JSON.stringify({ cmd: 'select-plugins', argv: process.argv.slice(2) })}\n`);
process.stdout.write(process.env.STUB_SELECTION ?? '');
