import { createHash } from 'node:crypto';
import type { EmailPush, ForwardPayload, StateChange } from './types.js';

// Below what any transport carries: Web Push about 3990 bytes once encrypted,
// FCM 4000, APNs 4096 with its own wrapper around this.
const MAX_PAYLOAD_BYTES = 3000;
const MAX_LABEL_CHARS = 120;
const JMAP_ID = /^[A-Za-z0-9_-]{1,255}$/;
const DATA_TYPE = /^[A-Za-z]{1,64}$/;
// Stalwart's states are a few letters and digits, the legacy proxy's g<n>r<n>.
// Clients treat a state as opaque and fetch anyway, so one that isn't like these
// is left out and the ping goes without it.
const STATE = /^[A-Za-z0-9_-]{1,64}$/;

function isOversized(payload: ForwardPayload): boolean {
  return Buffer.byteLength(JSON.stringify(payload)) > MAX_PAYLOAD_BYTES;
}

// Only what JMAP says can be in there. Anyone who knows a subscription id can
// post here, and this goes on to the device as is. An account whose states were
// all left out stays, with nothing under it: it still has a change to announce.
function cleanChanged(changed: unknown): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  if (!changed || typeof changed !== 'object') return out;
  for (const [account, types] of Object.entries(changed)) {
    // Written to a plain object, `__proto__` would set its prototype, not a key.
    if (account === '__proto__' || !JMAP_ID.test(account) || !types || typeof types !== 'object') continue;
    const kept: Record<string, string> = {};
    let leftOut = false;
    for (const [type, state] of Object.entries(types)) {
      if (!DATA_TYPE.test(type) || typeof state !== 'string') continue;
      if (STATE.test(state)) kept[type] = state;
      else leftOut = true;
    }
    if (Object.keys(kept).length > 0 || leftOut) out[account] = kept;
  }
  return out;
}

const hasNewMail = (types: Record<string, string>) => 'EmailDelivery' in types;

// As many of one account's types as fit, new mail first.
function fittingTypes(payload: ForwardPayload, [account, types]: [string, Record<string, string>]): Record<string, string> {
  const ordered = Object.entries(types).sort(([a], [b]) => Number(b === 'EmailDelivery') - Number(a === 'EmailDelivery'));
  let bytes = Buffer.byteLength(JSON.stringify({ ...payload, changed: { [account]: {} } }));
  let count = 0;
  for (const [type, state] of ordered) {
    bytes += Buffer.byteLength(`${JSON.stringify(type)}:${JSON.stringify(state)}`) + (count > 0 ? 1 : 0);
    if (bytes > MAX_PAYLOAD_BYTES) break;
    count++;
  }
  return Object.fromEntries(ordered.slice(0, count));
}

// A push that won't fit is refused whole by the service, which loses the alert.
// Older ids go first (the worker names the last), then accounts without new mail.
function fit(payload: ForwardPayload): ForwardPayload {
  while (isOversized(payload) && payload.emailIds.length > 1) {
    payload.emailIds = payload.emailIds.slice(Math.ceil(payload.emailIds.length / 8));
  }
  if (!isOversized(payload)) return payload;
  const entries = Object.entries(payload.changed);
  const mail = entries.filter(([, types]) => hasNewMail(types));
  const rest = entries.filter(([, types]) => !hasNewMail(types));
  const ordered = [...mail, ...rest];
  // What the push takes without any account; each account adds its own text and,
  // after the first, a comma. Counted once per account, however many a push names.
  let bytes = Buffer.byteLength(JSON.stringify({ ...payload, changed: {} }));
  let count = 0;
  for (const [account, types] of ordered) {
    bytes += Buffer.byteLength(`${JSON.stringify(account)}:${JSON.stringify(types)}`) + (count > 0 ? 1 : 0);
    if (count > 0 && bytes > MAX_PAYLOAD_BYTES) break;
    count++;
  }
  payload.changed = Object.fromEntries(ordered.slice(0, count));
  // One account with so many types that it doesn't fit by itself.
  if (count === 1 && isOversized(payload)) payload.changed = { [ordered[0][0]]: fittingTypes(payload, ordered[0]) };
  return payload;
}

/**
 * Which registration a push is for, in a form the device can compare with its
 * own ids: the first 16 bytes of SHA-256 over the subscription id, base64url.
 * Never the id itself, which the push service can read on FCM, APNs and
 * UnifiedPush without keys, and which is what registers and deletes a record.
 */
export function subOf(subscriptionId: string): string {
  return createHash('sha256').update(subscriptionId, 'utf8').digest().subarray(0, 16).toString('base64url');
}

// Turn a JMAP push body into the device payload. Deliberately content-blind:
// even if a client asked the server for subjects or senders in its EmailPush
// config, only the message ids leave the relay. The device fetches the rest
// over its own JMAP session. `sub` is subOf(the record's id); it counts in
// what has to fit, and is never trimmed.
export function toForwardPayload(
  body: StateChange | EmailPush,
  accountLabel: string | undefined,
  sub: string,
): ForwardPayload {
  const label = (accountLabel ?? '').slice(0, MAX_LABEL_CHARS);
  if (body['@type'] === 'EmailPush') {
    const emailIds = (Array.isArray(body.emails) ? body.emails : [])
      .map((email) => (email && typeof email.id === 'string' && JMAP_ID.test(email.id) ? email.id : null))
      .filter((id): id is string => id !== null);
    const accountId = typeof body.accountId === 'string' && JMAP_ID.test(body.accountId) ? body.accountId : '';
    // Synthesize the legacy state-change shape so an older service worker or
    // app build that keys on `changed` still resolves the right account. The key
    // stays; a state that isn't one goes out empty, like a missing one.
    const changed: Record<string, Record<string, string>> = accountId
      ? { [accountId]: { EmailDelivery: typeof body.state === 'string' && STATE.test(body.state) ? body.state : '' } }
      : {};
    return fit({ kind: 'jmap-email-push', accountLabel: label, accountId, emailIds, changed, sub });
  }
  const changed = cleanChanged(body.changed);
  // For a client that looks at one account only: the one with new mail. A batch
  // can hold several (the user's own and their groups'), so `changed` keeps them.
  const accounts = Object.entries(changed);
  const accountId = (accounts.find(([, types]) => hasNewMail(types)) ?? accounts[0])?.[0] ?? '';
  return fit({ kind: 'jmap-state-change', accountLabel: label, accountId, emailIds: [], changed, sub });
}

export function isForwardableBody(body: unknown): body is StateChange | EmailPush {
  if (!body || typeof body !== 'object') return false;
  const type = (body as { '@type'?: unknown })['@type'];
  if (type === 'StateChange') return true;
  if (type === 'EmailPush') {
    const b = body as { accountId?: unknown; emails?: unknown };
    return typeof b.accountId === 'string' && Array.isArray(b.emails);
  }
  return false;
}
