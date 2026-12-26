import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { isForwardableBody, subOf, toForwardPayload } from './payload.js';

const SUB = subOf('subscription-id-0001');

describe('toForwardPayload', () => {
  it('wraps a StateChange as the legacy ping and names the first account', () => {
    const payload = toForwardPayload(
      { '@type': 'StateChange', changed: { acc1: { EmailDelivery: 's1' } } },
      'Work',
      SUB,
    );
    assert.deepEqual(payload, {
      kind: 'jmap-state-change',
      accountLabel: 'Work',
      accountId: 'acc1',
      emailIds: [],
      changed: { acc1: { EmailDelivery: 's1' } },
      sub: SUB,
    });
  });

  it('names the registration by a hash of its id, never by the id', () => {
    assert.match(SUB, /^[A-Za-z0-9_-]{22}$/);
    assert.notEqual(subOf('subscription-id-0002'), SUB);
    assert.equal(SUB.includes('subscription'), false);
  });

  it('forwards only the ids of an EmailPush, never other properties', () => {
    const payload = toForwardPayload(
      {
        '@type': 'EmailPush',
        accountId: 'acc1',
        state: 's9',
        emails: [
          { id: 'm1', threadId: 't1', subject: 'secret', from: [{ email: 'a@b' }] },
          { id: 'm2' },
          { threadId: 'no-id' },
          null as unknown as Record<string, unknown>,
        ],
      },
      undefined,
      SUB,
    );
    assert.deepEqual(payload, {
      kind: 'jmap-email-push',
      accountLabel: '',
      accountId: 'acc1',
      emailIds: ['m1', 'm2'],
      changed: { acc1: { EmailDelivery: 's9' } },
      sub: SUB,
    });
    assert.equal(JSON.stringify(payload).includes('secret'), false);
  });

  it('synthesizes an empty state when the EmailPush carries none', () => {
    const payload = toForwardPayload(
      { '@type': 'EmailPush', accountId: 'acc1', emails: [{ id: 'm1' }] },
      '',
      SUB,
    );
    assert.deepEqual(payload.changed, { acc1: { EmailDelivery: '' } });
  });
});

describe('payload limits', () => {
  const body = (emails: unknown[]) => ({ '@type': 'EmailPush', accountId: 'a', emails, state: 's' }) as never;

  it('fits a push however many ids the server sent, keeping the newest', () => {
    const ids = Array.from({ length: 3000 }, (_, i) => `e${i}`);
    const payload = toForwardPayload(body(ids.map((id) => ({ id }))), 'label', SUB);
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3000);
    assert.equal(payload.emailIds.at(-1), 'e2999');
    assert.ok(payload.emailIds.length > 100);
    assert.equal(payload.sub, SUB);
  });

  it('drops ids and accounts that are not JMAP ids', () => {
    const payload = toForwardPayload(body([{ id: 'good_1-A' }, { id: '<script>' }, { id: 'x'.repeat(300) }, { id: 5 }, null]), '', SUB);
    assert.deepEqual(payload.emailIds, ['good_1-A']);
    const state = toForwardPayload({
      '@type': 'StateChange',
      changed: {
        'bad id': { EmailDelivery: 's' },
        a: { EmailDelivery: 's1', 'Not A Type': 's', Email: 5, Mailbox: 'x'.repeat(300) },
        b: 'nonsense',
      },
    } as never, '', SUB);
    assert.deepEqual(state.changed, { a: { EmailDelivery: 's1' } });
    assert.equal(state.accountId, 'a');
  });

  it('fits a push however many accounts changed, keeping the ones with new mail', () => {
    const changed: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 500; i++) changed[`quiet${i}`] = { Email: `state${i}`, Mailbox: `state${i}` };
    changed.mail = { EmailDelivery: 's' };
    const payload = toForwardPayload({ '@type': 'StateChange', changed } as never, '', SUB);
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 3000);
    assert.equal(payload.changed.mail.EmailDelivery, 's');
  });

  it('takes no longer for a push that names thousands of accounts', () => {
    const changed: Record<string, Record<string, string>> = {};
    for (let i = 0; i < 4000; i++) changed[`a${i.toString(36)}`] = { E: '' };
    changed.mail = { EmailDelivery: 's' };
    const started = process.cpuUsage();
    const payload = toForwardPayload({ '@type': 'StateChange', changed } as never, '', SUB);
    const spent = process.cpuUsage(started);
    assert.ok((spent.user + spent.system) / 1000 < 1000, `${(spent.user + spent.system) / 1000} ms of CPU`);
    assert.equal(payload.changed.mail.EmailDelivery, 's');
    // Filled up to the limit: one more account of this size would not fit.
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    assert.ok(bytes <= 3000 && bytes > 2980, `${bytes} bytes`);
  });

  it('fits a push however many types one account has, keeping new mail', () => {
    const types: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) types[`T${i.toString(2).replaceAll('0', 'a').replaceAll('1', 'b')}`] = 's';
    types.EmailDelivery = 'new';
    const payload = toForwardPayload({ '@type': 'StateChange', changed: { a: types } } as never, '', SUB);
    const bytes = Buffer.byteLength(JSON.stringify(payload));
    assert.ok(bytes <= 3000 && bytes > 2950, `${bytes} bytes`);
    assert.equal(payload.changed.a.EmailDelivery, 'new');
  });

  it('leaves out an account called __proto__', () => {
    const body = JSON.parse('{"@type":"StateChange","changed":{"__proto__":{"Email":"s"},"a":{"Email":"s"}}}');
    const payload = toForwardPayload(body, '', SUB);
    assert.equal(Object.getPrototypeOf(payload.changed), Object.prototype);
    assert.deepEqual(Object.keys(payload.changed), ['a']);
  });

  it('names the account with new mail when others changed too', () => {
    const payload = toForwardPayload({
      '@type': 'StateChange',
      changed: { a: { Mailbox: 's' }, b: { EmailDelivery: 's' } },
    } as never, '', SUB);
    assert.equal(payload.accountId, 'b');
    assert.deepEqual(Object.keys(payload.changed), ['a', 'b']);
  });

  it('caps a long label from a record stored before the limit', () => {
    const payload = toForwardPayload({ '@type': 'StateChange', changed: { a: { EmailDelivery: 's' } } } as never, 'x'.repeat(5000), SUB);
    assert.equal(payload.accountLabel.length, 120);
  });
});

describe('isForwardableBody', () => {
  it('accepts StateChange and well-formed EmailPush bodies', () => {
    assert.equal(isForwardableBody({ '@type': 'StateChange', changed: {} }), true);
    assert.equal(isForwardableBody({ '@type': 'EmailPush', accountId: 'a', emails: [] }), true);
  });

  it('rejects verification pings, malformed EmailPush and unknown types', () => {
    assert.equal(isForwardableBody({ '@type': 'PushVerification', verificationCode: 'x' }), false);
    assert.equal(isForwardableBody({ '@type': 'EmailPush', emails: [] }), false);
    assert.equal(isForwardableBody({ '@type': 'EmailPush', accountId: 'a', emails: 'nope' }), false);
    assert.equal(isForwardableBody({ '@type': 'CalendarAlert' }), false);
    assert.equal(isForwardableBody(null), false);
  });
});
