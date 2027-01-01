import type http from 'node:http';
import net from 'node:net';
import { logger } from './logger.js';

// How many registrations one client address may make: PUSH_REGISTER_BURST at
// once, one more every PUSH_REGISTER_REFILL_MS. A browser registers once per
// account and page load, an app once per account and start.
//
// The address is the socket's, or behind TRUST_PROXY proxies the one the
// nearest of them saw (X-Forwarded-For, counted from the right: each proxy
// appends what it saw, and whatever the client wrote stands in front). A relay
// that only sees a proxy's private address can't tell its clients apart; a
// budget for that address would be one budget for everybody, so there is none.

function positiveEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** TRUST_PROXY: how many proxies stand in front of the relay. */
export function trustedProxies(): number {
  const value = Number(process.env.TRUST_PROXY);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

// Loopback, private, shared and link-local: a peer here is a proxy or the host.
const proxyNetworks = new net.BlockList();
for (const [network, prefix] of [
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  proxyNetworks.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
] as const) {
  proxyNetworks.addSubnet(network, prefix, 'ipv6');
}

function ipv6Groups(address: string): number[] {
  let text = address;
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number);
    text = `${text.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const middle = tail === undefined ? [] : Array<string>(8 - left.length - right.length).fill('0');
  return [...left, ...middle, ...right].map((group) => parseInt(group, 16));
}

interface Address {
  address: string;
  family: 'ipv4' | 'ipv6';
}

/** The address in a header entry or a socket: without a port, brackets or a zone, IPv4 written as IPv6 as IPv4. */
function parseAddress(raw: string): Address | null {
  let value = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(value);
  if (bracketed) value = bracketed[1];
  else if (/^[\d.]+:\d+$/.test(value)) value = value.slice(0, value.lastIndexOf(':'));
  value = value.replace(/%[^%]*$/, '');
  const family = net.isIP(value);
  if (family === 4) return { address: value, family: 'ipv4' };
  if (family !== 6) return null;
  // An IPv4 address written as IPv6 (::ffff:a.b.c.d), in whatever notation.
  const groups = ipv6Groups(value);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return { address: [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join('.'), family: 'ipv4' };
  }
  return { address: value, family: 'ipv6' };
}

/**
 * What the limits count by: IPv4 by address, IPv6 by its /56. Providers hand a
 * customer a /56 or a /48, so whoever holds many /64s inside one /56 counts as
 * one client.
 */
function keyOf({ address, family }: Address): string {
  if (family === 'ipv4') return address;
  const groups = ipv6Groups(address);
  return `${[...groups.slice(0, 3), groups[3] & 0xff00].map((group) => group.toString(16)).join(':')}::/56`;
}

/**
 * What counts as one sender where one sender must not hold others back (the host
 * hold, see forward-policy.ts): an address key as clientKey gives it, IPv6
 * widened to its /48, which is what one customer may be given.
 */
export function senderNetwork(key: string): string {
  return key.endsWith('::/56') ? `${key.split(':').slice(0, 3).join(':')}::/48` : key;
}

// Every entry of a header that names no address shares this one budget.
const UNREADABLE = 'unreadable-forwarded-for';

/**
 * Whose budget a request spends: an address key, or null when the relay can't
 * tell. A loopback or private address can't tell, whether it is the socket's or
 * the entry a trusted proxy appended: that proxy then saw another proxy in front
 * of it, or the host, and every client behind it has that address.
 */
export function clientKey(req: http.IncomingMessage, proxies = trustedProxies()): string | null {
  const client = clientOf(req, proxies);
  return client && client !== UNREADABLE ? keyOf(client) : client;
}

/** The whole address of whoever sent a request, or null when the relay can't tell (see clientKey). */
export function senderAddress(req: http.IncomingMessage, proxies = trustedProxies()): string | null {
  const client = clientOf(req, proxies);
  return client && client !== UNREADABLE ? client.address.toLowerCase() : null;
}

function clientOf(req: http.IncomingMessage, proxies: number): Address | typeof UNREADABLE | null {
  const header = req.headers['x-forwarded-for'];
  if (proxies > 0 && header !== undefined) {
    const entries = (Array.isArray(header) ? header.join(',') : header).split(',');
    // Fewer entries than proxies: a proxy added none, and none of these is the client's.
    if (entries.length >= proxies) {
      const entry = parseAddress(entries[entries.length - proxies]);
      if (!entry) return UNREADABLE;
      return proxyNetworks.check(entry.address, entry.family) ? null : entry;
    }
  }
  const peer = parseAddress(req.socket.remoteAddress ?? '');
  if (!peer || proxyNetworks.check(peer.address, peer.family)) return null;
  return peer;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

/** Token buckets by key. A bucket that has filled up again is the same as none, and goes. */
export class TokenBuckets {
  private buckets = new Map<string, Bucket>();

  constructor(
    private readonly burst: () => number,
    private readonly refillMs: () => number,
    private readonly maxEntries = Infinity,
  ) {}

  get size(): number {
    return this.buckets.size;
  }

  /** The seconds until there is a token, or null when there is one now. Takes none. */
  wait(key: string, now = Date.now()): number | null {
    const burst = this.burst();
    const refillMs = this.refillMs();
    const bucket = this.buckets.get(key);
    const elapsed = bucket ? Math.max(0, now - bucket.updatedAt) : 0;
    const tokens = bucket ? Math.min(burst, bucket.tokens + elapsed / refillMs) : burst;
    return tokens < 1 ? Math.max(1, Math.ceil(((1 - tokens) * refillMs) / 1000)) : null;
  }

  /** Takes a token. Null when there was one, otherwise the seconds until there is. */
  take(key: string, now = Date.now()): number | null {
    const burst = this.burst();
    const refillMs = this.refillMs();
    const bucket = this.buckets.get(key);
    const elapsed = bucket ? Math.max(0, now - bucket.updatedAt) : 0;
    const tokens = bucket ? Math.min(burst, bucket.tokens + elapsed / refillMs) : burst;
    const next = tokens < 1
      ? { tokens, updatedAt: now }
      : { tokens: tokens - 1, updatedAt: now };
    this.buckets.delete(key);
    this.buckets.set(key, next);
    if (this.buckets.size > this.maxEntries) {
      this.prune(now);
      while (this.buckets.size > this.maxEntries) {
        this.buckets.delete(this.buckets.keys().next().value!);
      }
    }
    return tokens < 1 ? Math.max(1, Math.ceil(((1 - tokens) * refillMs) / 1000)) : null;
  }

  /** Drops the buckets that are full again. Budgets in use stay as they are. */
  prune(now = Date.now()): void {
    const burst = this.burst();
    const refillMs = this.refillMs();
    for (const [key, bucket] of this.buckets) {
      if (now < bucket.updatedAt) {
        bucket.updatedAt = now;
        continue;
      }
      if (bucket.tokens + (now - bucket.updatedAt) / refillMs >= burst) this.buckets.delete(key);
    }
  }

  delete(key: string): void {
    this.buckets.delete(key);
  }
}

const registrations = new TokenBuckets(
  () => positiveEnv('PUSH_REGISTER_BURST', 60),
  () => positiveEnv('PUSH_REGISTER_REFILL_MS', 2000),
);
setInterval(() => registrations.prune(), 60_000).unref();

// Upper bound on tracked (sender address, subscription) failure buckets so a
// flood of distinct pairs cannot grow memory without limit.
const MAX_DECRYPT_FAILURE_BUCKETS = 10_000;

// Failed encrypted JMAP pushes (after crypto), counted per (sender address,
// subscription) so an outsider cannot stall another subscription's real pushes
// and one broken subscriber at a shared mail server cannot block other users
// behind the same address.
const decryptFailures = new TokenBuckets(
  () => positiveEnv('PUSH_DECRYPT_FAIL_BURST', 30),
  () => positiveEnv('PUSH_DECRYPT_FAIL_REFILL_MS', 2000),
  MAX_DECRYPT_FAILURE_BUCKETS,
);
setInterval(() => decryptFailures.prune(), 60_000).unref();

let warnedShared = false;

/** Spends one registration of the caller's address. Null when it may go ahead, otherwise the seconds to wait. */
export function takeRegistration(req: http.IncomingMessage): number | null {
  const key = clientKey(req);
  if (key === null) {
    if (!warnedShared) {
      warnedShared = true;
      logger.warn('relay: registrations come from a proxy address, so there is no limit per client address; set TRUST_PROXY to the number of proxies in front of the relay', { trustProxy: trustedProxies() });
    }
    return null;
  }
  return registrations.take(key);
}

function decryptFailureKey(req: http.IncomingMessage, subscriptionId: string): string | null {
  const key = clientKey(req);
  return key === null ? null : `${key}\0${subscriptionId}`;
}

/** Seconds this sender must wait before another encrypted push to this subscription may decrypt, or null. */
export function decryptFailureWait(req: http.IncomingMessage, subscriptionId: string): number | null {
  const key = decryptFailureKey(req, subscriptionId);
  return key === null ? null : decryptFailures.wait(key);
}

/** Spends one token of the (sender address, subscription) decrypt-failure budget. */
export function noteDecryptFailure(req: http.IncomingMessage, subscriptionId: string): void {
  const key = decryptFailureKey(req, subscriptionId);
  if (key !== null) decryptFailures.take(key);
}
