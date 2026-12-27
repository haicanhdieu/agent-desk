import { randomInt } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { isBlockedIp } from '@agentdesk/contracts';
import { RUN_EGRESS_BLOCKED_IPV4, RUN_EGRESS_BLOCKED_IPV6 } from '../kube/network-policy';

/** 198.18.0.0/15, without its first and last address. */
const POOL_BASE = 0xc612_0000;
const POOL_SIZE = 2 ** 17 - 2;
const TTL_SECONDS = 5;
const TYPE_A = 1;
const CLASS_IN = 1;

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const HOST_NAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);

/** A lower-case DNS name. Only such a name, or an address, may stand in a text or a log. */
export const isHostName = (name: string) => HOST_NAME.test(name);

export interface NameBook {
  addressFor(name: string): string;
  nameOf(address: string): string | null;
}

const dotted = (value: number) => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join('.');

/** The made-up addresses of the room's names. The oldest name goes when the range is full. */
export function createNameBook(): NameBook {
  const byName = new Map<string, string>();
  const byAddress = new Map<string, string>();
  // A random start: after a restart an address the room still holds is rarely given to another name.
  let next = randomInt(POOL_SIZE);
  const free = (): string => {
    if (byName.size < POOL_SIZE) {
      const address = dotted(POOL_BASE + 1 + next);
      next = (next + 1) % POOL_SIZE;
      return address;
    }
    const [oldest = '', address = ''] = byName.entries().next().value ?? [];
    byName.delete(oldest);
    return address;
  };
  return {
    addressFor(name) {
      const known = byName.get(name);
      if (known !== undefined) return known;
      const address = free();
      byName.set(name, address);
      byAddress.set(address, name);
      return address;
    },
    nameOf: (address) => byAddress.get(address) ?? null,
  };
}

interface Question {
  name: string;
  type: number;
  class: number;
  /** Offset just past the question. */
  end: number;
}

function readQuestion(query: Buffer): Question | null {
  if (query.length < 12 || query.readUInt16BE(4) !== 1) return null;
  const labels: string[] = [];
  let at = 12;
  for (;;) {
    const length = query[at];
    // A question holds no compression pointer: anything over 63 is not a label.
    if (length === undefined || length > 63) return null;
    at += 1;
    if (length === 0) break;
    if (at + length > query.length) return null;
    labels.push(query.toString('latin1', at, at + length));
    at += length;
  }
  if (at + 4 > query.length) return null;
  return {
    name: labels.join('.').toLowerCase(),
    type: query.readUInt16BE(at),
    class: query.readUInt16BE(at + 2),
    end: at + 4,
  };
}

function header(id: number, flags: number, questions: number, answers: number): Buffer {
  const out = Buffer.alloc(12);
  out.writeUInt16BE(id, 0);
  out.writeUInt16BE(flags, 2);
  out.writeUInt16BE(questions, 4);
  out.writeUInt16BE(answers, 6);
  return out;
}

/** Answers one query without any lookup: A gets a made-up address, every other type an empty NOERROR. */
export function answerDns(query: Buffer, book: NameBook): Buffer {
  const id = query.length >= 2 ? query.readUInt16BE(0) : 0;
  const question = readQuestion(query);
  // QR, RA, and RD as asked; FORMERR for a query that cannot be read.
  if (!question) return header(id, 0x8081, 0, 0);
  const flags = 0x8080 | (query.readUInt16BE(2) & 0x0100);
  const asked = query.subarray(12, question.end);
  const wanted = question.type === TYPE_A && question.class === CLASS_IN && isHostName(question.name);
  if (!wanted) return Buffer.concat([header(id, flags, 1, 0), asked]);
  const answer = Buffer.alloc(16);
  answer.writeUInt16BE(0xc00c, 0); // the name of the question
  answer.writeUInt16BE(TYPE_A, 2);
  answer.writeUInt16BE(CLASS_IN, 4);
  answer.writeUInt32BE(TTL_SECONDS, 6);
  answer.writeUInt16BE(4, 10);
  Buffer.from(book.addressFor(question.name).split('.').map(Number)).copy(answer, 12);
  return Buffer.concat([header(id, flags, 1, 1), asked, answer]);
}

const family = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

/** `cidrs` as a list; a malformed entry is left out, so it opens nothing. */
function blockList(cidrs: readonly string[]): BlockList {
  const list = new BlockList();
  for (const cidr of cidrs) {
    const [base = '', bits = ''] = cidr.trim().split('/');
    const width = isIP(base) === 4 ? 32 : 128;
    if (isIP(base) === 0 || !/^\d{1,3}$/.test(bits) || Number(bits) > width) continue;
    list.addSubnet(base, Number(bits), family(base));
  }
  return list;
}

// The IPv4-inside-IPv6 ranges are left out: such an address is judged by its IPv4 part.
const refused = blockList([
  ...RUN_EGRESS_BLOCKED_IPV4,
  ...RUN_EGRESS_BLOCKED_IPV6.filter((c) => c !== '::ffff:0:0/96' && c !== '64:ff9b::/96'),
]);

/** The IPv4 address inside a mapped, compatible or NAT64 IPv6 one; else `address`. */
function innerV4(address: string): string {
  if (isIP(address) !== 6) return address;
  const normal = new URL(`http://[${address}]/`).hostname;
  const match = /^\[(?:::ffff:|64:ff9b::|::)([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(normal);
  if (!match) return address;
  return dotted(parseInt(match[1] ?? '', 16) * 65536 + parseInt(match[2] ?? '', 16));
}

/** True for a private or internal address the operator did not open (`allowCidrs`, a comma list). */
export function isRefusedAddress(address: string, allowCidrs: string): boolean {
  const bare = address.split('%')[0] ?? '';
  if (isIP(bare) === 0) return true;
  if (blockList(allowCidrs.split(',')).check(bare, family(bare))) return false;
  const inner = innerV4(bare);
  return isBlockedIp(bare) || refused.check(inner, family(inner));
}

const systemResolve = async (host: string) => (await dns.lookup(host, { all: true })).map((a) => a.address);

/** The address to connect to. Throws `refused address` when any answer is private, so a mixed answer is refused too. */
export async function resolveChecked(
  host: string,
  o: { allowCidrs: string; resolve?: (h: string) => Promise<string[]> },
): Promise<string> {
  const addresses = isIP(host) ? [host] : await (o.resolve ?? systemResolve)(host);
  const [first] = addresses;
  if (first === undefined) throw new Error('no address');
  if (addresses.some((address) => isRefusedAddress(address, o.allowCidrs))) throw new Error('refused address');
  return first;
}
