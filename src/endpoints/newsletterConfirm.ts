import type { Endpoint, PayloadRequest } from 'payload';
import { timingSafeEqual } from 'node:crypto';
import {
  awaitsConfirmation, confirmUrl, createConfirmToken, tokenSecret, verifyConfirmToken,
} from '../lib/newsletter-suppression';

/** Minimal data access used by the handlers, so the logic is testable without a database. */
export interface ConfirmStore {
  findById(id: string): Promise<{ id: string | number; unsubscribedAt?: string | null; confirmedAt?: string | null; consentAt?: string | null; consentNoticeVersion?: string | null; consentMethod?: string | null } | null>;
  findByEmail(email: string): Promise<{ id: string | number; unsubscribedAt?: string | null; confirmedAt?: string | null; consentAt?: string | null; consentNoticeVersion?: string | null; consentMethod?: string | null } | null>;
  /** Sets confirmedAt through the collection hook (which re-checks eligibility). */
  markConfirmed(id: string | number): Promise<void>;
}

const NO_STORE = { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' };
const OK = { ok: true, message: 'Thanks. Your newsletter subscription is confirmed.' };

/**
 * Applies a confirmation token. Idempotent and non-revealing: a valid token gets the same
 * answer whether the subscriber was confirmed now, earlier, has unsubscribed since, or no
 * longer exists. Only a signup still awaiting confirmation is written.
 */
export async function applyConfirm(token: unknown, store: ConfirmStore, secret: string | null, now = Date.now()) {
  const v = verifyConfirmToken(token, secret, { now });
  if (!v.ok) return { status: 400, body: { ok: false, message: 'This confirmation link is invalid or has expired.' } };
  const sub = await store.findById(v.subscriberId);
  if (awaitsConfirmation(sub)) await store.markConfirmed(sub!.id);
  return { status: 200, body: OK };
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Server-to-server (x-sync-secret, held only by the email automation): returns a fresh
 * confirmation link for a signup that awaits confirmation. Unknown, suppressed, imported
 * (no consent) and already-confirmed addresses get the same `sendable: false` answer.
 * This endpoint never sends email; the automation does, after asking.
 */
export async function confirmationLink(email: unknown, providedSecret: string | null, store: ConfirmStore, env: NodeJS.ProcessEnv = process.env, now = Date.now()) {
  const shared = env.SYNC_SHARED_SECRET?.trim();
  const secret = tokenSecret(env);
  if (!shared || !secret) return { status: 503, body: { ok: false, message: 'Confirmation links are not configured.' } };
  if (!providedSecret || !safeEqual(providedSecret, shared)) return { status: 401, body: { ok: false, message: 'Unauthorized.' } };
  const normalized = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (!normalized || normalized.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) {
    return { status: 400, body: { ok: false, message: 'Valid email is required.' } };
  }
  const sub = await store.findByEmail(normalized);
  if (!awaitsConfirmation(sub)) return { status: 200, body: { ok: true, sendable: false } };
  const token = createConfirmToken(sub!.id, secret, { now });
  return { status: 200, body: { ok: true, sendable: true, confirmUrl: confirmUrl(token, env.SITE_BASE_URL || env.NEXT_PUBLIC_SITE_URL || undefined) } };
}

const payloadStore = (req: PayloadRequest): ConfirmStore => {
  const p = req.payload as any;
  return {
    async findById(id) {
      try { return await p.findByID({ collection: 'subscribers', id, depth: 0, overrideAccess: true }); } catch { return null; }
    },
    async findByEmail(email) {
      const r = await p.find({ collection: 'subscribers', where: { email: { equals: email } }, limit: 1, depth: 0, overrideAccess: true });
      return r?.docs?.[0] ?? null;
    },
    async markConfirmed(id) {
      // The value is decided by the Subscribers hook, which only honours this context flag.
      await p.update({ collection: 'subscribers', id, data: {}, depth: 0, overrideAccess: true, context: { newsletterConfirm: true } });
    },
  };
};

/** POST /api/subscriber-confirm — public; the signed confirmation token is the only credential. */
export const newsletterConfirm: Endpoint = {
  path: '/subscriber-confirm',
  method: 'post',
  handler: async (req) => {
    let token: unknown;
    try { token = (await (req as any).json())?.token; } catch { token = undefined; }
    const r = await applyConfirm(token, payloadStore(req), tokenSecret());
    return Response.json(r.body, { status: r.status, headers: NO_STORE });
  },
};

/** POST /api/subscriber-confirmation-link — server-to-server, x-sync-secret required. */
export const newsletterConfirmationLink: Endpoint = {
  path: '/subscriber-confirmation-link',
  method: 'post',
  handler: async (req) => {
    let email: unknown;
    try { email = (await (req as any).json())?.email; } catch { email = undefined; }
    const r = await confirmationLink(email, req.headers.get('x-sync-secret'), payloadStore(req));
    return Response.json(r.body, { status: r.status, headers: NO_STORE });
  },
};
