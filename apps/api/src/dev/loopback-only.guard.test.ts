import { describe, expect, it } from 'vitest';
import { isLoopbackAddress } from './loopback-only.guard';

describe('isLoopbackAddress', () => {
  it.each(['127.0.0.1', '127.1.2.3', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::FFFF:127.0.0.1'])(
    '%s is this machine',
    (a) => expect(isLoopbackAddress(a)).toBe(true),
  );
  it.each([
    undefined,
    '',
    '0.0.0.0',
    '10.0.0.1',
    '192.168.1.2',
    '::ffff:10.0.0.1',
    'fe80::1',
    '::',
    '128.0.0.1',
    '127.0.0',
  ])('%s is not', (a) => expect(isLoopbackAddress(a)).toBe(false));
});
