import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import DeployButton from '../DeployButton';

const mockUser = vi.hoisted(() => ({ role: 'admin' as string }));
const notices = vi.hoisted(() => ({
  loading: vi.fn(() => 'toast-loading'),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@payloadcms/ui', () => ({
  useAuth: () => ({ user: mockUser }),
  toast: notices,
  Button: (props: {
    children?: React.ReactNode;
    disabled?: boolean;
    onClick?: () => void;
    'aria-label'?: string;
  }) => React.createElement('button', {
    disabled: props.disabled,
    onClick: props.onClick,
    'aria-label': props['aria-label'],
    type: 'button',
  }, props.children),
}));

const URL = 'https://www.healthylifesstyles.com/wellness-hub/test-guide';
const preview = {
  dryRun: true,
  ready: [URL],
  readyVersions: [{ url: URL, changedAt: '2026-10-28T12:01:00Z' }],
  deferred: [{ id: 2, reason: 'Vercel build older than content' }],
  buildStartedAt: '2026-10-28T12:10:00Z',
  queuedTotal: 2,
};
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status, headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  mockUser.role = 'admin';
});

describe('DeployButton IndexNow preview-and-approve workflow', () => {
  it('never reports the site up to date when pending queue fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ error: 'Pending queue unavailable' }, 503)));
    render(<DeployButton />);
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Pending deploy queue unavailable'));
    expect(screen.getByRole('button', { name: 'Deploy site to Vercel' })).toBeDisabled();
    expect(screen.queryByText(/Site up to date/)).not.toBeInTheDocument();
  });

  it('keeps IndexNow action hidden from non-admins', () => {
    mockUser.role = 'editor';
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<DeployButton />);
    expect(container).toBeEmptyDOMElement();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('disables live actions in isolated Hostinger staging while allowing admin previews', async () => {
    const requested: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/deploy/pending')) {
        return json({ count: 2, stagingPreviewOnly: true });
      }
      if (path.includes('/api/seo/reconcile-indexnow')) {
        const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
        requested.push(body);
        if (body.confirm !== false) throw new Error('Staging must never submit URLs');
        return json({ ...preview, page: 1, totalPages: 1, stagingPreviewOnly: true });
      }
      throw new Error('Staging attempted a deployment or unexpected network call: ' + path);
    });
    vi.stubGlobal('fetch', fetchMock);
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal('confirm', confirmMock);

    render(<DeployButton />);
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Isolated staging'));
    expect(screen.getByRole('button', { name: 'Deploy site to Vercel' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
    expect(requested).toEqual([{ confirm: false, page: 1 }]);
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('only previews URLs and never submits without affirmative consent', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/deploy/pending')) return json({ count: 2 });
      if (path.includes('/api/seo/reconcile-indexnow')) {
        expect(JSON.parse(String(options?.body))).toEqual({ confirm: false, page: 1 });
        return json(preview);
      }
      throw new Error('Unexpected network call ' + path);
    });
    vi.stubGlobal('fetch', fetchMock);
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal('confirm', confirmMock);

    render(<DeployButton />);
    await waitFor(() => expect(screen.getByText('Deploy site (2 pending)')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    expect(screen.getByText(/1 verified URL\(s\), 1 deferred/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls.filter(([path]) => String(path).includes('reconcile-indexnow'))).toHaveLength(1);
  });

  it('submits only the exact preview revision and build after an explicit confirmation', async () => {
    const submitted: unknown[] = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/deploy/pending')) return json({ count: 1 });
      if (path.includes('/api/seo/reconcile-indexnow')) {
        const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
        if (body.confirm === false) return json(preview);
        submitted.push(body);
        return json({ acknowledged: [URL] });
      }
      throw new Error('Unexpected network call ' + path);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(submitted).toHaveLength(1));
    expect(submitted[0]).toEqual({
      confirm: true,
      approvedUrls: preview.ready,
      approvedVersions: preview.readyVersions,
      approvedBuildStartedAt: preview.buildStartedAt,
      page: 1,
    });
    await waitFor(() => expect(notices.success).toHaveBeenCalledWith(
      '1 URL(s) acknowledged by IndexNow. Indexing is not guaranteed.',
    ));
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
  });

  it('reports rejection and never retries a real submission automatically', async () => {
    let submitCount = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/deploy/pending')) return json({ count: 1 });
      if (path.includes('/api/seo/reconcile-indexnow')) {
        const body = JSON.parse(String(options?.body)) as { confirm: boolean };
        if (!body.confirm) return json(preview);
        submitCount++;
        return json({ error: 'Preview URLs changed or not approved.' }, 409);
      }
      throw new Error('Unexpected network call ' + path);
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith('Preview URLs changed or not approved.'));
    expect(submitCount).toBe(1);
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
  });

  it('reports a lost submit response as unknown and does not automatically retry', async () => {
    let submits = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input).includes('/api/deploy/pending')) return json({ count: 1 });
      const body = JSON.parse(String(options?.body)) as { confirm: boolean };
      if (!body.confirm) return json(preview);
      submits++;
      throw new TypeError('network unavailable');
    }));
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith('Submission outcome is unknown. Review before retrying.'));
    expect(submits).toBe(1);
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
  });

  it('requires explicit review before authorizing retry of an uncertain attempt', async () => {
    const attempt = { id: 'd701b497-f379-45db-a105-b3002a91de96', state: 'unknown', provider_status: null,
      approved_build: '2026-10-28T12:10:00Z', created_at: '2026-10-28T12:11:00Z',
      items: [{ id: 7, changedAt: '2026-10-28T12:01:00Z', url: URL, current: true }] };
    const decisions: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input).includes('/api/deploy/pending')) return json({ count: 1 });
      const body = JSON.parse(String(options?.body)) as { action: string };
      if (body.action === 'list') return json({ attempts: [attempt] });
      decisions.push(body);
      return json({ ok: true, message: 'Retry authorized; run a fresh preview.' });
    }));
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Review IndexNow attempts' }));
    const authorize = await screen.findByRole('button', { name: 'Authorize retry for ' + attempt.id });
    expect(screen.getByText(/provider status unknown/)).toBeInTheDocument();
    fireEvent.click(authorize);
    expect(decisions).toHaveLength(0);
    fireEvent.click(authorize);
    await waitFor(() => expect(decisions).toHaveLength(1));
    expect(decisions[0]).toEqual({ action: 'authorize_retry', attemptId: attempt.id, confirmRisk: true,
      items: [{ id: 7, changedAt: attempt.items[0].changedAt, url: URL }] });
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
  });

  it('keeps interrupted in-flight attempts blocked and distinguishes changed revisions', async () => {
    const items = [{ id: 7, changedAt: '2026-10-28T12:01:00Z', url: URL, current: false }];
    const common = { provider_status: null, approved_build: '2026-10-28T12:10:00Z', created_at: '2026-10-28T12:11:00Z', items };
    const inFlight = { ...common, id: 'd701b497-f379-45db-a105-b3002a91de96', state: 'in_flight' };
    const changed = { ...common, id: 'd701b497-f379-45db-a105-b3002a91de97', state: 'unknown' };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/deploy/pending') ? json({ count: 1 }) : json({ attempts: [inFlight, changed] })));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Review IndexNow attempts' }));
    await screen.findByRole('button', { name: 'Review changed attempt ' + changed.id });
    expect(screen.queryByRole('button', { name: 'Authorize retry for ' + inFlight.id })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review changed attempt ' + inFlight.id })).not.toBeInTheDocument();
    expect(screen.getAllByText(/changed or missing/)).toHaveLength(2);
  });

  it('labels dry-run simulation honestly and never claims URL acceptance', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      const path = String(input);
      if (path.includes('/api/deploy/pending')) return json({ count: 1 });
      if (path.includes('/api/seo/reconcile-indexnow')) {
        const body = JSON.parse(String(options?.body)) as {confirm:boolean};
        return body.confirm ? json({ simulation: true, dryRun: true,
          message: 'IndexNow simulation: no provider request and no queue deletion.' }) : json(preview);
      }
      throw new Error('Unexpected request');
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(notices.success).toHaveBeenCalledWith(
      'IndexNow simulation: no provider request and no queue deletion.',
    ));
    expect(notices.success).not.toHaveBeenCalledWith(expect.stringContaining('acknowledged by IndexNow'));
  });

  it('shows deferred queue reasons to the operator without sending them', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
      String(input).includes('/api/deploy/pending') ? json({ count: 2 }) : json(preview)));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    expect(screen.getByText('Queue entry 2: Vercel build older than content')).toBeInTheDocument();
  });

  it('does not report successful clearing when IndexNow acknowledgement is partial', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input).includes('/api/deploy/pending')) return json({ count: 1 });
      const submitted = JSON.parse(String(options?.body)) as {confirm:boolean};
      return submitted.confirm ? json({ acknowledged: [] }) : json(preview);
    }));
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(URL)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(notices.error).toHaveBeenCalledWith(
      'IndexNow accepted the request, but only 0 of 1 queue entry/entries were cleared. Review pending changes.',
    ));
    expect(notices.success).not.toHaveBeenCalledWith(expect.stringContaining('acknowledged by IndexNow'));
  });

  it('leaves send disabled when nothing was verified for deployment', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/deploy/pending')) return json({ count: 0 });
      return json({ ...preview, ready: [], readyVersions: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(/0 verified URL\(s\)/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Submit approved IndexNow URLs' })).not.toBeInTheDocument();
  });
  it('navigates to page two and submits the reviewed page only', async () => {
    const sent: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (String(input).includes('/api/deploy/pending')) return json({ count: 25 });
      const body = JSON.parse(String(options?.body)) as Record<string, unknown>;
      if (body.confirm) { sent.push(body); return json({ acknowledged: [URL] }); }
      return json({ ...preview, page: body.page, totalPages: 2, ready: body.page === 1 ? [] : [URL],
        readyVersions: body.page === 1 ? [] : preview.readyVersions });
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('confirm', vi.fn(() => true));
    render(<DeployButton />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview IndexNow URLs' }));
    await waitFor(() => expect(screen.getByText(/Queue page 1 of 2/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Next IndexNow page' }));
    await waitFor(() => expect(screen.getByText(/Queue page 2 of 2/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Submit approved IndexNow URLs' }));
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0].page).toBe(2);
    expect(sent[0].approvedUrls).toEqual([URL]);
  });

});

describe('DeployButton pending counter', () => {
  const show = async (state: Record<string, unknown>) => {
    vi.stubGlobal('fetch', vi.fn(async () => json(state)));
    render(<DeployButton />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Deploy site to Vercel' })).not.toHaveTextContent('unavailable'));
  };

  it('shows the site as up to date after a successful deploy while IndexNow still waits', async () => {
    await show({ count: 0, indexNowPending: 42, buildVerified: true });
    expect(screen.getByText('Site up to date (deploy anyway)')).toBeInTheDocument();
    expect(screen.getByText('42 changes awaiting IndexNow.')).toBeInTheDocument();
  });

  it('counts only changes the live site lacks', async () => {
    await show({ count: 1, indexNowPending: 3, buildVerified: true });
    expect(screen.getByText('Deploy site (1 pending)')).toBeInTheDocument();
    expect(screen.queryByText(/could not be verified/)).not.toBeInTheDocument();
  });

  it('says so when the live build could not be verified', async () => {
    await show({ count: 3, indexNowPending: 3, buildVerified: false });
    expect(screen.getByText('Deploy site (3 pending)')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Live build could not be verified');
  });

  const clickDeploy = async (count: number, confirmed: boolean) => {
    const posts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
      if (options?.method === 'POST') { posts.push(String(input)); return json({ ok: true, pendingCount: count }); }
      return json({ count, indexNowPending: 0, buildVerified: true });
    }));
    const confirmMock = vi.fn(() => confirmed);
    vi.stubGlobal('confirm', confirmMock);
    render(<DeployButton />);
    const button = screen.getByRole('button', { name: 'Deploy site to Vercel' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    return { posts, confirmMock };
  };

  it('does not deploy at zero when the confirmation is declined', async () => {
    const { posts, confirmMock } = await clickDeploy(0, false);
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(posts).toEqual([]);
  });

  it('deploys at zero once confirmed', async () => {
    const { posts, confirmMock } = await clickDeploy(0, true);
    await waitFor(() => expect(notices.success).toHaveBeenCalled());
    expect(confirmMock).toHaveBeenCalledOnce();
    expect(posts).toEqual(['/api/deploy']);
  });

  it('deploys pending changes without the extra confirmation', async () => {
    const { posts, confirmMock } = await clickDeploy(2, true);
    await waitFor(() => expect(posts).toEqual(['/api/deploy']));
    expect(confirmMock).not.toHaveBeenCalled();
  });
});
