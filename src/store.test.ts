import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { subscriptionStore } from './store.js';
import { seedStore, storedRecords } from './test-support/harness.js';

const DAY = 24 * 60 * 60 * 1000;

describe('the expiry sweep', () => {
  it('drops records that expired while the relay ran, from memory and from the disk', async () => {
    const now = Date.now();
    const record = (fields: Record<string, unknown>) => ({
      kind: 'up',
      endpoint: 'https://push.example.org/x',
      keys: null,
      verificationCode: null,
      createdAt: now,
      lastPushAt: null,
      lastRegisteredAt: now,
      ...fields,
    });
    const dataDir = seedStore({ neverused1: record({}), delivered1: record({ lastPushAt: now }) });
    process.env.PUSH_DATA_DIR = dataDir;
    await subscriptionStore.load();
    assert.equal(await subscriptionStore.size(), 2);
    assert.equal(await subscriptionStore.sweep(now + 6 * DAY), 0, 'nothing is due after six days');
    assert.equal(await subscriptionStore.sweep(now + 8 * DAY), 1, 'the record that never worked is due after seven');
    assert.equal(await subscriptionStore.size(), 1);
    assert.deepEqual(Object.keys(storedRecords(dataDir)), ['delivered1']);
    assert.equal(await subscriptionStore.sweep(now + 91 * DAY), 1, 'the other one after ninety');
    assert.equal(await subscriptionStore.size(), 0);
    assert.deepEqual(storedRecords(dataDir), {});
  });
});

describe('a verification code that arrives while the record is being written', () => {
  it('stays', async () => {
    const id = 'inflight1';
    const record = { kind: 'up' as const, endpoint: 'https://push.example.org/y', keys: null, verificationCode: 'first', createdAt: Date.now(), lastPushAt: null };
    await subscriptionStore.put(id, record);
    const current = (await subscriptionStore.get(id))!;
    const writing = subscriptionStore.updateIfCurrent(id, current, (next) => { next.lastPushAt = Date.now(); return true; });
    await new Promise((resolve) => setImmediate(resolve));
    await subscriptionStore.setVerificationCode(id, current, 'arrived-meanwhile');
    await writing;
    assert.equal(current.verificationCode, 'arrived-meanwhile');
    assert.ok(current.lastPushAt);
  });
});

describe('a re-registration racing a push or verification poll', () => {
  it('keeps lastPushAt and codeCollectedAt set while the registration was queued', async () => {
    const id = 'racelive1';
    const createdAt = Date.now() - 2 * 60 * 60 * 1000;
    const initial = {
      kind: 'up' as const,
      endpoint: 'https://push.example.org/old',
      keys: null,
      verificationCode: 'vcode',
      createdAt,
      lastPushAt: null,
      lastRegisteredAt: createdAt,
    };
    await subscriptionStore.put(id, initial);
    const current = (await subscriptionStore.get(id))!;
    const pushedAt = Date.now();
    const collectedAt = Date.now() - 1000;
    const updating = subscriptionStore.updateIfCurrent(id, current, (next) => {
      next.lastPushAt = pushedAt;
      next.codeCollectedAt = collectedAt;
      return true;
    });
    const registering = subscriptionStore.put(id, {
      kind: 'up',
      endpoint: 'https://push.example.org/new',
      keys: null,
      verificationCode: null,
      createdAt: Date.now(),
      lastPushAt: null,
      lastRegisteredAt: Date.now(),
    });
    await Promise.all([updating, registering]);
    const stored = (await subscriptionStore.get(id))!;
    assert.equal(stored.endpoint, 'https://push.example.org/new');
    assert.equal(stored.createdAt, createdAt);
    assert.equal(stored.lastPushAt, pushedAt);
    assert.equal(stored.codeCollectedAt, collectedAt);
  });
});
