import { isIP, BlockList } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { answerDns, createNameBook, isRefusedAddress, resolveChecked } from '../../src/gateway/dns';
import { RUN_EGRESS_BLOCKED_IPV4, RUN_EGRESS_BLOCKED_IPV6 } from '../../src/kube/network-policy';

const fake = new BlockList();
fake.addSubnet('198.18.0.0', 15, 'ipv4');

function query(name: string, type: number, id = 0x1234): Buffer {
  const labels = name.split('.').flatMap((l) => [Buffer.from([l.length]), Buffer.from(l, 'latin1')]);
  const head = Buffer.from([id >> 8, id & 255, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0]);
  return Buffer.concat([head, ...labels, Buffer.from([0, 0, type, 0, 1])]);
}

const addressOf = (answer: Buffer) => [...answer.subarray(answer.length - 4)].join('.');

describe('answerDns', () => {
  it('gives every name a made-up address with a short TTL', () => {
    const book = createNameBook();
    for (const name of ['Example.COM', 'other.test', 'localhost']) {
      const q = query(name, 1);
      const answer = answerDns(q, book);
      expect(answer.readUInt16BE(0)).toBe(0x1234);
      expect(answer.readUInt16BE(2) & 0x800f).toBe(0x8000);
      expect(answer.readUInt16BE(6)).toBe(1);
      expect(answer.readUInt32BE(q.length + 6)).toBe(5);
      const address = addressOf(answer);
      expect(fake.check(address, 'ipv4')).toBe(true);
      expect(book.nameOf(address)).toBe(name.toLowerCase());
      expect(addressOf(answerDns(q, book))).toBe(address);
    }
  });

  it('answers other record types empty', () => {
    const book = createNameBook();
    for (const type of [28, 15, 16, 65]) {
      const answer = answerDns(query('example.com', type), book);
      expect(answer.readUInt16BE(2) & 0x800f).toBe(0x8000);
      expect(answer.readUInt16BE(6)).toBe(0);
    }
  });

  it('gives no address to a name that is not a host name, and refuses a broken query', () => {
    const book = createNameBook();
    expect(answerDns(query('a b.test', 1), book).readUInt16BE(6)).toBe(0);
    const broken = answerDns(Buffer.from([0x12, 0x34, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 63, 1]), book);
    expect(broken.readUInt16BE(0)).toBe(0x1234);
    expect(broken.readUInt16BE(2) & 0x800f).toBe(0x8001);
    expect(answerDns(Buffer.from([1]), book).readUInt16BE(2) & 0x800f).toBe(0x8001);
  });
});

describe('createNameBook', () => {
  it('knows no address it did not give out, and drops the oldest when full', () => {
    const book = createNameBook();
    expect(book.nameOf('198.18.0.1')).toBeNull();
    expect(book.nameOf('10.0.0.1')).toBeNull();
    const first = book.addressFor('first.test');
    const second = book.addressFor('second.test');
    let last = '';
    for (let i = 0; i < 131_069; i++) last = book.addressFor(`n${i}.test`);
    expect(book.nameOf(first)).not.toBe('first.test');
    expect(book.nameOf(second)).toBe('second.test');
    expect(fake.check(last, 'ipv4')).toBe(true);
  });
});

/** First and last address of a CIDR. */
function edges(cidr: string): string[] {
  const [base = '', bits = ''] = cidr.split('/');
  const v6 = isIP(base) === 6;
  const size = v6 ? 16n : 8n;
  const groups = (text: string) => (text === '' ? [] : text.split(':').map((g) => parseInt(g, 16)));
  const [head = '', tail] = base.split('::');
  const parts = v6
    ? [
        ...groups(head),
        ...new Array<number>(8 - groups(head).length - groups(tail ?? '').length).fill(0),
        ...groups(tail ?? ''),
      ]
    : base.split('.').map(Number);
  const value = parts.reduce((sum, part) => (sum << size) + BigInt(part), 0n);
  const host = (1n << BigInt((v6 ? 128 : 32) - Number(bits))) - 1n;
  const text = (n: bigint) =>
    Array.from({ length: parts.length }, (_, i) => (n >> (size * BigInt(parts.length - 1 - i))) & ((1n << size) - 1n))
      .map((part) => part.toString(v6 ? 16 : 10))
      .join(v6 ? ':' : '.');
  return [text(value & ~host), text(value | host)];
}

describe('isRefusedAddress', () => {
  it.each(RUN_EGRESS_BLOCKED_IPV4)('refuses %s, also inside IPv6', (cidr) => {
    for (const v4 of edges(cidr)) {
      for (const address of [v4, `::ffff:${v4}`, `64:ff9b::${v4}`]) {
        expect([address, isRefusedAddress(address, '')]).toEqual([address, true]);
      }
    }
  });

  // The two IPv4-inside-IPv6 ranges are covered by the IPv4 rows above.
  it.each(RUN_EGRESS_BLOCKED_IPV6.filter((c) => c !== '::ffff:0:0/96' && c !== '64:ff9b::/96'))(
    'refuses %s',
    (cidr) => {
      for (const address of edges(cidr)) expect([address, isRefusedAddress(address, '')]).toEqual([address, true]);
    },
  );

  it('refuses the unspecified address, a zone address and what is no address', () => {
    for (const address of ['::', 'fe80::1%eth0', 'example.com', '']) {
      expect([address, isRefusedAddress(address, '')]).toEqual([address, true]);
    }
  });

  it('opens only the operator ranges, and a malformed one opens nothing', () => {
    const allow = '10.1.2.0/24, fd00::/8';
    for (const address of ['10.1.2.3', '::ffff:10.1.2.3', 'fd00::1']) {
      expect([address, isRefusedAddress(address, allow)]).toEqual([address, false]);
    }
    expect(isRefusedAddress('10.1.3.1', allow)).toBe(true);
    expect(isRefusedAddress('64:ff9b::10.1.2.3', allow)).toBe(true);
    for (const bad of ['10.0.0.0', '10.0.0.0/', '10.0.0.0/33', 'nonsense/8', 'fd00::/129']) {
      expect([bad, isRefusedAddress('10.0.0.1', bad)]).toEqual([bad, true]);
      expect([bad, isRefusedAddress('fd00::1', bad)]).toEqual([bad, true]);
    }
  });

  it('allows public addresses', () => {
    expect(isRefusedAddress('93.184.216.34', '')).toBe(false);
    expect(isRefusedAddress('2606:2800:220:1:248:1893:25c8:1946', '')).toBe(false);
  });
});

describe('resolveChecked', () => {
  const o = (addresses: string[]) => ({ allowCidrs: '', resolve: async () => addresses });

  it('returns every checked address, in the order of the answer', async () => {
    const addresses = ['93.184.216.34', '93.184.216.35'];
    expect(await resolveChecked('a.test', o(addresses))).toEqual(addresses);
  });

  it('refuses when any address is private, or there is none', async () => {
    await expect(resolveChecked('a.test', o(['93.184.216.34', '10.0.0.5']))).rejects.toThrow('refused address');
    await expect(resolveChecked('a.test', o([]))).rejects.toThrow();
  });

  it('judges an address literal without a lookup', async () => {
    const resolve = vi.fn(async () => ['93.184.216.34']);
    await expect(resolveChecked('10.0.0.5', { allowCidrs: '', resolve })).rejects.toThrow('refused address');
    expect(await resolveChecked('10.0.0.5', { allowCidrs: '10.0.0.0/8', resolve })).toEqual(['10.0.0.5']);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('looks names up with the system resolver by default', async () => {
    await expect(resolveChecked('localhost', { allowCidrs: '' })).rejects.toThrow('refused address');
  });
});
