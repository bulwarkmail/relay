import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { fcmPriority, isSenderMismatch, MAX_PROJECT_CACHE, resetFcmState, sendFcmPush } from './fcm.js';
import type { DeliveryOptions } from './forward-policy.js';
import type { FcmSubscriptionRecord, ForwardPayload } from './types.js';

const payload = {
  kind: 'state',
  accountLabel: 'a',
  accountId: 'a',
  emailIds: [],
  changed: {},
} as unknown as ForwardPayload;
const high: DeliveryOptions = { urgency: 'high' };

function record(token: string): FcmSubscriptionRecord {
  return { kind: 'fcm', fcmToken: token } as unknown as FcmSubscriptionRecord;
}

function account(projectId: string) {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  return {
    type: 'service_account',
    project_id: projectId,
    private_key_id: `${projectId}-key`,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: `relay@${projectId}.iam.gserviceaccount.com`,
    token_uri: 'https://oauth.test/token',
  };
}

// Each fake project accepts only its own tokens ("<project>:<id>"), like FCM.
const sends: string[] = [];
const priorities: string[] = [];
const realFetch = globalThis.fetch;
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-fcm-'));
  fs.writeFileSync(path.join(dir, 'fcm-service-account.json'), JSON.stringify(account('new-project')));
  fs.writeFileSync(path.join(dir, 'fcm-service-account-old.json'), JSON.stringify(account('old-project')));
  process.env.PUSH_DATA_DIR = dir;
  delete process.env.FCM_SERVICE_ACCOUNT_JSON;
  resetFcmState();
  sends.length = 0;
  priorities.length = 0;
  globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === 'https://oauth.test/token') {
      return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
    }
    const project = decodeURIComponent(url.match(/projects\/([^/]+)\/messages:send/)![1]);
    const token = JSON.parse(String(init!.body)).message.token as string;
    sends.push(project);
    priorities.push(JSON.parse(String(init!.body)).message.android.priority as string);
    if (token.startsWith(`${project}:`)) {
      return new Response(JSON.stringify({ name: 'm' }), { status: 200 });
    }
    return new Response(
      JSON.stringify({ error: { code: 403, status: 'PERMISSION_DENIED', message: 'SenderId mismatch' } }),
      { status: 403 },
    );
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('sendFcmPush across Firebase projects', () => {
  it('sends a new-project token through the main account only', async () => {
    const result = await sendFcmPush(record('new-project:1'), payload, high);
    assert.equal(result.ok, true);
    assert.deepEqual(sends, ['new-project']);
  });

  it('falls back to the old project on a sender mismatch, then goes there first', async () => {
    const first = await sendFcmPush(record('old-project:1'), payload, high);
    assert.equal(first.ok, true);
    assert.deepEqual(sends, ['new-project', 'old-project']);

    sends.length = 0;
    const second = await sendFcmPush(record('old-project:1'), payload, high);
    assert.equal(second.ok, true);
    assert.deepEqual(sends, ['old-project']);
  });

  it('reports the failure when no project takes the token', async () => {
    const result = await sendFcmPush(record('third-project:1'), payload, high);
    assert.equal(result.ok, false);
    assert.equal(result.status, 403);
    assert.deepEqual(sends, ['new-project', 'old-project']);
  });

  it('falls back when FCM reports SENDER_ID_MISMATCH only in error details', async () => {
    globalThis.fetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === 'https://oauth.test/token') {
        return new Response(JSON.stringify({ access_token: 't', expires_in: 3600 }), { status: 200 });
      }
      const project = decodeURIComponent(url.match(/projects\/([^/]+)\/messages:send/)![1]);
      sends.push(project);
      if (project === 'new-project') {
        return new Response(
          JSON.stringify({
            error: {
              code: 403,
              status: 'PERMISSION_DENIED',
              message: 'The authenticated sender ID is different from the sender ID for the registration token.',
              details: [{ '@type': 'type.googleapis.com/google.firebase.fcm.v1.FcmError', errorCode: 'SENDER_ID_MISMATCH' }],
            },
          }),
          { status: 403 },
        );
      }
      return new Response(JSON.stringify({ name: 'm' }), { status: 200 });
    }) as typeof fetch;

    const result = await sendFcmPush(record('old-project:2'), payload, high);
    assert.equal(result.ok, true);
    assert.deepEqual(sends, ['new-project', 'old-project']);
  });

  it('evicts the oldest token from the project cache once it reaches its bound', async () => {
    // Remember old-project:0, then fill the cache past its bound with other tokens.
    assert.equal((await sendFcmPush(record('old-project:0'), payload, high)).ok, true);
    for (let i = 1; i <= MAX_PROJECT_CACHE; i++) {
      await sendFcmPush(record(`new-project:${i}`), payload, high);
    }
    sends.length = 0;
    assert.equal((await sendFcmPush(record('old-project:0'), payload, high)).ok, true);
    // Evicted, so it falls back from the main project again instead of growing forever.
    assert.deepEqual(sends, ['new-project', 'old-project']);
  });
});

describe('FCM priority', () => {
  it('is HIGH for new mail only', () => {
    assert.equal(fcmPriority('high'), 'HIGH');
    assert.equal(fcmPriority('normal'), 'NORMAL');
    assert.equal(fcmPriority('low'), 'NORMAL');
    assert.equal(fcmPriority('very-low'), 'NORMAL');
  });

  it('goes out with the push', async () => {
    await sendFcmPush(record('new-project:1'), payload, high);
    await sendFcmPush(record('new-project:1'), payload, { urgency: 'normal' });
    assert.deepEqual(priorities, ['HIGH', 'NORMAL']);
  });
});

describe('isSenderMismatch', () => {
  it('matches FCM\'s answers for a token of another project', () => {
    assert.equal(isSenderMismatch(403, 'PERMISSION_DENIED', 'SenderId mismatch'), true);
    assert.equal(isSenderMismatch(403, 'SENDER_ID_MISMATCH', ''), true);
    assert.equal(isSenderMismatch(403, 'PERMISSION_DENIED', 'The caller does not have permission'), false);
    assert.equal(isSenderMismatch(404, 'NOT_FOUND', 'SenderId mismatch'), false);
  });
});

describe('cached FCM access token recovery', () => {
  const realNow = performance.now.bind(performance);
  const later = (ms: number) => mock.method(performance, 'now', () => realNow() + ms);
  afterEach(() => mock.restoreAll());

  it('does not ask for a new token with every push when Google refuses them all', async () => {
    let minted = 0;
    globalThis.fetch = (async (input: string | URL) => {
      if (String(input) !== 'https://oauth.test/token') return new Response('{}', { status: 401 });
      minted++;
      return new Response(JSON.stringify({ access_token: `tok-${minted}`, expires_in: 3600 }), { status: 200 });
    }) as typeof fetch;

    for (let i = 0; i < 5; i++) await sendFcmPush(record('new-project:1'), payload, high);
    assert.equal(minted, 1);
    later(61_000);
    for (let i = 0; i < 5; i++) await sendFcmPush(record('new-project:1'), payload, high);
    assert.equal(minted, 2);
  });

  it('re-mints and retries once when a cached token is rejected with 401', async () => {
    let minted = 0;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth.test/token') {
        minted++;
        return new Response(JSON.stringify({ access_token: `tok-${minted}`, expires_in: 3600 }), { status: 200 });
      }
      const auth = new Headers(init?.headers).get('authorization');
      if (minted === 1 && auth === 'Bearer tok-1') {
        // First push uses tok-1 fine; afterwards tok-1 is revoked.
        if (sends.length === 0) {
          sends.push('ok-1');
          return new Response(JSON.stringify({ name: 'm1' }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'revoked' } }), { status: 401 });
      }
      if (auth === 'Bearer tok-2') {
        sends.push('ok-2');
        return new Response(JSON.stringify({ name: 'm2' }), { status: 200 });
      }
      return new Response('{}', { status: 401 });
    }) as typeof fetch;

    assert.equal((await sendFcmPush(record('new-project:1'), payload, high)).ok, true);
    later(61_000);
    const second = await sendFcmPush(record('new-project:1'), payload, high);
    assert.equal(second.ok, true);
    assert.equal(minted, 2);
    assert.deepEqual(sends, ['ok-1', 'ok-2']);
  });
});
