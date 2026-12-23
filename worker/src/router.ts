import {
  buildAuthorizationUrl,
  handleCallback,
  HttpError,
  isOidcConfigured,
  logoutSession,
  requireAuth,
  requireRole
} from './auth/oidc.ts';
import type { IdTokenVerifier } from './auth/oidc.ts';
import {
  createDraft,
  createSnapshot,
  getDraft,
  listDrafts,
  listSnapshots,
  updateDraft
} from './storage/drafts.ts';
import type {
  AuditEvent,
  ExtraRouteHandler,
  ProposalStatus,
  PublishTargetType,
  ReviewDecision,
  ValidationResult,
  WorkerEnv
} from './types.ts';
import {
  createProposal,
  getProposal,
  listProposals,
  publishProposal,
  submitReview
} from './workflow/review-publish.ts';

export interface CoreRouterOptions {
  extraHandlers?: ExtraRouteHandler[];
  fetchFn?: typeof fetch;
  verifyIdToken?: IdTokenVerifier;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Headers): Response {
  const headers = extraHeaders ? new Headers(extraHeaders) : new Headers();
  headers.set('Content-Type', 'application/json; charset=utf-8');
  return new Response(JSON.stringify(body), { status, headers });
}

function assertWritePathsEnabled(env: WorkerEnv): void {
  if (env.WRITE_PATHS_ENABLED !== 'true') {
    throw new HttpError(
      403,
      'write_paths_disabled',
      'Write paths are owner-gated and currently disabled (WRITE_PATHS_ENABLED !== "true").'
    );
  }
}

async function readJsonBody<T>(request: Request): Promise<T> {
  try {
    return (await request.json()) as T;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON.');
  }
}

function normalizePathname(pathname: string): string {
  if (pathname === '/studio') return '/';
  if (pathname.startsWith('/studio/')) {
    return pathname.slice('/studio'.length);
  }
  return pathname;
}

const DEFAULT_ALLOWED_ORIGINS = new Set([
  'https://www.oimlsmart.org',
  'https://oimlsmart.org',
  'http://localhost:4321',
  'http://localhost:4322'
]);

function applyCorsHeaders(request: Request, response: Response): Response {
  const origin = request.headers.get('Origin');
  if (!origin || !DEFAULT_ALLOWED_ORIGINS.has(origin)) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Credentials', 'true');
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  headers.set('Vary', 'Origin');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });
}

export function createCoreRouter(
  options?: CoreRouterOptions
): (request: Request, env: WorkerEnv) => Promise<Response> {
  const extraHandlers = options?.extraHandlers ?? [];

  return async (request: Request, env: WorkerEnv): Promise<Response> => {
    if (request.method.toUpperCase() === 'OPTIONS') {
      return applyCorsHeaders(request, new Response(null, { status: 204 }));
    }
    const res = await handleCoreRequest(request, env, extraHandlers, options);
    return applyCorsHeaders(request, res);
  };
}

async function handleCoreRequest(
  request: Request,
  env: WorkerEnv,
  extraHandlers: ExtraRouteHandler[],
  options?: CoreRouterOptions
): Promise<Response> {
    try {
      const url = new URL(request.url);
      const path = normalizePathname(url.pathname);
      const method = request.method.toUpperCase();

      // Health
      if (method === 'GET' && path === '/api/health') {
        return jsonResponse({
          ok: true,
          service: 'oimlsmart-studio-worker',
          writePathsEnabled: env.WRITE_PATHS_ENABLED === 'true',
          oidcConfigured: isOidcConfigured(env)
        });
      }

      // Auth
      if (method === 'GET' && path === '/api/auth/login') {
        const redirectTo = url.searchParams.get('redirect') ?? undefined;
        const result = await buildAuthorizationUrl(env, {
          redirectTo,
          fetchFn: options?.fetchFn
        });
        const headers = new Headers();
        headers.set('Location', result.url);
        headers.append('Set-Cookie', result.stateCookie);
        return new Response(null, { status: 302, headers });
      }

      if (method === 'GET' && path === '/api/auth/callback') {
        const result = await handleCallback(request, env, {
          fetchFn: options?.fetchFn,
          verifyIdToken: options?.verifyIdToken
        });
        const headers = new Headers();
        headers.append('Set-Cookie', result.sessionCookie);
        headers.append('Set-Cookie', result.clearStateCookie);
        if (result.redirectTo) {
          headers.set('Location', result.redirectTo);
          return new Response(null, { status: 302, headers });
        }
        return jsonResponse({ user: result.user }, 200, headers);
      }

      if (method === 'POST' && path === '/api/auth/logout') {
        const { clearCookie } = await logoutSession(request, env);
        const headers = new Headers();
        headers.append('Set-Cookie', clearCookie);
        return jsonResponse({ ok: true }, 200, headers);
      }

      if (method === 'GET' && path === '/api/auth/me') {
        const user = await requireAuth(request, env);
        return jsonResponse({ authenticated: true, user });
      }

      // Drafts
      if (method === 'GET' && path === '/api/drafts') {
        const user = await requireAuth(request, env);
        const canReadAll = user.roles.includes('reviewer') || user.roles.includes('owner');
        const drafts = await listDrafts(env, {
          modelId: url.searchParams.get('modelId') ?? undefined,
          authorId: canReadAll ? (url.searchParams.get('authorId') ?? undefined) : user.id,
          status: url.searchParams.get('status') ?? undefined
        });
        return jsonResponse({ drafts });
      }

      if (method === 'POST' && path === '/api/drafts') {
        const user = await requireAuth(request, env);
        assertWritePathsEnabled(env);
        const body = await readJsonBody<{
          modelId: string;
          title: string;
          content: string;
          baseVersion?: string;
        }>(request);
        const draft = await createDraft(env, user, body);
        return jsonResponse({ draft }, 201);
      }

      const draftMatch = path.match(/^\/api\/drafts\/([^/]+)$/);
      if (draftMatch) {
        const draftId = decodeURIComponent(draftMatch[1]);
        if (method === 'GET') {
          const user = await requireAuth(request, env);
          const found = await getDraft(env, draftId);
          if (!found) {
            throw new HttpError(404, 'draft_not_found', `Draft ${draftId} not found.`);
          }
          const canRead =
            found.draft.author_id === user.id ||
            user.roles.includes('reviewer') ||
            user.roles.includes('owner');
          if (!canRead) {
            throw new HttpError(403, 'forbidden', 'Not authorized to read this draft.');
          }
          return jsonResponse(found);
        }
        if (method === 'PUT') {
          const user = await requireAuth(request, env);
          assertWritePathsEnabled(env);
          const body = await readJsonBody<{
            title?: string;
            content?: string;
            status?: string;
          }>(request);
          const draft = await updateDraft(env, user, draftId, body);
          return jsonResponse({ draft });
        }
      }

      const draftSnapshotsMatch = path.match(/^\/api\/drafts\/([^/]+)\/snapshots$/);
      if (draftSnapshotsMatch) {
        const draftId = decodeURIComponent(draftSnapshotsMatch[1]);
        if (method === 'GET') {
          await requireAuth(request, env);
          const snapshots = await listSnapshots(env, draftId);
          return jsonResponse({ snapshots });
        }
        if (method === 'POST') {
          const user = await requireAuth(request, env);
          assertWritePathsEnabled(env);
          const body = await readJsonBody<{ provenance?: Record<string, unknown> }>(request).catch(
            () => ({ provenance: undefined })
          );
          const snapshot = await createSnapshot(env, user, draftId, body);
          return jsonResponse({ snapshot }, 201);
        }
      }

      // Proposals
      if (method === 'GET' && path === '/api/proposals') {
        await requireAuth(request, env);
        const statusParam = url.searchParams.get('status') as ProposalStatus | null;
        const proposals = await listProposals(env, {
          status: statusParam ?? undefined,
          modelId: url.searchParams.get('modelId') ?? undefined
        });
        return jsonResponse({ proposals });
      }

      if (method === 'POST' && path === '/api/proposals') {
        const user = await requireAuth(request, env);
        assertWritePathsEnabled(env);
        const body = await readJsonBody<{
          draftId: string;
          snapshotId?: string;
          title: string;
          summary?: string;
          validation: ValidationResult;
        }>(request);
        const proposal = await createProposal(env, user, body);
        return jsonResponse({ proposal }, 201);
      }

      const proposalMatch = path.match(/^\/api\/proposals\/([^/]+)$/);
      if (proposalMatch && method === 'GET') {
        await requireAuth(request, env);
        const proposalId = decodeURIComponent(proposalMatch[1]);
        const found = await getProposal(env, proposalId);
        if (!found) {
          throw new HttpError(404, 'proposal_not_found', `Proposal ${proposalId} not found.`);
        }
        return jsonResponse(found);
      }

      const proposalReviewsMatch = path.match(/^\/api\/proposals\/([^/]+)\/reviews$/);
      if (proposalReviewsMatch && method === 'POST') {
        const user = await requireAuth(request, env);
        assertWritePathsEnabled(env);
        const proposalId = decodeURIComponent(proposalReviewsMatch[1]);
        const body = await readJsonBody<{ decision: ReviewDecision; comment?: string }>(request);
        const result = await submitReview(env, user, proposalId, body);
        return jsonResponse(result, 201);
      }

      const proposalPublishMatch = path.match(/^\/api\/proposals\/([^/]+)\/publish$/);
      if (proposalPublishMatch && method === 'POST') {
        const user = await requireAuth(request, env);
        assertWritePathsEnabled(env);
        const proposalId = decodeURIComponent(proposalPublishMatch[1]);
        const body = await readJsonBody<{
          targetType: PublishTargetType;
          provenance?: Record<string, unknown>;
        }>(request);
        const publication = await publishProposal(env, user, proposalId, {
          targetType: body.targetType,
          provenance: body.provenance,
          fetchFn: options?.fetchFn
        });
        return jsonResponse({ publication }, 201);
      }

      // Audit log (owner/reviewer only)
      if (method === 'GET' && path === '/api/audit') {
        const user = await requireAuth(request, env);
        requireRole(user, ['owner', 'reviewer']);
        const limitRaw = Math.trunc(Number(url.searchParams.get('limit') ?? '100'));
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 500) : 100;
        const res = await env.DB.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?')
          .bind(limit)
          .all<AuditEvent>();
        return jsonResponse({ events: res.results });
      }

      // Extra handlers (e.g. sibling API / MCP routes composed by worker/src/index.ts)
      for (const handler of extraHandlers) {
        const res = await handler(request, env);
        if (res) return res;
      }

      return jsonResponse({ error: 'not_found', message: `No route for ${method} ${path}` }, 404);
    } catch (err) {
      if (err instanceof HttpError) {
        return jsonResponse({ error: err.code, message: err.message }, err.status);
      }
      const message = err instanceof Error ? err.message : 'Unexpected server error.';
      return jsonResponse({ error: 'internal_error', message }, 500);
    }
}
