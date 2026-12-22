import { describe, expect, it, vi } from 'vitest';
import { countAwaitingDeploy, fetchLiveBuild, getPendingDeployState, isAwaitingDeploy } from './deploy-pending';
import type { TrustedIndexNowManifest } from './indexnow-postdeploy';

const CMS = 'https://cms.example.com';
const SITE = 'https://www.example.com';
const build = (buildStartedAt: string, records: Record<string, unknown>[] = []) => ({
  version: 1, source: 'cms', buildKind: 'cms', cmsOrigin: CMS, buildStartedAt, records,
}) as unknown as TrustedIndexNowManifest;
const record = (docId: string, updatedAt: string, collection = 'articles') => ({ collection, docId, updatedAt, path: `/wellness-hub/a-${docId}` });
const change = (docId: string, changedAt: string, collectionSlug = 'articles') => ({ collectionSlug, docId, changedAt });
const live = (updatedAt: string) => ({ _status: 'published', updatedAt });

describe('isAwaitingDeploy', () => {
  const saved = change('1', '2026-12-20T10:00:05Z');
  const doc = live('2026-12-20T10:00:00Z');

  it('clears once a build that started after the save is live', () => {
    expect(isAwaitingDeploy(saved, build('2026-12-20T10:05:00Z', [record('1', '2026-12-20T10:00:00Z')]), doc)).toBe(false);
  });
  it('stays pending while only an older build is live (deploy running or failed)', () => {
    expect(isAwaitingDeploy(saved, build('2026-12-20T09:00:00Z', [record('1', '2026-12-19T00:00:00Z')]), doc)).toBe(true);
  });
  it('keeps a change saved after the build started', () => {
    const later = change('1', '2026-12-20T10:06:00Z');
    expect(isAwaitingDeploy(later, build('2026-12-20T10:05:00Z', [record('1', '2026-12-20T10:00:00Z')]), live('2026-12-20T10:06:00Z'))).toBe(true);
  });
  it('treats a save at the exact build start as pending', () => {
    expect(isAwaitingDeploy(change('1', '2026-12-20T10:05:00Z'), build('2026-12-20T10:05:00Z', [record('1', '2026-12-20T10:05:00Z')]), live('2026-12-20T10:05:00Z'))).toBe(true);
  });
  it('keeps a publish that committed after the build had read the old revision', () => {
    expect(isAwaitingDeploy(saved, build('2026-12-20T10:00:06Z', [record('1', '2026-12-01T00:00:00Z')]), doc)).toBe(true);
  });
  it('keeps a published document the build does not list, or lists twice', () => {
    const r = record('1', '2026-12-20T10:00:00Z');
    expect(isAwaitingDeploy(saved, build('2026-12-20T10:05:00Z'), doc)).toBe(true);
    expect(isAwaitingDeploy(saved, build('2026-12-20T10:05:00Z', [r, r]), doc)).toBe(true);
  });
  it('does not get stuck on unpublished, deleted or disabled documents', () => {
    const newer = build('2026-12-20T10:05:00Z');
    expect(isAwaitingDeploy(saved, newer, { ...doc, _status: 'draft' })).toBe(false);
    expect(isAwaitingDeploy(saved, newer, undefined)).toBe(false);
    expect(isAwaitingDeploy(change('1', '2026-12-20T10:00:05Z', 'tools'), newer, { ...doc, enabled: false })).toBe(false);
  });
  it('never clears without a verified build or a readable timestamp', () => {
    expect(isAwaitingDeploy(saved, null, doc)).toBe(true);
    expect(isAwaitingDeploy(change('1', 'not-a-date'), build('2026-12-20T10:05:00Z'), doc)).toBe(true);
  });
  it('does not confuse an article and a tool with the same id', () => {
    const b = build('2026-12-20T10:05:00Z', [record('1', '2026-12-20T10:00:00Z', 'tools')]);
    expect(countAwaitingDeploy([saved, change('1', '2026-12-20T10:00:05Z', 'tools')], b,
      new Map([['articles:1', doc], ['tools:1', { ...doc, enabled: true }]]))).toBe(1);
  });
});

describe('fetchLiveBuild', () => {
  const respond = (body: unknown, status = 200) => vi.fn(async (url: RequestInfo | URL) => {
    const r = new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    Object.defineProperty(r, 'url', { value: String(url) });
    return r;
  }) as unknown as typeof fetch;

  it('returns a trusted CMS build manifest', async () => {
    expect((await fetchLiveBuild(SITE, CMS, respond(build('2026-12-20T10:05:00Z'))))?.buildStartedAt).toBe('2026-12-20T10:05:00Z');
  });
  it.each([
    ['a fallback build that did not read the CMS', { ...build('2026-12-20T10:05:00Z'), source: 'local' }, 200],
    ['another CMS', { ...build('2026-12-20T10:05:00Z'), cmsOrigin: 'https://staging.example.com' }, 200],
    ['a missing manifest', 'not found', 404],
    ['broken JSON', '{', 200],
  ])('rejects %s', async (_name, body, status) => {
    expect(await fetchLiveBuild(SITE, CMS, respond(body, status))).toBeNull();
  });
  it('returns null on a network failure', async () => {
    expect(await fetchLiveBuild(SITE, CMS, vi.fn(async () => { throw new Error('offline'); }) as unknown as typeof fetch)).toBeNull();
  });
});

describe('getPendingDeployState', () => {
  const rows = [change('1', '2026-12-20T10:00:05Z'), change('2', '2026-12-20T10:06:00Z'), change('7', '2026-12-20T10:00:05Z', 'tools')];
  const docs: Record<string, unknown[]> = {
    'pending-deploys': rows,
    articles: [{ id: 1, ...live('2026-12-20T10:00:00Z') }, { id: 2, ...live('2026-12-20T10:06:00Z') }],
    tools: [{ id: 7, ...live('2026-12-20T10:00:00Z'), enabled: true }],
  };
  // Only `find` exists, so any attempt to write or delete a queue row would throw.
  const payload = (data = docs) => ({ find: vi.fn(async (a: { collection: string }) => ({ docs: data[a.collection], totalDocs: data[a.collection].length })) as never });
  const after = build('2026-12-20T10:05:00Z', [record('1', '2026-12-20T10:00:00Z'), record('2', '2026-12-01T00:00:00Z'), record('7', '2026-12-20T10:00:00Z', 'tools')]);

  it('clears deployed changes, keeps later ones, and leaves the IndexNow queue whole', async () => {
    expect(await getPendingDeployState(payload(), async () => after)).toEqual({ count: 1, indexNowPending: 3, buildVerified: true });
  });
  it('keeps the full count when the build failed or cannot be verified', async () => {
    const failed = build('2026-12-19T00:00:00Z', after.records as never);
    expect((await getPendingDeployState(payload(), async () => failed)).count).toBe(3);
    expect(await getPendingDeployState(payload(), async () => null)).toEqual({ count: 3, indexNowPending: 3, buildVerified: false });
  });
  it('does not fetch the live site for an empty queue', async () => {
    const load = vi.fn(async () => after);
    expect(await getPendingDeployState(payload({ ...docs, 'pending-deploys': [] }), load)).toEqual({ count: 0, indexNowPending: 0, buildVerified: true });
    expect(load).not.toHaveBeenCalled();
  });
  it('throws instead of reporting a false zero when the queue is unreadable', async () => {
    await expect(getPendingDeployState({ find: (async () => ({ docs: [], totalDocs: 5 })) as never }, async () => after)).rejects.toThrow('unavailable');
  });
});
