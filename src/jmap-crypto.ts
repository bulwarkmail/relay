// RFC 8291 (Web Push encryption) over RFC 8188 (aes128gcm) for JMAP pushes
// from a mail server to this relay. Uses Node's built-in crypto only.
// Per RFC 8291 section 4, a push message is a single aes128gcm record with
// `rs` larger than the encrypted record; multi-record bodies are refused
// before any crypto runs.
import { createDecipheriv, createECDH, hkdfSync, randomBytes, type ECDH } from 'node:crypto';

// Stored per registration: only the private scalar and auth secret go to disk;
// recently used ECDH key objects and public halves are kept in a bounded cache.
export interface StoredJmapKeys {
  // Base64url (no padding) of the 32-byte P-256 private scalar.
  d: string;
  // Base64url (no padding) of the 16-byte RFC 8291 auth secret.
  auth: string;
}

// Handed to the client for JMAP PushSubscription.keys (RFC 8620 §7.2).
export interface PublicJmapKeys {
  // Base64url (no padding) of the 65-byte uncompressed P-256 public point.
  p256dh: string;
  // Base64url (no padding) of the 16-byte RFC 8291 auth secret.
  auth: string;
}

// Byte length added to a JSON record by `"jmapKeys":{"d":"<43>","auth":"<22>"}` plus comma.
export const JMAP_KEYS_JSON_BYTES = 95;

const WEBPUSH_INFO_PREFIX = Buffer.from('WebPush: info\0', 'ascii');
const CEK_INFO = Buffer.from('Content-Encoding: aes128gcm\0', 'ascii');
const NONCE_INFO = Buffer.from('Content-Encoding: nonce\0', 'ascii');
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_16 = /^[A-Za-z0-9_-]{22}$/;

// RFC 8188 §2.1 header layout: salt(16) || rs(4) || idlen(1) || keyid(idlen).
const MIN_HEADER_BYTES = 21;
// Minimum record size per RFC 8188 §2.1 (1-byte delimiter + 16-byte GCM tag + >= 1 byte).
const MIN_RECORD_SIZE = 18;
// Smallest valid final record: 1-byte padding delimiter (0x02) + 16-byte GCM auth tag.
const MIN_FINAL_RECORD_BYTES = 17;
const GCM_TAG_BYTES = 16;
const P256_PUBLIC_KEY_BYTES = 65;

// Order n of NIST P-256 (prime256v1); a valid private scalar satisfies 1 <= d < n.
const P256_ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
// Cap on cached native OpenSSL ECDH objects (~2.8 KB each outside V8's heap, so
// 50,000 stored records stay around ~6 MB instead of ~144 MB; rebuilding one costs ~0.08 ms).
const MAX_CACHED_KEYS = 2048;

interface CachedKeyMaterial {
  ecdh: ECDH;
  pub: Buffer;
}

const keyCache = new Map<string, CachedKeyMaterial>();

function cacheKeyMaterial(d: string, material: CachedKeyMaterial): void {
  keyCache.delete(d);
  keyCache.set(d, material);
  if (keyCache.size > MAX_CACHED_KEYS) {
    keyCache.delete(keyCache.keys().next().value!);
  }
}

function tryKeyMaterial(stored: StoredJmapKeys): CachedKeyMaterial | null {
  const hit = keyCache.get(stored.d);
  if (hit) {
    keyCache.delete(stored.d);
    keyCache.set(stored.d, hit);
    return hit;
  }
  if (!isValidStoredJmapKeys(stored)) return null;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(Buffer.from(stored.d, 'base64url'));
    const pub = ecdh.getPublicKey();
    const material = { ecdh, pub };
    cacheKeyMaterial(stored.d, material);
    return material;
  } catch {
    return null;
  }
}

export class DecryptError extends Error {
  readonly afterCrypto: boolean;
  constructor(afterCrypto = false, message = 'Invalid encrypted payload') {
    super(message);
    this.name = 'DecryptError';
    this.afterCrypto = afterCrypto;
  }
}

export class PlaintextTooLargeError extends Error {
  constructor(message = 'Payload too large') {
    super(message);
    this.name = 'PlaintextTooLargeError';
  }
}

/** Generate a P-256 ECDH key pair and 16-byte auth secret for one registration. */
export function generateJmapKeys(): StoredJmapKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const raw = ecdh.getPrivateKey();
  // Pad leading zeros so the scalar is always 32 bytes (43 base64url chars).
  const d = raw.length === 32 ? raw : Buffer.concat([Buffer.alloc(32 - raw.length), raw]);
  const stored: StoredJmapKeys = {
    d: d.toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
  cacheKeyMaterial(stored.d, { ecdh, pub: ecdh.getPublicKey() });
  return stored;
}

/** Check whether a stored value holds a usable P-256 private scalar and 16-byte auth secret. */
export function isValidStoredJmapKeys(value: unknown): value is StoredJmapKeys {
  if (!value || typeof value !== 'object') return false;
  const { d, auth } = value as { d?: unknown; auth?: unknown };
  if (typeof d !== 'string' || !BASE64URL_32.test(d) || typeof auth !== 'string' || !BASE64URL_16.test(auth)) {
    return false;
  }
  const rawD = Buffer.from(d, 'base64url');
  const rawAuth = Buffer.from(auth, 'base64url');
  if (rawD.length !== 32 || rawAuth.length !== 16) return false;
  const scalar = BigInt(`0x${rawD.toString('hex')}`);
  return scalar >= 1n && scalar < P256_ORDER;
}

/** Derive the public half (`p256dh` + `auth`) to hand to the client. */
export function publicJmapKeys(stored: StoredJmapKeys): PublicJmapKeys {
  const material = tryKeyMaterial(stored);
  if (!material) throw new DecryptError(false);
  return {
    p256dh: material.pub.toString('base64url'),
    auth: stored.auth,
  };
}

/**
 * Decrypt a single-record RFC 8188 `aes128gcm` body (as required by RFC 8291 §4).
 * Anything with `rs < 18`, fewer than 17 ciphertext bytes, or ciphertext longer
 * than `rs` (multiple records or trailing data) fails before any crypto runs.
 */
export function decryptAes128Gcm(
  body: Buffer,
  ikmForHeader: (keyId: Buffer) => Buffer,
  maxPlainBytes: number,
): Buffer {
  if (body.length < MIN_HEADER_BYTES) throw new DecryptError(false);
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  if (recordSize < MIN_RECORD_SIZE) throw new DecryptError(false);
  const idLength = body.readUInt8(20);
  const headerLength = MIN_HEADER_BYTES + idLength;
  const ciphertext = body.subarray(headerLength);
  if (ciphertext.length < MIN_FINAL_RECORD_BYTES || ciphertext.length > recordSize) {
    throw new DecryptError(false);
  }

  const keyId = body.subarray(MIN_HEADER_BYTES, headerLength);
  const ikm = ikmForHeader(keyId);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, CEK_INFO, 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, NONCE_INFO, 12));

  let plain: Buffer;
  try {
    const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - GCM_TAG_BYTES));
    plain = Buffer.concat([
      decipher.update(ciphertext.subarray(0, ciphertext.length - GCM_TAG_BYTES)),
      decipher.final(),
    ]);
  } catch {
    throw new DecryptError(true);
  }

  // RFC 8291 §4 / RFC 8188 §2: strip trailing 0x00 padding; final delimiter MUST be 0x02.
  let delimiterIndex = plain.length - 1;
  while (delimiterIndex >= 0 && plain[delimiterIndex] === 0) delimiterIndex--;
  if (delimiterIndex < 0 || plain[delimiterIndex] !== 2) throw new DecryptError(true);

  const data = plain.subarray(0, delimiterIndex);
  if (data.length > maxPlainBytes) throw new PlaintextTooLargeError();
  return data;
}

/**
 * Decrypt an RFC 8291 Web Push message (`Content-Encoding: aes128gcm`) using
 * the registration's P-256 private scalar and auth secret.
 */
export function decryptWebPush(
  body: Buffer,
  stored: StoredJmapKeys,
  maxPlainBytes: number,
): Buffer {
  const material = isValidStoredJmapKeys(stored) ? tryKeyMaterial(stored) : null;
  if (!material) throw new DecryptError(false);
  return decryptAes128Gcm(
    body,
    (senderPublic) => {
      if (senderPublic.length !== P256_PUBLIC_KEY_BYTES || senderPublic[0] !== 0x04) {
        throw new DecryptError(false);
      }
      try {
        const sharedSecret = material.ecdh.computeSecret(senderPublic);
        const auth = Buffer.from(stored.auth, 'base64url');
        const info = Buffer.concat([WEBPUSH_INFO_PREFIX, material.pub, senderPublic]);
        return Buffer.from(hkdfSync('sha256', sharedSecret, auth, info, 32));
      } catch {
        throw new DecryptError(true);
      }
    },
    maxPlainBytes,
  );
}
