import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import config from '@payload-config';
import type { PostgresAdapter } from '@payloadcms/db-postgres';
import { reserveManualDeployAttempt } from '@/lib/manual-deploy-reservation';
import { CMS_ORIGIN, isAllowedAdminMutationOrigin } from '@/lib/allowedOrigins';
import { isValidVercelDeployHookUrl } from '@/lib/deploy-readiness';
import { fetchLiveBuild, getPendingDeployState } from '@/lib/deploy-pending';
import { SITE_BASE_URL } from '@/lib/site-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/deploy — trigger a manual Vercel deploy.
 *
 * §7.2: Secure server-side deploy endpoint.
 * - Admin-only (Payload session cookie auth).
 * - Debounced: refuses if a deploy was triggered < 5 minutes ago.
 * - Calls VERCEL_DEPLOY_HOOK_URL (server-side only, never exposed to client).
 * - Logs every trigger; the pending count drops only once the resulting build is live.
 */
export async function POST(req: Request): Promise<NextResponse> {
  // CSRF guard — this endpoint triggers production deploys, so the browser's
  // Origin must be one of OUR origins (shared whitelist: src/lib/allowedOrigins).
  // A MISSING Origin is rejected too: same-origin POSTs always send it, and
  // curl/server-to-server is not a supported path here. payload.auth below
  // stays the primary gate.
  if (!isAllowedAdminMutationOrigin(req.headers.get('origin'))) {
    return NextResponse.json({ error: 'Forbidden: Invalid Origin' }, { status: 403 });
  }

  const payload = await getPayload({ config });

  // Auth: admin only
  let user: { email?: string; role?: string } | null = null;
  try {
    const authResult = await payload.auth({ headers: req.headers });
    user = authResult.user as { email?: string; role?: string } | null;
  } catch {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }

  if (!user) {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }

  if (user.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden — admin only.' }, { status: 403 });
  }

  // A missing hook must not create a reservation.
  const hookUrl = process.env.VERCEL_DEPLOY_HOOK_URL;
  if (!isValidVercelDeployHookUrl(hookUrl)) {
    return NextResponse.json({ error: 'Vercel deploy hook is missing or invalid.' }, { status: 503 });
  }

  let pendingCount: number;
  try {
    const { count } = await getPendingDeployState(payload, () => fetchLiveBuild(SITE_BASE_URL, CMS_ORIGIN));
    const reservation = await reserveManualDeployAttempt(
      payload.db as unknown as PostgresAdapter, user.email || null, count,
    );
    if (reservation.status === 'cooldown') {
      return NextResponse.json({ error: 'A deploy was attempted in the last 5 minutes.' }, { status: 429 });
    }
    pendingCount = reservation.pendingCount;
  } catch {
    return NextResponse.json({ error: 'Cannot reserve deploy attempt; no Vercel request sent.' }, { status: 503 });
  }

  // Call the Vercel deploy hook
  try {
    const res = await fetch(hookUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!res.ok) {
      return NextResponse.json(
        { error: `Vercel hook failed (${res.status} ${res.statusText}).` },
        { status: 502 },
      );
    }
  } catch (err) {
    return NextResponse.json(
      { error: 'Vercel deploy hook unavailable or timed out; attempt reserved for review.' },
      { status: 502 },
    );
  }

  // Do NOT clear pending-deploys here: Vercel accepted a build request, not a successful deployment.
  // GET /api/deploy/pending drops each change once the live build's manifest contains it, and the
  // queue rows stay for IndexNow, whose reconciliation is the only thing that removes them.

  return NextResponse.json({ ok: true, pendingCount, message: 'Vercel build request accepted; production readiness not yet verified.' });
}