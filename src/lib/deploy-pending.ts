import type { DeployedRecord, TrustedIndexNowManifest } from './indexnow-postdeploy';
import { fetchDirectIndexNowPublicResource, isTrustedIndexNowManifest, readBoundedIndexNowProofText } from './indexnow-postdeploy';

/**
 * Which queued changes still need a deploy?
 *
 * `pending-deploys` rows are the durable IndexNow queue: only an IndexNow
 * acknowledgement removes them. The deploy counter must therefore not count
 * rows; it derives its own state from the build that is actually live.
 *
 * /content-manifest.json is written by a finished CMS-backed Vercel build, and
 * a failed build never replaces it. So its `buildStartedAt` advances exactly
 * when a deploy succeeds, whichever way the build was triggered.
 */
export interface QueuedChange {
  collectionSlug?: string | null;
  docId?: string | null;
  changedAt?: string | null;
}

/** Current public state of a queued document, keyed `collection:id`. */
export interface CurrentRevision {
  updatedAt?: string | null;
  _status?: string | null;
  enabled?: boolean | null;
}

const millis = (value: unknown): number => (typeof value === 'string' ? Date.parse(value) : NaN);

/**
 * True unless the live build provably contains the change. Every unknown
 * (no manifest, bad timestamp, missing record) stays pending on purpose.
 */
export function isAwaitingDeploy(
  change: QueuedChange,
  build: TrustedIndexNowManifest | null,
  current: CurrentRevision | undefined,
): boolean {
  if (!build) return true;
  const started = millis(build.buildStartedAt);
  const changed = millis(change.changedAt);
  if (!Number.isFinite(started) || !Number.isFinite(changed) || changed >= started) return true;

  // Unpublished, deleted or disabled documents have no page (and no manifest
  // record), so a later successful build is all the proof there can be.
  if (!current || current._status !== 'published' || current.enabled === false) return false;

  // A publish still committing while the build began carries an early
  // `changedAt`; the manifest revision shows whether the build really saw it.
  const records = (build.records as DeployedRecord[]).filter((r) =>
    r.collection === change.collectionSlug && String(r.docId) === String(change.docId));
  if (records.length !== 1) return true;
  const deployed = millis(records[0].updatedAt);
  const updated = millis(current.updatedAt);
  return !Number.isFinite(deployed) || !Number.isFinite(updated) || deployed < updated;
}

export function countAwaitingDeploy(
  changes: readonly QueuedChange[],
  build: TrustedIndexNowManifest | null,
  current: ReadonlyMap<string, CurrentRevision>,
): number {
  return changes.filter((c) =>
    isAwaitingDeploy(c, build, current.get(`${c.collectionSlug}:${c.docId}`))).length;
}

/** The live build's manifest, or null when it cannot be trusted or reached. */
export async function fetchLiveBuild(
  siteBaseUrl: string,
  cmsOrigin: string,
  fetcher: typeof fetch = fetch,
): Promise<TrustedIndexNowManifest | null> {
  try {
    const response = await fetchDirectIndexNowPublicResource(new URL(siteBaseUrl).origin, '/content-manifest.json', fetcher);
    if (response.status !== 200) return null;
    const manifest: unknown = JSON.parse(await readBoundedIndexNowProofText(response, 2 * 1024 * 1024));
    return isTrustedIndexNowManifest(manifest, cmsOrigin) ? manifest : null;
  } catch {
    return null;
  }
}

interface FindResult { docs: unknown[]; totalDocs: number }
interface FindPayload { find: (args: never) => Promise<FindResult> }

export interface PendingDeployState {
  /** Changes the live site does not contain yet. */
  count: number;
  /** Rows still waiting for an IndexNow acknowledgement (separate state). */
  indexNowPending: number;
  /** False when the live build could not be verified; `count` is then every row. */
  buildVerified: boolean;
}

/** Read-only. Throws when the queue itself is unavailable: never report a false zero. */
export async function getPendingDeployState(
  payload: FindPayload,
  loadBuild: () => Promise<TrustedIndexNowManifest | null>,
): Promise<PendingDeployState> {
  const queue = await payload.find({ collection: 'pending-deploys', pagination: false, depth: 0 } as never);
  if (!Array.isArray(queue?.docs) || queue.docs.length !== queue.totalDocs) {
    throw new Error('Pending deployment queue unavailable');
  }
  const changes = queue.docs as QueuedChange[];
  if (!changes.length) return { count: 0, indexNowPending: 0, buildVerified: true };

  const build = await loadBuild();
  if (!build) return { count: changes.length, indexNowPending: changes.length, buildVerified: false };

  const current = new Map<string, CurrentRevision>();
  for (const collection of ['articles', 'tools'] as const) {
    const ids = [...new Set(changes.filter((c) => c.collectionSlug === collection && /^\d+$/.test(c.docId ?? '')).map((c) => c.docId))];
    if (!ids.length) continue;
    const found = await payload.find({
      collection, where: { id: { in: ids } }, draft: false, depth: 0, pagination: false,
      select: { updatedAt: true, _status: true, ...(collection === 'tools' ? { enabled: true } : {}) },
    } as never);
    for (const doc of found.docs as (CurrentRevision & { id: number | string })[]) current.set(`${collection}:${doc.id}`, doc);
  }
  return { count: countAwaitingDeploy(changes, build, current), indexNowPending: changes.length, buildVerified: true };
}
