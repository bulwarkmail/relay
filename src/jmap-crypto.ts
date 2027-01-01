// RFC 8291 (Web Push encryption) over RFC 8188 (aes128gcm) for JMAP pushes
// from a mail server to this relay. Uses Node's built-in crypto only.
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';

// Stored per registration: only the private scalar and auth secret go to disk;
// the public key is derived from `d` when needed.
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
// Smallest valid final record: 1-byte padding delimiter + 16-byte GCM auth tag.
const MIN_FINAL_RECORD_BYTES = 17;
const GCM_TAG_BYTES = 16;
const P256_PUBLIC_KEY_BYTES = 65;

export class DecryptError extends Error {
  constructor(message = 'Invalid encrypted payload') {
    super(message);
    this.name = 'DecryptError';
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
  return {
    d: d.toString('base64url'),
    auth: randomBytes(16).toString('base64url'),
  };
}

/** Check whether a stored value holds a well-formed P-256 scalar and 16-byte auth secret. */
export function isValidStoredJmapKeys(value: unknown): value is StoredJmapKeys {
  if (!value || typeof value !== 'object') return false;
  const { d, auth } = value as { d?: unknown; auth?: unknown };
  return typeof d === 'string' && BASE64URL_32.test(d) && typeof auth === 'string' && BASE64URL_16.test(auth);
}

/** Derive the public half (`p256dh` + `auth`) to hand to the client. */
export function publicJmapKeys(stored: StoredJmapKeys): PublicJmapKeys {
  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(Buffer.from(stored.d, 'base64url'));
  return {
    p256dh: ecdh.getPublicKey().toString('base64url'),
    auth: stored.auth,
  };
}

/**
 * Decrypt an RFC 8188 `aes128gcm` body. Supports single- and multi-record
 * payloads, validates record sizes, sequence nonces and padding delimiters,
 * and stops if the decrypted output exceeds `maxPlainBytes`.
 */
export function decryptAes128Gcm(
  body: Buffer,
  ikmForHeader: (keyId: Buffer) => Buffer,
  maxPlainBytes: number,
): Buffer {
  if (body.length < MIN_HEADER_BYTES) throw new DecryptError();
  const salt = body.subarray(0, 16);
  const recordSize = body.readUInt32BE(16);
  if (recordSize < MIN_RECORD_SIZE) throw new DecryptError();
  const idLength = body.readUInt8(20);
  const headerLength = MIN_HEADER_BYTES + idLength;
  if (body.length < headerLength + MIN_FINAL_RECORD_BYTES) throw new DecryptError();

  const ciphertext = body.subarray(headerLength);
  const remainder = ciphertext.length % recordSize;
  if (remainder > 0 && remainder < MIN_FINAL_RECORD_BYTES) throw new DecryptError();

  const keyId = body.subarray(MIN_HEADER_BYTES, headerLength);
  const ikm = ikmForHeader(keyId);
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, CEK_INFO, 16));
  const baseNonce = Buffer.from(hkdfSync('sha256', ikm, salt, NONCE_INFO, 12));

  const recordCount = Math.ceil(ciphertext.length / recordSize);
  const chunks: Buffer[] = [];
  let totalPlain = 0;

  for (let seq = 0; seq < recordCount; seq++) {
    const start = seq * recordSize;
    const end = Math.min(start + recordSize, ciphertext.length);
    const record = ciphertext.subarray(start, end);
    const isLast = seq === recordCount - 1;

    // RFC 8188 §2.3: NONCE = baseNonce XOR SEQ (96-bit big-endian).
    const nonce = Buffer.from(baseNonce);
    nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ seq) >>> 0, 8);

    let plain: Buffer;
    try {
      const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
      decipher.setAuthTag(record.subarray(record.length - GCM_TAG_BYTES));
      plain = Buffer.concat([
        decipher.update(record.subarray(0, record.length - GCM_TAG_BYTES)),
        decipher.final(),
      ]);
    } catch {
      throw new DecryptError();
    }

    // RFC 8188 §2: strip trailing 0x00 padding; delimiter is 0x02 on the last
    // record and 0x01 on every earlier record.
    let delimiterIndex = plain.length - 1;
    while (delimiterIndex >= 0 && plain[delimiterIndex] === 0) delimiterIndex--;
    if (delimiterIndex < 0) throw new DecryptError();
    if (plain[delimiterIndex] !== (isLast ? 2 : 1)) throw new DecryptError();

    const data = plain.subarray(0, delimiterIndex);
    totalPlain += data.length;
    if (totalPlain > maxPlainBytes) throw new PlaintextTooLargeError();
    chunks.push(data);
  }

  return Buffer.concat(chunks, totalPlain);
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
  if (!isValidStoredJmapKeys(stored)) throw new DecryptError();
  return decryptAes128Gcm(
    body,
    (senderPublic) => {
      if (senderPublic.length !== P256_PUBLIC_KEY_BYTES || senderPublic[0] !== 0x04) {
        throw new DecryptError();
      }
      try {
        const ecdh = createECDH('prime256v1');
        ecdh.setPrivateKey(Buffer.from(stored.d, 'base64url'));
        const receiverPublic = ecdh.getPublicKey();
        const sharedSecret = ecdh.computeSecret(senderPublic);
        const auth = Buffer.from(stored.auth, 'base64url');
        const info = Buffer.concat([WEBPUSH_INFO_PREFIX, receiverPublic, senderPublic]);
        return Buffer.from(hkdfSync('sha256', sharedSecret, auth, info, 32));
      } catch {
        throw new DecryptError();
      }
    },
    maxPlainBytes,
  );
}
