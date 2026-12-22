// A phone registered twice for one login (an earlier install left its
// subscription on the mail server) gets every push twice. Both carry the same
// apns-collapse-id, so Apple shows one notification (bulwarkmail/native#261).
// Anything that isn't the same message must keep a notification of its own.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  apnsKeyPem, emailPush, newId, postJson, startFakeApns, startRelay, stateChange, type FakeApns, type RunningRelay,
} from './test-support/harness.js';

const SERVER = '203.0.113.10';
let apns: FakeApns;
let relay: RunningRelay;

before(async () => {
  apns = await startFakeApns();
  relay = await startRelay({
    env: {
      APNS_KEY: apnsKeyPem(), APNS_KEY_ID: 'KEYID12345', APNS_TEAM_ID: 'TEAM123456', APNS_ORIGIN: apns.origin, TRUST_PROXY: '1',
    },
  });
});

after(async () => {
  await relay.stop();
  await apns.close();
});

async function register(label: string | null = 'ada@example.org', deviceToken = 'ab'.repeat(32)): Promise<string> {
  const subscriptionId = newId();
  const res = await postJson(relay.base, '/api/push/register/apns', {
    subscriptionId, deviceToken, environment: 'production', ...(label ? { accountLabel: label } : {}),
  });
  assert.equal(res.status, 200);
  return subscriptionId;
}

/** Sends a push as the mail server at `from` and returns the id Apple got. */
async function collapseIdOf(subscriptionId: string, body: unknown, from: string | null = SERVER): Promise<string | undefined> {
  const seen = apns.requests.length;
  const res = await fetch(`${relay.base}/api/push/jmap/${subscriptionId}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(from ? { 'x-forwarded-for': from } : {}) },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  assert.equal(apns.requests.length, seen + 1, 'the push went out');
  return apns.requests[seen].headers['apns-collapse-id'] as string | undefined;
}

describe('apns-collapse-id', () => {
  it('is the same for one message through two registrations, whatever the order of its ids', async () => {
    const [first, second] = [await register(), await register()];
    const id = await collapseIdOf(first, emailPush('c', ['e1', 'e2'], 's9'));
    assert.match(String(id), /^[\w-]{43}$/);
    assert.equal(await collapseIdOf(second, emailPush('c', ['e2', 'e1'], 's9')), id);
  });

  it('differs for other mail, another account, login, state or mail server', async () => {
    const [mine, other] = [await register(), await register('bob@example.org')];
    const ids = [
      await collapseIdOf(mine, emailPush('c', ['e1'], 's9')),
      await collapseIdOf(mine, emailPush('c', ['e2'], 's9')),
      await collapseIdOf(mine, emailPush('c', ['e1', 'e2'], 's9')),
      await collapseIdOf(mine, emailPush('d', ['e1'], 's9')),
      await collapseIdOf(mine, emailPush('c', ['e1'], 's10')),
      // Same login, account and message ids: servers count from the start.
      await collapseIdOf(mine, emailPush('c', ['e1'], 's9'), '203.0.113.11'),
      await collapseIdOf(mine, emailPush('c', ['e1'], 's9'), '2001:db8::1'),
      await collapseIdOf(mine, emailPush('c', ['e1'], 's9'), '2001:db8::2'),
      await collapseIdOf(other, emailPush('c', ['e1'], 's9')),
    ];
    assert.ok(ids.every(Boolean));
    assert.equal(new Set(ids).size, ids.length);
  });

  it('is left out where messages could not be told apart', async () => {
    const mine = await register();
    assert.equal(await collapseIdOf(mine, stateChange({ c: { EmailDelivery: 's9' } })), undefined);
    assert.equal(await collapseIdOf(mine, emailPush('c', [], 's9')), undefined);
    assert.equal(await collapseIdOf(mine, emailPush('c', ['e1'], '')), undefined);
    assert.equal(await collapseIdOf(mine, emailPush('c', ['e1'], 's9'), null), undefined);
    assert.equal(await collapseIdOf(mine, emailPush('c', ['e1'], 's9'), '10.0.0.5'), undefined);
    assert.equal(await collapseIdOf(await register(null), emailPush('c', ['e1'], 's9')), undefined);
  });

  it('keeps two servers with the same login on one phone registered side by side', async () => {
    const [a, b] = [await register(), await register()];
    assert.ok(await collapseIdOf(a, emailPush('c', ['e1'], 's9'), '203.0.113.10'));
    assert.ok(await collapseIdOf(b, emailPush('c', ['e1'], 's9'), '203.0.113.11'));
  });
});
