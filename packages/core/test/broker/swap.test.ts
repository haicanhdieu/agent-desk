import { describe, expect, it } from 'vitest';
import { swapIntoSlot, type CompiledSwapRoute } from '../../src/broker';
import { dropPlaceholders } from '../../src/broker/swap';

const PH = 'agentdesk-placeholder-aaaa';
const VALUE = 'real-secret-value';
const values = { 'code:token': VALUE };
const placeholders = { 'code:token': PH };

function routeOf(attach: CompiledSwapRoute['attach']): CompiledSwapRoute {
  return { index: 0, credentialKey: 'code:token', hosts: ['h.example.test'], methods: [], paths: ['/'], attach };
}
const url = (q = '') => new URL(`https://h.example.test/p${q}`);
const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

describe('swapIntoSlot header', () => {
  const route = routeOf({ kind: 'header', name: 'authorization', prefix: 'Bearer ' });

  it('replaces the placeholder in the named header, keeping the prefix', () => {
    const out = swapIntoSlot(route, { headers: { authorization: `Bearer ${PH}` }, url: url() }, values, placeholders);
    expect(out.headers['authorization']).toBe(`Bearer ${VALUE}`);
    expect(out.swapped).toEqual(['code:token']);
  });

  it('finds the header whatever its case and does not mutate the input', () => {
    const headers = { Authorization: `Bearer ${PH}` };
    const out = swapIntoSlot(route, { headers, url: url() }, values, placeholders);
    expect(out.headers['Authorization']).toBe(`Bearer ${VALUE}`);
    expect(headers.Authorization).toBe(`Bearer ${PH}`);
  });

  it('works without a prefix', () => {
    const r = routeOf({ kind: 'header', name: 'x-api-key' });
    const out = swapIntoSlot(r, { headers: { 'x-api-key': PH }, url: url() }, values, placeholders);
    expect(out.headers['x-api-key']).toBe(VALUE);
  });

  it('leaves a slot with extra text around the placeholder as sent', () => {
    for (const sent of [`Bearer ${PH}x`, `Bearer x${PH}`, `Bearer ${PH} `, `${PH}`, `bearer ${PH}`]) {
      const out = swapIntoSlot(route, { headers: { authorization: sent }, url: url() }, values, placeholders);
      expect(out.headers['authorization']).toBe(sent);
      expect(out.swapped).toEqual([]);
    }
  });

  it('leaves a repeated header (array) as sent', () => {
    const sent = [`Bearer ${PH}`, 'x'];
    const out = swapIntoSlot(route, { headers: { authorization: sent }, url: url() }, values, placeholders);
    expect(out.headers['authorization']).toEqual(sent);
    expect(out.swapped).toEqual([]);
  });

  it('does not touch the placeholder in another header, a query parameter or the path', () => {
    const u = url(`?token=${PH}`);
    const out = swapIntoSlot(
      route,
      { headers: { 'x-other': PH, authorization: 'Bearer none' }, url: u },
      values,
      placeholders,
    );
    expect(out.headers['x-other']).toBe(PH);
    expect(out.url.toString()).toBe(u.toString());
    expect(out.swapped).toEqual([]);
  });

  it('leaves the request as sent when the grant holds no value or no placeholder for the route', () => {
    const sent = { authorization: `Bearer ${PH}` };
    expect(swapIntoSlot(route, { headers: sent, url: url() }, {}, placeholders).headers['authorization']).toBe(
      sent.authorization,
    );
    expect(swapIntoSlot(route, { headers: sent, url: url() }, values, {}).headers['authorization']).toBe(
      sent.authorization,
    );
  });

  it('never writes a value with a line break into a header', () => {
    const out = swapIntoSlot(
      route,
      { headers: { authorization: `Bearer ${PH}` }, url: url() },
      { 'code:token': 'a\r\nx: y' },
      placeholders,
    );
    expect(out.headers['authorization']).toBe(`Bearer ${PH}`);
    expect(out.swapped).toEqual([]);
  });
});

describe('swapIntoSlot basic', () => {
  it('puts the value in the password and uses the route user name', () => {
    const route = routeOf({ kind: 'basic', username: 'x-token' });
    const out = swapIntoSlot(
      route,
      { headers: { authorization: basic('whoever', PH) }, url: url() },
      values,
      placeholders,
    );
    expect(out.headers['authorization']).toBe(basic('x-token', VALUE));
    expect(out.swapped).toEqual(['code:token']);
  });

  it('keeps the user name as sent when the route has none', () => {
    const route = routeOf({ kind: 'basic' });
    const out = swapIntoSlot(route, { headers: { Authorization: basic('bob', PH) }, url: url() }, values, placeholders);
    expect(out.headers['Authorization']).toBe(basic('bob', VALUE));
  });

  it('leaves a password that is not exactly the placeholder as sent', () => {
    const route = routeOf({ kind: 'basic', username: 'u' });
    const sent = basic('u', `${PH}more`);
    const out = swapIntoSlot(route, { headers: { authorization: sent }, url: url() }, values, placeholders);
    expect(out.headers['authorization']).toBe(sent);
    expect(out.swapped).toEqual([]);
  });

  it('leaves a placeholder in the user name as sent', () => {
    const route = routeOf({ kind: 'basic' });
    const sent = basic(PH, 'pw');
    const out = swapIntoSlot(route, { headers: { authorization: sent }, url: url() }, values, placeholders);
    expect(out.headers['authorization']).toBe(sent);
  });

  it('leaves a non-Basic scheme as sent', () => {
    const route = routeOf({ kind: 'basic' });
    const out = swapIntoSlot(route, { headers: { authorization: `Bearer ${PH}` }, url: url() }, values, placeholders);
    expect(out.headers['authorization']).toBe(`Bearer ${PH}`);
  });
});

describe('swapIntoSlot query', () => {
  const route = routeOf({ kind: 'query', name: 'token' });

  it('replaces the named parameter only', () => {
    const out = swapIntoSlot(route, { headers: {}, url: url(`?a=${PH}&token=${PH}`) }, values, placeholders);
    expect(out.url.searchParams.get('token')).toBe(VALUE);
    expect(out.url.searchParams.get('a')).toBe(PH);
    expect(out.swapped).toEqual(['code:token']);
  });

  it('encodes the value', () => {
    const out = swapIntoSlot(
      route,
      { headers: {}, url: url(`?token=${PH}`) },
      { 'code:token': 'a b&c=d' },
      placeholders,
    );
    expect(out.url.searchParams.get('token')).toBe('a b&c=d');
    expect([...out.url.searchParams.keys()]).toEqual(['token']);
  });

  it('leaves the parameter as sent when it holds more than the placeholder', () => {
    const u = url(`?token=${PH}x`);
    const out = swapIntoSlot(route, { headers: {}, url: u }, values, placeholders);
    expect(out.url.toString()).toBe(u.toString());
    expect(out.swapped).toEqual([]);
  });

  it('does not touch the input URL', () => {
    const u = url(`?token=${PH}`);
    swapIntoSlot(route, { headers: {}, url: u }, values, placeholders);
    expect(u.searchParams.get('token')).toBe(PH);
  });
});

describe('dropPlaceholders', () => {
  it('removes raw and Basic header holders and query pairs, and keeps every other byte', () => {
    const basicValue = `Basic ${Buffer.from(`u:${PH}`).toString('base64')}`;
    const out = dropPlaceholders(
      {
        headers: { authorization: basicValue, 'x-ph': `Bearer ${PH}`, 'x-own': 'mine', 'x-list': ['a', PH] },
        path: `/a//b/../c?k=${PH}&keep=%2f1&enc=${encodeURIComponent(PH)}`,
      },
      [PH],
    );
    expect(out.headers).toEqual({ 'x-own': 'mine' });
    expect(out.path).toBe('/a//b/../c?keep=%2f1');
  });

  it('drops the question mark when no pair is left', () => {
    expect(dropPlaceholders({ headers: {}, path: `/x?k=${PH}` }, [PH]).path).toBe('/x');
  });

  it('drops a pair that holds an encoded placeholder even when another escape in it is malformed', () => {
    const enc = encodeURIComponent(PH).replace('-', '%2D');
    expect(dropPlaceholders({ headers: {}, path: `/x?bad=%zz${enc}&keep=1` }, [PH]).path).toBe('/x?keep=1');
  });
});
