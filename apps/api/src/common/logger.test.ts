import { describe, expect, it } from 'vitest';
import { createLogger } from './logger';

describe('createLogger redaction', () => {
  it('redacts the setup code, the authorization and cookie headers and set-cookie', () => {
    const lines: string[] = [];
    const logger = createLogger('info', { write: (line: string) => void lines.push(line) });
    logger.info({
      req: { headers: { 'x-setup-code': 'secret-code', authorization: 'Bearer abc', cookie: 'sid=1', accept: 'json' } },
      res: { headers: { 'set-cookie': 'sid=2' } },
    });
    const entry = JSON.parse(lines[0] ?? '{}') as {
      req: { headers: Record<string, string> };
      res: { headers: Record<string, string> };
    };
    expect(entry.req.headers).toEqual({
      'x-setup-code': '[redacted]',
      authorization: '[redacted]',
      cookie: '[redacted]',
      accept: 'json',
    });
    expect(entry.res.headers['set-cookie']).toBe('[redacted]');
    expect(lines.join('')).not.toContain('secret-code');
  });
});
