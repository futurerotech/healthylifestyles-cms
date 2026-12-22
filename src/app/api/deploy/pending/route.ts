import { NextResponse } from 'next/server';
import { getPayload } from 'payload';
import config from '@payload-config';
import { fetchLiveBuild, getPendingDeployState } from '@/lib/deploy-pending';
import { CMS_ORIGIN, ISOLATED_STAGING_CMS_ORIGIN } from '@/lib/allowedOrigins';
import { SITE_BASE_URL } from '@/lib/site-config';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/deploy/pending — how many published changes the live site lacks.
 *
 * §7.3: Used by the DeployButton admin component. `count` drops once a build
 * containing the change is live; `indexNowPending` is the separate IndexNow
 * queue, which only an IndexNow acknowledgement clears.
 */
export async function GET(req: Request): Promise<NextResponse> {
  const payload = await getPayload({ config });

  // Auth: admin only. Access control lives HERE, not in the DeployButton's
  // render guard — hiding the button is UI, not security. Mirrors the
  // admin-only POST /api/deploy so the whole feature is consistently gated.
  // Unauthenticated → 401 (no credentials); authenticated non-admin → 403.
  try {
    const { user } = await payload.auth({ headers: req.headers });
    if (!user) {
      return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
    }
    const role = (user as { role?: string }).role;
    if (role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden — admin only.' }, { status: 403 });
    }
  } catch {
    return NextResponse.json({ error: 'Not authenticated.' }, { status: 401 });
  }

  try {
    // Isolated staging never deploys, so it has no build of its own to verify.
    const state = await getPendingDeployState(payload, async () =>
      ISOLATED_STAGING_CMS_ORIGIN ? null : fetchLiveBuild(SITE_BASE_URL, CMS_ORIGIN));
    return NextResponse.json({ ...state, stagingPreviewOnly: Boolean(ISOLATED_STAGING_CMS_ORIGIN) },
      { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    // Never present an unavailable queue as empty: operators must not mistake
    // a database or migration failure for a fully deployed site.
    return NextResponse.json(
      { error: 'Pending deployment queue unavailable; retry after checking the CMS database.' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
