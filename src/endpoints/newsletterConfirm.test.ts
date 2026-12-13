/** Double opt-in: purpose-separated tokens, idempotent non-revealing confirm, link minting. */
import { describe, it, expect } from 'vitest';
import { applyConfirm, confirmationLink, type ConfirmStore } from './newsletterConfirm';
import { applyUnsubscribe } from './newsletterUnsubscribe';
import {
  createConfirmToken, createUnsubscribeToken, isEligibleForMarketing, verifyConfirmToken, verifyUnsubscribeToken,
} from '../lib/newsletter-suppression';
import { recordConsent } from '../collections/Subscribers';

const SECRET = 'test-only-secret-0123456789abcdef-0123'; // not a real secret
const SYNC = 'test-only-sync-secret';
const NOW = Date.UTC(2026, 11, 13);
const CONSENT = { consentAt: '2026-12-13T10:00:00.000Z', consentNoticeVersion: '2026-11-15', consentMethod: 'form-single-opt-in' };
const env = { UNSUBSCRIBE_TOKEN_SECRET: SECRET, SYNC_SHARED_SECRET: SYNC, SITE_BASE_URL: 'https://www.example.com' } as NodeJS.ProcessEnv;

function memoryStore() {
  const rows = new Map<string, Record<string, any>>([
    ['1', { id: '1', email: 'new@example.com', ...CONSENT }],
    ['2', { id: '2', email: 'gone@example.com', unsubscribedAt: '2026-12-01T00:00:00.000Z', ...CONSENT }],
    ['3', { id: '3', email: 'legacy@example.com' }],
    ['4', { id: '4', email: 'done@example.com', ...CONSENT, confirmedAt: '2026-12-10T00:00:00.000Z' }],
  ]);
  const writes: string[] = [];
  const store: ConfirmStore = {
    async findById(id) { return rows.get(id) ?? null; },
    async findByEmail(email) { return [...rows.values()].find((r) => r.email === email) ?? null; },
    async markConfirmed(id) { writes.push(String(id)); rows.get(String(id))!.confirmedAt = new Date(NOW).toISOString(); },
  };
  return { rows, writes, store };
}

describe('confirmation tokens', () => {
  it('are purpose-separated from unsubscribe tokens', () => {
    const c = createConfirmToken('1', SECRET, { now: NOW });
    const u = createUnsubscribeToken('1', SECRET, { now: NOW });
    expect(verifyConfirmToken(c, SECRET, { now: NOW })).toEqual({ ok: true, subscriberId: '1' });
    expect(verifyUnsubscribeToken(c, SECRET, { now: NOW })).toEqual({ ok: false });
    expect(verifyConfirmToken(u, SECRET, { now: NOW })).toEqual({ ok: false });
  });
  it('expire after 7 days', () => {
    const c = createConfirmToken('1', SECRET, { now: NOW });
    expect(verifyConfirmToken(c, SECRET, { now: NOW + 8 * 86400_000 })).toEqual({ ok: false });
  });
  it('match the frontend /api/confirm token pattern', () => {
    expect(createConfirmToken('123', SECRET, { now: NOW })).toMatch(/^v1\.[A-Za-z0-9_-]{10,400}\.[A-Za-z0-9_-]{20,100}$/);
  });
});

describe('applyConfirm', () => {
  it('confirms once and is idempotent', async () => {
    const m = memoryStore();
    const t = createConfirmToken('1', SECRET, { now: NOW });
    const a = await applyConfirm(t, m.store, SECRET, NOW);
    const b = await applyConfirm(t, m.store, SECRET, NOW);
    expect(a).toEqual(b);
    expect(a.status).toBe(200);
    expect(m.writes).toEqual(['1']);
  });
  it('never confirms a suppressed, legacy or missing subscriber, with the same answer', async () => {
    const m = memoryStore();
    const answers = await Promise.all(['2', '3', '999'].map((id) => applyConfirm(createConfirmToken(id, SECRET, { now: NOW }), m.store, SECRET, NOW)));
    for (const r of answers) expect(r).toEqual(answers[0]);
    expect(m.writes).toEqual([]);
  });
  it('rejects unsubscribe tokens, tampering and a missing secret', async () => {
    const m = memoryStore();
    expect((await applyConfirm(createUnsubscribeToken('1', SECRET, { now: NOW }), m.store, SECRET, NOW)).status).toBe(400);
    expect((await applyConfirm('v1.x.y', m.store, SECRET, NOW)).status).toBe(400);
    expect((await applyConfirm(createConfirmToken('1', SECRET, { now: NOW }), m.store, null, NOW)).status).toBe(400);
    expect(m.writes).toEqual([]);
  });
  it('an unsubscribe after confirming still wins', async () => {
    const m = memoryStore();
    await applyConfirm(createConfirmToken('1', SECRET, { now: NOW }), m.store, SECRET, NOW);
    await applyUnsubscribe(createUnsubscribeToken('1', SECRET, { now: NOW }), {
      findById: async (id) => m.rows.get(id) ?? null, findByEmail: async () => null,
      markUnsubscribed: async (id, at) => { m.rows.get(String(id))!.unsubscribedAt = at; },
    }, SECRET, NOW);
    expect(isEligibleForMarketing(m.rows.get('1'), true)).toBe(false);
  });
});

describe('confirmationLink', () => {
  it('returns a link only for a signup awaiting confirmation', async () => {
    const m = memoryStore();
    const ok = await confirmationLink(' New@Example.com ', SYNC, m.store, env, NOW);
    expect(ok.body).toMatchObject({ ok: true, sendable: true });
    expect((ok.body as any).confirmUrl).toMatch(/^https:\/\/www\.example\.com\/confirm\?t=v1\./);
    for (const email of ['gone@example.com', 'legacy@example.com', 'done@example.com', 'unknown@example.com']) {
      expect((await confirmationLink(email, SYNC, m.store, env, NOW)).body).toEqual({ ok: true, sendable: false });
    }
  });
  it('requires the sync secret and configuration', async () => {
    const m = memoryStore();
    expect((await confirmationLink('new@example.com', 'wrong', m.store, env, NOW)).status).toBe(401);
    expect((await confirmationLink('new@example.com', SYNC, m.store, {} as NodeJS.ProcessEnv, NOW)).status).toBe(503);
  });
});

describe('Subscribers hook guards confirmedAt', () => {
  const orig = { id: '1', ...CONSENT, confirmedAt: null };
  const run = (data: any, originalDoc: any, context: any = {}) => (recordConsent as any)({ data, operation: 'update', originalDoc, req: { context } });
  it('ignores confirmedAt from admin edits or imports', () => {
    expect(run({ confirmedAt: '2026-12-13T00:00:00.000Z' }, orig).confirmedAt).toBeNull();
  });
  it('sets it only through the confirm context, for an eligible signup', () => {
    expect(run({}, orig, { newsletterConfirm: true }).confirmedAt).toEqual(expect.any(String));
    expect(run({}, { id: '3' }, { newsletterConfirm: true }).confirmedAt).toBeNull();
    expect(run({}, { ...orig, unsubscribedAt: '2026-12-01T00:00:00.000Z' }, { newsletterConfirm: true }).confirmedAt).toBeNull();
  });
  it('never clears an existing confirmation', () => {
    expect(run({ confirmedAt: null }, { ...orig, confirmedAt: '2026-12-10T00:00:00.000Z' }).confirmedAt).toBe('2026-12-10T00:00:00.000Z');
  });
  it('a new record starts unconfirmed', () => {
    expect((recordConsent as any)({ data: { confirmedAt: '2026-12-13T00:00:00.000Z' }, operation: 'create', req: { headers: new Headers() } }).confirmedAt).toBeNull();
  });
});

describe('double opt-in switch', () => {
  it('off: single opt-in consent stays eligible; on: confirmation is required', () => {
    const sub = { ...CONSENT };
    expect(isEligibleForMarketing(sub, false)).toBe(true);
    expect(isEligibleForMarketing(sub, true)).toBe(false);
    expect(isEligibleForMarketing({ ...sub, confirmedAt: '2026-12-13T00:00:00.000Z' }, true)).toBe(true);
  });
});
