// RFC 8291 (Web Push encryption) and RFC 8188 (aes128gcm) decryption,
// per-registration JMAP keys, and encrypted JMAP pushes through /api/push/jmap/:id.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { after, before, describe, it } from 'node:test';
import webpush from 'web-push';
import { TokenBuckets } from './client-limit.js';
import {
  DecryptError,
  PlaintextTooLargeError,
  decryptAes128Gcm,
  decryptWebPush,
  generateJmapKeys,
  isValidStoredJmapKeys,
  publicJmapKeys,
  type PublicJmapKeys,
} from './jmap-crypto.js';
import {
  emailPush,
  getJson,
  makeDevice,
  newId,
  postJson,
  pushVerification,
  seedStore,
  startFakePushService,
  startRelay,
  stateChange,
  storedRecords,
  type FakePushService,
  type RunningRelay,
} from './test-support/harness.js';

/** Encrypt a payload with RFC 8291 aes128gcm using custom record size and optional trailing zero padding. */
function encryptWebPush(
  plaintext: Buffer,
  recipient: PublicJmapKeys,
  options: { recordSize?: number; padZeroBytes?: number; wrongDelimiter?: number; extraRecord?: 'duplicate' | 'omit-final' } = {},
): Buffer {
  const rs = options.recordSize ?? 4096;
  const sender = crypto.createECDH('prime256v1');
  sender.generateKeys();
  const senderPublic = sender.getPublicKey();
  const receiverPublic = Buffer.from(recipient.p256dh, 'base64url');
  const auth = Buffer.from(recipient.auth, 'base64url');
  const salt = crypto.randomBytes(16);

  const shared = sender.computeSecret(receiverPublic);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'ascii'), receiverPublic, senderPublic]);
  const ikm = Buffer.from(crypto.hkdfSync('sha256', shared, auth, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'ascii'), 16));
  const baseNonce = Buffer.from(crypto.hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'ascii'), 12));

  const header = Buffer.alloc(21 + senderPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(senderPublic.length, 20);
  senderPublic.copy(header, 21);

  const maxChunk = rs - 17;
  const slices: Buffer[] = [];
  if (plaintext.length === 0) {
    slices.push(Buffer.alloc(0));
  } else {
    for (let offset = 0; offset < plaintext.length; offset += maxChunk) {
      slices.push(plaintext.subarray(offset, Math.min(offset + maxChunk, plaintext.length)));
    }
  }

  const records: Buffer[] = [];
  for (let seq = 0; seq < slices.length; seq++) {
    const isLast = seq === slices.length - 1;
    const pad = isLast ? (options.padZeroBytes ?? 0) : 0;
    const delim = isLast
      ? (options.wrongDelimiter ?? (options.extraRecord === 'omit-final' ? 1 : 2))
      : 1;
    const padded = Buffer.concat([slices[seq], Buffer.from([delim]), Buffer.alloc(pad, 0)]);
    const nonce = Buffer.from(baseNonce);
    nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ seq) >>> 0, 8);
    const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
    const ct = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);
    records.push(ct);
  }
  if (options.extraRecord === 'duplicate') {
    records.push(Buffer.from(records[0]));
  }
  return Buffer.concat([header, ...records]);
}

describe('RFC 8291 and RFC 8188 test vectors', () => {
  it('decrypts the RFC 8291 Appendix A test vector', () => {
    // Inputs and wire payload directly from RFC 8291 Appendix A and Section 5.
    const stored = {
      d: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
      auth: 'BTBZMqHH6r4Tts7J_aSIgg',
    };
    assert.equal(
      publicJmapKeys(stored).p256dh,
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    );
    const wire = Buffer.from(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml' +
      'mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT' +
      'pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
      'base64url',
    );
    const plain = decryptWebPush(wire, stored, 64 * 1024);
    assert.equal(plain.toString('utf8'), 'When I grow up, I want to be a watermelon');
  });

  it('decrypts the RFC 8188 Section 3.1 single-record test vector', () => {
    const ikm = Buffer.from('yqdlZ-tYemfogSmv7Ws5PQ', 'base64url');
    const wire = Buffer.from(
      'I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg',
      'base64url',
    );
    let seenKeyId: Buffer | null = null;
    const plain = decryptAes128Gcm(wire, (keyId) => {
      seenKeyId = keyId;
      return ikm;
    }, 64 * 1024);
    assert.equal(seenKeyId!.length, 0);
    assert.equal(plain.toString('utf8'), 'I am the walrus');
  });

  it('refuses multi-record bodies such as RFC 8188 Section 3.2 before running any crypto', () => {
    const wire = Buffer.from(
      'uNCkWiNYzKTnBN9ji3-qWAAAABkCYTHOG8chz_gnvgOqdGYovxyjuqRyJFjEDyoF' +
      '1Fvkj6hQPdPHI51OEUKEpgz3SsLWIqS_uA',
      'base64url',
    );
    let cryptoCalled = false;
    assert.throws(
      () => decryptAes128Gcm(wire, () => {
        cryptoCalled = true;
        return Buffer.from('BO3ZVPxUlnLORbVGMpbT1Q', 'base64url');
      }, 64 * 1024),
      (err: unknown) => err instanceof DecryptError && err.afterCrypto === false,
    );
    assert.equal(cryptoCalled, false, 'multi-record body must fail before key derivation');

    // A 64 KB body split into 18-byte records is refused before ECDH.
    const stored = generateJmapKeys();
    const pub = publicJmapKeys(stored);
    const split = encryptWebPush(Buffer.alloc(200, 0x20), pub, { recordSize: 18 });
    assert.throws(
      () => decryptWebPush(split, stored, 64 * 1024),
      (err: unknown) => err instanceof DecryptError && err.afterCrypto === false,
    );
  });

  it('round-trips with web-push encryption and single-record zero-padded bodies', () => {
    const stored = generateJmapKeys();
    const pub = publicJmapKeys(stored);
    const payload = JSON.stringify(emailPush('acct-1', ['m1', 'm2', 'm3']));

    const viaLib = webpush.generateRequestDetails(
      { endpoint: 'https://push.example.org/test', keys: pub },
      payload,
      { TTL: 60 },
    );
    assert.equal(decryptWebPush(viaLib.body as Buffer, stored, 64 * 1024).toString('utf8'), payload);

    const padded = encryptWebPush(Buffer.from(payload, 'utf8'), pub, { recordSize: 4096, padZeroBytes: 17 });
    assert.equal(decryptWebPush(padded, stored, 64 * 1024).toString('utf8'), payload);
  });

  it('rejects wrong keys, truncated, repeated, badly padded and oversized plaintext', () => {
    const stored = generateJmapKeys();
    const pub = publicJmapKeys(stored);
    const other = generateJmapKeys();
    const payload = Buffer.from('{"@type":"StateChange","changed":{}}', 'utf8');
    const valid = encryptWebPush(payload, pub);

    // Wrong key and wrong auth.
    assert.throws(() => decryptWebPush(valid, other, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(valid, { d: stored.d, auth: other.auth }, 64 * 1024), DecryptError);

    // Cut header, cut ciphertext, cut final record, missing 0x02 final delimiter.
    assert.throws(() => decryptWebPush(valid.subarray(0, 10), stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(valid.subarray(0, 86), stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(valid.subarray(0, valid.length - 1), stored, 64 * 1024), DecryptError);
    const cutMulti = encryptWebPush(payload, pub, { recordSize: 32, extraRecord: 'omit-final' });
    assert.throws(() => decryptWebPush(cutMulti, stored, 64 * 1024), DecryptError);

    // Repeated record and concatenated message.
    const dup = encryptWebPush(payload, pub, { recordSize: 32, extraRecord: 'duplicate' });
    assert.throws(() => decryptWebPush(dup, stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(Buffer.concat([valid, valid]), stored, 64 * 1024), DecryptError);

    // Bad inner padding delimiter and trailing garbage bytes after ciphertext.
    assert.throws(() => decryptWebPush(encryptWebPush(payload, pub, { wrongDelimiter: 0 }), stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(encryptWebPush(payload, pub, { wrongDelimiter: 3 }), stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(Buffer.concat([valid, Buffer.from([0])]), stored, 64 * 1024), DecryptError);
    assert.throws(() => decryptWebPush(Buffer.concat([valid, Buffer.alloc(32, 0)]), stored, 64 * 1024), DecryptError);

    // Record size < 18 and wrong keyid length.
    const smallRs = Buffer.from(valid);
    smallRs.writeUInt32BE(17, 16);
    assert.throws(() => decryptWebPush(smallRs, stored, 64 * 1024), DecryptError);
    const badKeyId = Buffer.from(valid);
    badKeyId.writeUInt8(33, 20);
    assert.throws(() => decryptWebPush(badKeyId, stored, 64 * 1024), DecryptError);

    // Plaintext exceeding the cap.
    assert.throws(() => decryptWebPush(valid, stored, payload.length - 1), PlaintextTooLargeError);
  });
});

describe('encrypted JMAP pushes on /api/push/jmap/:id', () => {
  let service: FakePushService;
  let relay: RunningRelay;

  before(async () => {
    service = await startFakePushService();
    relay = await startRelay();
  });

  after(async () => {
    await relay.stop();
    await service.close();
  });

  async function postEncrypted(
    base: string,
    pathname: string,
    body: Buffer,
    encoding = 'aes128gcm',
    forwardedFor?: string,
  ) {
    const res = await fetch(base + pathname, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        ...(encoding ? { 'content-encoding': encoding } : {}),
        ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
      },
      body: new Uint8Array(body),
    });
    const text = await res.text();
    let parsed: any = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: res.status, body: parsed, retryAfter: res.headers.get('retry-after') };
  }

  it('decrypts PushVerification, StateChange and EmailPush, keeps keys across re-registration, and leaves plain pushes working', async () => {
    const id = crypto.randomBytes(32).toString('base64url');
    const secret = 'encrypted-push-secret-0123456789abcdefghijk';
    const pushKey = crypto.createHash('sha256').update(`bulwark-relay-push-key-v1:${secret}`, 'utf8').digest('base64url');
    const device = makeDevice();

    const reg = await postJson(relay.base, '/api/push/register/unifiedpush', {
      subscriptionId: id,
      endpoint: service.url('/enc-up'),
      keys: device.keys,
      accountLabel: 'alice@fastmail.example',
      secret,
    });
    assert.equal(reg.status, 200);
    assert.equal(reg.body.ok, true);
    assert.equal(reg.body.owned, true);
    const jmapKeys = reg.body.jmapKeys as PublicJmapKeys;
    assert.equal(Buffer.from(jmapKeys.p256dh, 'base64url').length, 65);
    assert.equal(Buffer.from(jmapKeys.auth, 'base64url').length, 16);
    assert.equal((reg.body.jmapKeys as any).d, undefined, 'private key must never leave the relay');

    // Ownership still gates both registration and /api/push/jmap/:id before decryption.
    const stolen = await postJson(relay.base, '/api/push/register/unifiedpush', {
      subscriptionId: id,
      endpoint: service.url('/evil'),
    });
    assert.equal(stolen.status, 403);
    assert.equal(stolen.body.jmapKeys, undefined);

    const encVerify = encryptWebPush(Buffer.from(JSON.stringify(pushVerification('fm-code-999')), 'utf8'), jmapKeys);
    assert.equal((await postEncrypted(relay.base, `/api/push/jmap/${id}`, encVerify)).status, 403);

    // Valid encrypted PushVerification.
    assert.deepEqual(
      (await postEncrypted(relay.base, `/api/push/jmap/${id}?k=${pushKey}`, encVerify)).body,
      { ok: true },
    );
    const polled = await fetch(`${relay.base}/api/push/verify/${id}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.deepEqual(await polled.json(), { verificationCode: 'fm-code-999' });

    // Re-registering keeps the exact same jmapKeys so existing subscriptions stay readable.
    const regAgain = await postJson(relay.base, '/api/push/register/web', {
      subscriptionId: id,
      subscription: { endpoint: service.url('/enc-web'), keys: device.keys },
      accountLabel: 'alice@fastmail.example',
      secret,
    });
    assert.equal(regAgain.status, 200);
    assert.deepEqual(regAgain.body.jmapKeys, jmapKeys);

    // Encrypted StateChange (single record with zero-padding) and EmailPush both forward to the device.
    const encState = encryptWebPush(
      Buffer.from(JSON.stringify(stateChange({ u1: { EmailDelivery: 's42' } })), 'utf8'),
      jmapKeys,
      { recordSize: 4096, padZeroBytes: 9 },
    );
    assert.equal((await postEncrypted(relay.base, `/api/push/jmap/${id}?k=${pushKey}`, encState)).status, 200);

    const encEmail = encryptWebPush(
      Buffer.from(JSON.stringify(emailPush('u1', ['M100'])), 'utf8'),
      jmapKeys,
    );
    assert.equal((await postEncrypted(relay.base, `/api/push/jmap/${id}?k=${pushKey}`, encEmail)).status, 200);

    // Plain JSON still works on the same registration (both unencoded and Content-Encoding: identity).
    assert.equal(
      (await postJson(relay.base, `/api/push/jmap/${id}?k=${pushKey}`, stateChange({ u1: { EmailDelivery: 's43' } }))).status,
      200,
    );
    assert.equal(
      (await postEncrypted(
        relay.base,
        `/api/push/jmap/${id}?k=${pushKey}`,
        Buffer.from(JSON.stringify(stateChange({ u1: { EmailDelivery: 's44' } })), 'utf8'),
        'identity',
      )).status,
      200,
    );
    assert.equal(
      (await postEncrypted(
        relay.base,
        `/api/push/jmap/${id}?k=${pushKey}`,
        Buffer.from(JSON.stringify(pushVerification('id-code-1')), 'utf8'),
        'IDENTITY',
      )).status,
      200,
    );

    const sent = service.to('/enc-web');
    assert.equal(sent.length, 4);
    assert.deepEqual(JSON.parse(device.decrypt(sent[0].body)).changed, { u1: { EmailDelivery: 's42' } });
    assert.deepEqual(JSON.parse(device.decrypt(sent[1].body)).emailIds, ['M100']);
    assert.deepEqual(JSON.parse(device.decrypt(sent[2].body)).changed, { u1: { EmailDelivery: 's43' } });
    assert.deepEqual(JSON.parse(device.decrypt(sent[3].body)).changed, { u1: { EmailDelivery: 's44' } });

    // Deleting frees the id; registering again generates a fresh key pair.
    const del = await fetch(`${relay.base}/api/push/register/${id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${secret}` },
    });
    assert.equal(del.status, 200);
    const fresh = await postJson(relay.base, '/api/push/register/unifiedpush', {
      subscriptionId: id,
      endpoint: service.url('/enc-fresh'),
      keys: device.keys,
      secret,
    });
    assert.equal(fresh.status, 200);
    assert.notDeepEqual(fresh.body.jmapKeys, jmapKeys);
  });

  it('answers 400 with no detail for wrong key, cut, repeated, padded or unsupported encodings, 413 over 64 KB, and logs nothing decrypted', async () => {
    const id = newId();
    const device = makeDevice();
    const reg = await postJson(relay.base, '/api/push/register/unifiedpush', {
      subscriptionId: id,
      endpoint: service.url('/enc-bad'),
      keys: device.keys,
    });
    const jmapKeys = reg.body.jmapKeys as PublicJmapKeys;
    const otherPub = publicJmapKeys(generateJmapKeys());
    const secretMarker = 'DECRYPTED_SECRET_NEVER_LOGGED_998877';
    const valid = encryptWebPush(Buffer.from(JSON.stringify(stateChange({ [secretMarker]: { EmailDelivery: 's1' } })), 'utf8'), jmapKeys);

    const badBodies: Array<[string, Buffer, string?]> = [
      ['wrong key', encryptWebPush(Buffer.from(JSON.stringify(stateChange({ a: { EmailDelivery: 's1' } })), 'utf8'), otherPub)],
      ['cut', valid.subarray(0, valid.length - 5)],
      ['repeated', Buffer.concat([valid, valid])],
      ['trailing padded', Buffer.concat([valid, Buffer.from([0, 0, 0, 0])])],
      ['bad delimiter', encryptWebPush(Buffer.from('{}', 'utf8'), jmapKeys, { wrongDelimiter: 3 })],
      ['empty plaintext (all padding)', encryptWebPush(Buffer.alloc(0), jmapKeys, { padZeroBytes: 16 })],
      ['decrypted non-json', encryptWebPush(Buffer.from(secretMarker, 'utf8'), jmapKeys)],
      ['unsupported encoding', valid, 'gzip'],
      ['chained encoding', valid, 'aes128gcm, gzip'],
    ];

    for (const [label, body, enc] of badBodies) {
      const res = await postEncrypted(relay.base, `/api/push/jmap/${id}`, body, enc ?? 'aes128gcm');
      assert.equal(res.status, 400, `${label}: got ${res.status}`);
      assert.deepEqual(res.body, { error: 'Invalid JMAP push body' }, `${label}: leaked detail`);
    }

    // Over 64 KB encrypted body gets 413 before decrypting.
    const huge = await postEncrypted(relay.base, `/api/push/jmap/${id}`, Buffer.alloc(64 * 1024 + 1, 1));
    assert.equal(huge.status, 413);

    assert.equal(service.to('/enc-bad').length, 0);
    const logs = relay.logs();
    assert.ok(!logs.includes(secretMarker), 'decrypted content appeared in logs');
    assert.ok(!logs.includes(jmapKeys.auth), 'auth secret appeared in logs');
  });

  it('rate-limits failed encrypted pushes per sender address without blocking real pushes or encrypted verification', async () => {
    const own = await startRelay({
      env: {
        TRUST_PROXY: '1',
        PUSH_DECRYPT_FAIL_BURST: '3',
        PUSH_DECRYPT_FAIL_REFILL_MS: '60000',
        PUSH_SUBSCRIPTION_BURST: '2',
        PUSH_SUBSCRIPTION_REFILL_MS: '60000',
      },
    });
    try {
      const id = newId();
      const device = makeDevice();
      const reg = await postJson(own.base, '/api/push/register/unifiedpush', {
        subscriptionId: id,
        endpoint: service.url('/enc-limit'),
        keys: device.keys,
      });
      const jmapKeys = reg.body.jmapKeys as PublicJmapKeys;
      const spaces = encryptWebPush(Buffer.alloc(256, 0x20), jmapKeys, { recordSize: 4096 });
      const wrongKey = encryptWebPush(Buffer.from('{}', 'utf8'), publicJmapKeys(generateJmapKeys()), { recordSize: 4096 });
      const goodPush = encryptWebPush(Buffer.from(JSON.stringify(stateChange({ a: { EmailDelivery: 's1' } })), 'utf8'), jmapKeys);
      const goodVerify = encryptWebPush(Buffer.from(JSON.stringify(pushVerification('v-after-burst')), 'utf8'), jmapKeys);

      // Attacker at 203.0.113.50 exhausts its 3-token decrypt-failure burst.
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, spaces, 'aes128gcm', '203.0.113.50')).status, 400);
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, wrongKey, 'aes128gcm', '203.0.113.50')).status, 400);
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, spaces, 'aes128gcm', '203.0.113.50')).status, 400);

      // 4th attempt from the same sender address (even with a forged prefix) is held with 429 before decrypting.
      const held = await postEncrypted(own.base, `/api/push/jmap/${id}`, spaces, 'aes128gcm', '198.51.100.1, 203.0.113.50');
      assert.equal(held.status, 429);
      assert.ok(Number(held.retryAfter) >= 1);

      // The real mail server at another address still delivers to the SAME subscription with zero penalty.
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, goodPush, 'aes128gcm', '198.51.100.99')).status, 200);
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, goodPush, 'aes128gcm', '198.51.100.99')).status, 200);

      // Subscription's forwarding bucket (burst 2) is now empty -> 3rd StateChange gets 429,
      // but an encrypted PushVerification still passes with 200 just like a plain PushVerification.
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, goodPush, 'aes128gcm', '198.51.100.99')).status, 429);
      assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, goodVerify, 'aes128gcm', '198.51.100.99')).status, 200);
      assert.deepEqual((await getJson(own.base, `/api/push/verify/${id}`)).body, { verificationCode: 'v-after-burst' });

      // Good pushes never spend the sender address's decrypt-failure budget (10 good verifications > burst 3).
      for (let i = 0; i < 10; i++) {
        assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, goodVerify, 'aes128gcm', '198.51.100.99')).status, 200);
      }

      // Without X-Forwarded-For (loopback/proxy peer), there is no shared per-address bucket.
      for (let i = 0; i < 5; i++) {
        assert.equal((await postEncrypted(own.base, `/api/push/jmap/${id}`, wrongKey)).status, 400);
      }
    } finally {
      await own.stop();
    }
  });

  it('one subscriber with wrong keys does not stop another at the same mail server', async () => {
    const own = await startRelay({ env: { TRUST_PROXY: '1' } });
    try {
      const reg = async (p: string) => {
        const id = newId();
        const r = await postJson(own.base, '/api/push/register/unifiedpush', {
          subscriptionId: id,
          endpoint: service.url(p),
          keys: makeDevice().keys,
        });
        return { id, k: r.body.jmapKeys as PublicJmapKeys };
      };
      const mallory = await reg('/shared-mallory');
      const alice = await reg('/shared-alice');
      const wrong = publicJmapKeys(generateJmapKeys());
      const bad = encryptWebPush(Buffer.from(JSON.stringify(pushVerification('x'))), wrong);
      const codes: number[] = [];
      for (let i = 0; i < 31; i++) {
        codes.push((await postEncrypted(own.base, `/api/push/jmap/${mallory.id}`, bad, 'aes128gcm', '203.0.113.9')).status);
      }
      assert.deepEqual(codes.slice(-2), [400, 429]);
      const good = encryptWebPush(Buffer.from(JSON.stringify(stateChange({ a: { EmailDelivery: 's1' } }))), alice.k);
      const r = await postEncrypted(own.base, `/api/push/jmap/${alice.id}`, good, 'aes128gcm', '203.0.113.9');
      assert.equal(r.status, 200);
      assert.equal(service.to('/shared-alice').length, 1);

      // Bounded TokenBuckets drops oldest entries once full.
      const bounded = new TokenBuckets(() => 2, () => 60_000, 3);
      for (let i = 0; i < 6; i++) bounded.take(`k${i}`, 1000);
      assert.equal(bounded.size, 3);
      assert.equal(bounded.wait('k0', 1000), null);
    } finally {
      await own.stop();
    }
  });

  it('upgrades a store from before jmapKeys cleanly and keeps records readable on downgrade', async () => {
    const id = newId();
    const device = makeDevice();
    // Seed a pre-feature store without jmapKeys.
    const dataDir = seedStore({
      [id]: {
        kind: 'up',
        endpoint: service.url('/upgrade-up'),
        keys: device.keys,
        verificationCode: null,
        createdAt: Date.now(),
        lastPushAt: null,
        lastRegisteredAt: Date.now(),
      },
    });
    let r = await startRelay({ dataDir });
    try {
      // Plain push works immediately; encrypted push before re-register gets 400 cleanly.
      assert.equal((await postJson(r.base, `/api/push/jmap/${id}`, stateChange({ a: { EmailDelivery: 's1' } }))).status, 200);
      assert.equal(service.to('/upgrade-up').length, 1);
      const dummyEnc = encryptWebPush(Buffer.from('{}', 'utf8'), publicJmapKeys(generateJmapKeys()));
      assert.equal((await postEncrypted(r.base, `/api/push/jmap/${id}`, dummyEnc)).status, 400);

      // Re-registering adds jmapKeys without losing the record or timestamps.
      const reg = await postJson(r.base, '/api/push/register/unifiedpush', {
        subscriptionId: id,
        endpoint: service.url('/upgrade-up'),
        keys: device.keys,
      });
      assert.equal(reg.status, 200);
      const jmapKeys = reg.body.jmapKeys as PublicJmapKeys;
      assert.ok(jmapKeys.p256dh && jmapKeys.auth);

      // Restart (clean stop folds journal into subscriptions.json) and verify encrypted push still works.
      r = await r.restart();
      const enc = encryptWebPush(Buffer.from(JSON.stringify(emailPush('a', ['e7'])), 'utf8'), jmapKeys);
      assert.equal((await postEncrypted(r.base, `/api/push/jmap/${id}`, enc)).status, 200);
      assert.equal(service.to('/upgrade-up').length, 2);
      assert.deepEqual(JSON.parse(device.decrypt(service.to('/upgrade-up')[1].body)).emailIds, ['e7']);

      // Clean stop leaves a plain JSON subscriptions.json (no journal) that today's relay reads whole.
      await r.stop();
      assert.equal(fs.existsSync(`${dataDir}/subscriptions.journal`), false);
      const snapshot = JSON.parse(fs.readFileSync(`${dataDir}/subscriptions.json`, 'utf8'));
      assert.equal(snapshot.records[id].kind, 'up');
      assert.ok(snapshot.records[id].jmapKeys?.d);
      assert.equal(storedRecords(dataDir)[id].endpoint, service.url('/upgrade-up'));
    } finally {
      if (!r.exited()) await r.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('treats an invalid stored key (zero, too large, broken) as absent: 400 on encrypted push and fresh key on re-register', async () => {
    const auth = crypto.randomBytes(16).toString('base64url');
    const p256Order = Buffer.from('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551', 'hex').toString('base64url');
    const brokenCases: Array<[string, unknown]> = [
      ['zero scalar', { d: Buffer.alloc(32, 0).toString('base64url'), auth }],
      ['scalar equal to group order', { d: p256Order, auth }],
      ['all-0xff scalar', { d: Buffer.alloc(32, 0xff).toString('base64url'), auth }],
      ['truncated scalar', { d: 'short', auth }],
      ['non-object', 'not-a-key'],
    ];

    for (const [label, badKey] of brokenCases) {
      assert.equal(isValidStoredJmapKeys(badKey), false, `expected invalid: ${label}`);
    }

    const device = makeDevice();
    const now = Date.now();
    const seeded: Record<string, any> = {};
    const ids = brokenCases.map(([label, badKey], idx) => {
      const id = newId();
      seeded[id] = {
        kind: 'up',
        endpoint: service.url(`/broken-key-${idx}`),
        keys: device.keys,
        verificationCode: null,
        createdAt: now,
        lastPushAt: null,
        lastRegisteredAt: now,
        jmapKeys: badKey,
      };
      return { id, label, idx };
    });

    const dataDir = seedStore(seeded);
    const r = await startRelay({ dataDir });
    try {
      const dummyEnc = encryptWebPush(Buffer.from('{}', 'utf8'), publicJmapKeys(generateJmapKeys()));
      for (const { id, label, idx } of ids) {
        // Encrypted push gets 400 (never 500) before re-registration.
        const badRes = await postEncrypted(r.base, `/api/push/jmap/${id}`, dummyEnc);
        assert.equal(badRes.status, 400, `${label}: expected 400, got ${badRes.status}`);
        assert.deepEqual(badRes.body, { error: 'Invalid JMAP push body' });

        // Re-registration generates a new valid key pair and replaces the broken one.
        const reg = await postJson(r.base, '/api/push/register/unifiedpush', {
          subscriptionId: id,
          endpoint: service.url(`/broken-key-${idx}`),
          keys: device.keys,
        });
        assert.equal(reg.status, 200, `${label}: re-register got ${reg.status}`);
        const freshKeys = reg.body.jmapKeys as PublicJmapKeys;
        assert.equal(Buffer.from(freshKeys.p256dh, 'base64url').length, 65);
        assert.equal(Buffer.from(freshKeys.auth, 'base64url').length, 16);

        // Subsequent encrypted push works with the fresh key.
        const enc = encryptWebPush(Buffer.from(JSON.stringify(stateChange({ a: { EmailDelivery: `ok-${idx}` } })), 'utf8'), freshKeys);
        const okRes = await postEncrypted(r.base, `/api/push/jmap/${id}`, enc);
        assert.equal(okRes.status, 200, `${label}: push after heal got ${okRes.status}`);
        assert.equal(service.to(`/broken-key-${idx}`).length, 1);
      }
    } finally {
      await r.stop();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
