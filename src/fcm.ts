import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { failureReason, forwardTimeoutMs, type SendResult } from './forward-result.js';
import { parseRetryAfter, type DeliveryOptions, type Urgency } from './forward-policy.js';
import type { FcmSubscriptionRecord, ForwardPayload } from './types.js';

interface ServiceAccount {
  type: string;
  project_id: string;
  private_key_id: string;
  private_key: string;
  client_email: string;
  token_uri: string;
}

/**
 * One Firebase project the relay can send through. A token only works with
 * the project of the app that issued it, so the relay keeps a project per
 * app generation: the main service account (FCM_SERVICE_ACCOUNT_JSON or
 * fcm-service-account.json) and any fcm-service-account-<name>.json next to
 * it, e.g. the old project while installed apps still hold its tokens.
 */
interface FcmProject {
  account: ServiceAccount;
  // expiresAt uses performance.now() so a backward wall-clock jump cannot extend
  // a cached token past Google's expiry.
  accessToken: { token: string; mintedAt: number; expiresAt: number } | null;
}

// A refused token is replaced only once it is this old: Google refusing every
// token (a key taken back) would otherwise mean a new one with every push.
const REMINT_MIN_MS = 60_000;

let cachedProjects: FcmProject[] | null = null;

/** The project that last accepted each token, so it is tried first. */
const projectForToken = new Map<string, string>();
// Bounded like the subscription store: rotated, expired and deleted tokens
// never leave here on their own.
export const MAX_PROJECT_CACHE = 50_000;

async function readAccount(filePath: string): Promise<ServiceAccount> {
  return JSON.parse(await fs.readFile(filePath, 'utf8')) as ServiceAccount;
}

async function loadProjects(): Promise<FcmProject[]> {
  if (cachedProjects) return cachedProjects;
  const dir = process.env.PUSH_DATA_DIR ?? './data';

  const inline = process.env.FCM_SERVICE_ACCOUNT_JSON;
  let main: ServiceAccount;
  if (inline && inline.trim().startsWith('{')) {
    main = JSON.parse(inline) as ServiceAccount;
  } else {
    main = await readAccount(
      inline && inline.trim().length > 0 ? inline : path.join(dir, 'fcm-service-account.json'),
    );
  }

  const extraFiles = (await fs.readdir(dir).catch(() => [] as string[]))
    .filter((f) => /^fcm-service-account-.+\.json$/.test(f))
    .sort();
  const accounts = [main];
  for (const f of extraFiles) {
    const account = await readAccount(path.join(dir, f));
    if (!accounts.some((a) => a.project_id === account.project_id)) accounts.push(account);
  }
  cachedProjects = accounts.map((account) => ({ account, accessToken: null }));
  return cachedProjects;
}

/** Whether this relay has a Firebase project to send through. */
export async function isFcmConfigured(): Promise<boolean> {
  return loadProjects().then(() => true, () => false);
}

/** Test hook: forget loaded accounts, tokens and which project took which token. */
export function resetFcmState(): void {
  cachedProjects = null;
  projectForToken.clear();
}

function base64url(buf: Buffer | string): string {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function mintAccessToken(
  project: FcmProject,
  signal: AbortSignal,
): Promise<{ token: string; mintedAt: number }> {
  const monoNow = performance.now();
  if (project.accessToken && project.accessToken.expiresAt - 60_000 > monoNow) {
    return project.accessToken;
  }

  const { account } = project;
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header = { alg: 'RS256', typ: 'JWT', kid: account.private_key_id };
  const claim = {
    iss: account.client_email,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: account.token_uri ?? 'https://oauth2.googleapis.com/token',
    iat,
    exp,
  };
  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claim))}`;
  const signature = crypto
    .createSign('RSA-SHA256')
    .update(signingInput)
    .sign(account.private_key);
  const jwt = `${signingInput}.${base64url(signature)}`;

  const res = await fetch(account.token_uri ?? 'https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
    signal,
  });
  if (!res.ok) {
    throw new Error(`FCM oauth2 token failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { access_token: string; expires_in: number };
  const lifetimeMs = Number.isFinite(body.expires_in) && body.expires_in > 0 ? body.expires_in * 1000 : 0;
  const mintedAt = performance.now();
  project.accessToken = { token: body.access_token, mintedAt, expiresAt: mintedAt + lifetimeMs };
  return project.accessToken;
}

/**
 * FCM's answer to a token from another Firebase project: 403 with
 * PERMISSION_DENIED "SenderId mismatch" (SENDER_ID_MISMATCH in the details).
 */
export function isSenderMismatch(
  status: number,
  errStatus: string,
  message: string,
  details?: unknown,
): boolean {
  if (status !== 403) return false;
  if (errStatus === 'SENDER_ID_MISMATCH' || /sender ?id mismatch/i.test(message)) return true;
  return (
    Array.isArray(details) &&
    details.some(
      (item) =>
        !!item &&
        typeof item === 'object' &&
        (item as { errorCode?: unknown }).errorCode === 'SENDER_ID_MISMATCH',
    )
  );
}

export interface FcmSendResult extends SendResult {
  body?: unknown;
}

/**
 * FCM priority for a push of the given urgency (deliveryOptions). Only new mail
 * goes HIGH: Android wakes the app for it, but lowers an app whose high-priority
 * messages post no notification, which would delay the next new mail. Reads,
 * moves and other changes go NORMAL.
 */
export function fcmPriority(urgency: Urgency): 'HIGH' | 'NORMAL' {
  return urgency === 'high' ? 'HIGH' : 'NORMAL';
}

export async function sendFcmPush(
  record: FcmSubscriptionRecord,
  payload: ForwardPayload,
  delivery: DeliveryOptions,
): Promise<FcmSendResult> {
  const projects = await loadProjects();
  const known = projectForToken.get(record.fcmToken);
  const ordered = [
    ...projects.filter((p) => p.account.project_id === known),
    ...projects.filter((p) => p.account.project_id !== known),
  ];
  let result: FcmSendResult & { senderMismatch?: boolean; projectId?: string } = {
    ok: false,
    status: 0,
    unregistered: false,
  };
  // One deadline for the lot: the mail server waits 10 s, however many steps it takes.
  const signal = AbortSignal.timeout(forwardTimeoutMs());
  for (const project of ordered) {
    result = await sendWithProject(project, record, payload, fcmPriority(delivery.urgency), signal);
    if (!result.senderMismatch) break;
  }
  if (result.ok && result.projectId && projects.length > 1) {
    projectForToken.delete(record.fcmToken);
    projectForToken.set(record.fcmToken, result.projectId);
    if (projectForToken.size > MAX_PROJECT_CACHE) {
      projectForToken.delete(projectForToken.keys().next().value!);
    }
  }
  if (result.unregistered) projectForToken.delete(record.fcmToken);
  const { senderMismatch: _mismatch, projectId: _project, ...rest } = result;
  return rest;
}

async function sendWithProject(
  project: FcmProject,
  record: FcmSubscriptionRecord,
  payload: ForwardPayload,
  priority: 'HIGH' | 'NORMAL',
  signal: AbortSignal,
  retriedAuth = false,
): Promise<FcmSendResult & { senderMismatch: boolean; projectId: string }> {
  const { account } = project;
  const { token: accessToken, mintedAt } = await mintAccessToken(project, signal);
  // Data-only push so onMessageReceived always fires — the app enriches it
  // (sender/subject/avatar) via JMAP fetch before posting a notification.
  // FCM data values must be strings, hence the JSON-encoded fields.
  const message = {
    message: {
      token: record.fcmToken,
      android: {
        priority,
      },
      data: {
        kind: payload.kind,
        accountLabel: payload.accountLabel,
        accountId: payload.accountId,
        emailIds: JSON.stringify(payload.emailIds),
        changed: JSON.stringify(payload.changed),
        sub: payload.sub,
      },
    },
  };

  const res = await fetch(
    `${process.env.FCM_ORIGIN || 'https://fcm.googleapis.com'}/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(message),
      signal,
    },
  );

  // A cached OAuth2 token can be revoked or expire early; drop it and retry once.
  if (res.status === 401 && !retriedAuth && performance.now() - mintedAt >= REMINT_MIN_MS) {
    await res.arrayBuffer().catch(() => undefined);
    if (project.accessToken?.token === accessToken) project.accessToken = null;
    return sendWithProject(project, record, payload, priority, signal, true);
  }

  const rawBody = await res.text();
  let parsed: unknown = rawBody;
  try {
    parsed = rawBody.length > 0 ? JSON.parse(rawBody) : null;
  } catch {
    // keep raw text
  }

  const fcmError =
    typeof parsed === 'object' && parsed && 'error' in parsed
      ? (parsed as { error?: { status?: string; message?: string; details?: unknown } }).error
      : undefined;
  const errStatus = fcmError?.status ?? '';
  const unregistered =
    res.status === 404 || errStatus === 'UNREGISTERED' || errStatus === 'NOT_FOUND';
  const retryAfterSeconds = parseRetryAfter(res.headers.get('retry-after') ?? undefined);

  return {
    ok: res.ok,
    status: res.status,
    unregistered,
    senderMismatch: isSenderMismatch(res.status, errStatus, fcmError?.message ?? '', fcmError?.details),
    projectId: account.project_id,
    reason: res.ok
      ? undefined
      : failureReason(fcmError ? `${errStatus}: ${fcmError.message ?? ''}` : rawBody),
    ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    body: parsed,
  };
}
