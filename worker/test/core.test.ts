import assert from 'node:assert/strict';
import test from 'node:test';

import { createCoreRouter } from '../src/router.ts';
import { computeSha256Hex } from '../src/storage/drafts.ts';
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
  R2BucketLike,
  R2ListResultLike,
  R2ObjectBodyLike,
  R2PutOptionsLike,
  WorkerEnv
} from '../src/types.ts';

class FakeR2Bucket implements R2BucketLike {
  store = new Map<
    string,
    {
      bytes: Uint8Array;
      etag: string;
      httpMetadata?: Record<string, string>;
      customMetadata?: Record<string, string>;
    }
  >();

  async get(key: string): Promise<R2ObjectBodyLike | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    const bytes = entry.bytes;
    return {
      key,
      size: bytes.byteLength,
      etag: entry.etag,
      httpMetadata: entry.httpMetadata,
      customMetadata: entry.customMetadata,
      async text() {
        return new TextDecoder().decode(bytes);
      },
      async arrayBuffer() {
        return bytes.slice().buffer;
      }
    };
  }

  async put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView,
    options?: R2PutOptionsLike
  ): Promise<R2ObjectBodyLike | null> {
    let bytes: Uint8Array;
    if (typeof value === 'string') {
      bytes = new TextEncoder().encode(value);
    } else if (value instanceof ArrayBuffer) {
      bytes = new Uint8Array(value.slice(0));
    } else {
      bytes = new Uint8Array(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength));
    }
    const etag = await computeSha256Hex(bytes.slice().buffer);
    this.store.set(key, {
      bytes,
      etag,
      httpMetadata: options?.httpMetadata,
      customMetadata: options?.customMetadata
    });
    return this.get(key);
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }

  async list(options?: { prefix?: string; limit?: number }): Promise<R2ListResultLike> {
    const prefix = options?.prefix ?? '';
    const limit = options?.limit ?? 1000;
    const objects: Array<{ key: string; size: number; etag: string }> = [];
    for (const [key, val] of this.store.entries()) {
      if (key.startsWith(prefix)) {
        objects.push({ key, size: val.bytes.byteLength, etag: val.etag });
        if (objects.length >= limit) break;
      }
    }
    return { objects, truncated: false };
  }
}

class FakeD1Database implements D1DatabaseLike {
  tables: Record<string, Array<Record<string, unknown>>> = {
    users: [],
    sessions: [],
    drafts: [],
    snapshots: [],
    proposals: [],
    reviews: [],
    publications: [],
    audit_log: []
  };

  prepare(query: string): D1PreparedStatementLike {
    const db = this;
    let boundParams: unknown[] = [];

    const stmt: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        boundParams = values;
        return stmt;
      },
      async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
        const res = await db.execute<T>(query, boundParams);
        const row = res.results[0] ?? null;
        if (!row) return null;
        if (colName) {
          return ((row as Record<string, unknown>)[colName] as T) ?? null;
        }
        return row;
      },
      async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
        return db.execute<T>(query, boundParams);
      },
      async run(): Promise<D1ResultLike> {
        return db.execute(query, boundParams);
      }
    };

    return stmt;
  }

  async execute<T = Record<string, unknown>>(
    rawQuery: string,
    params: unknown[]
  ): Promise<D1ResultLike<T>> {
    const q = rawQuery.replace(/\s+/g, ' ').trim();

    // INSERT INTO <table> (<cols>) VALUES (<placeholders>)
    const insertMatch = q.match(/^INSERT INTO (\w+) \(([^)]+)\) VALUES \(([^)]+)\)$/i);
    if (insertMatch) {
      const table = insertMatch[1];
      const cols = insertMatch[2].split(',').map((c) => c.trim());
      const row: Record<string, unknown> = {};
      cols.forEach((col, idx) => {
        row[col] = params[idx];
      });
      this.tables[table].push(row);
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // Users queries
    if (q === 'SELECT id FROM users WHERE sub = ?') {
      const found = this.tables.users.filter((u) => u.sub === params[0]).map((u) => ({ id: u.id }));
      return { results: found as T[], success: true, meta: {} };
    }
    if (q === 'UPDATE users SET email = ?, name = ?, roles_json = ?, updated_at = ? WHERE id = ?') {
      const [email, name, roles_json, updated_at, id] = params;
      for (const u of this.tables.users) {
        if (u.id === id) {
          u.email = email;
          u.name = name;
          u.roles_json = roles_json;
          u.updated_at = updated_at;
        }
      }
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // Sessions queries
    if (q === 'SELECT user_id FROM sessions WHERE id = ?') {
      const found = this.tables.sessions
        .filter((s) => s.id === params[0])
        .map((s) => ({ user_id: s.user_id }));
      return { results: found as T[], success: true, meta: {} };
    }
    if (
      q ===
      'SELECT u.id, u.sub, u.email, u.name, u.roles_json, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?'
    ) {
      const sess = this.tables.sessions.find((s) => s.id === params[0]);
      if (!sess) return { results: [], success: true, meta: {} };
      const user = this.tables.users.find((u) => u.id === sess.user_id);
      if (!user) return { results: [], success: true, meta: {} };
      return {
        results: [
          {
            id: user.id,
            sub: user.sub,
            email: user.email,
            name: user.name,
            roles_json: user.roles_json,
            expires_at: sess.expires_at
          } as T
        ],
        success: true,
        meta: {}
      };
    }
    if (q === 'DELETE FROM sessions WHERE id = ?') {
      this.tables.sessions = this.tables.sessions.filter((s) => s.id !== params[0]);
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // Drafts queries
    if (q === 'SELECT * FROM drafts WHERE id = ?') {
      const rows = this.tables.drafts.filter((d) => d.id === params[0]);
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q.startsWith('SELECT * FROM drafts')) {
      let rows = [...this.tables.drafts];
      const whereMatch = q.match(/WHERE (.+?) ORDER BY/i);
      if (whereMatch) {
        const conds = whereMatch[1].split(' AND ').map((c) => c.trim());
        conds.forEach((cond, idx) => {
          const col = cond.split('=')[0].trim();
          rows = rows.filter((r) => r[col] === params[idx]);
        });
      }
      rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q === 'SELECT author_id FROM drafts WHERE id = ?') {
      const rows = this.tables.drafts
        .filter((d) => d.id === params[0])
        .map((d) => ({ author_id: d.author_id }));
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q === 'UPDATE drafts SET title = ?, status = ?, updated_at = ? WHERE id = ?') {
      const [title, status, updated_at, id] = params;
      for (const d of this.tables.drafts) {
        if (d.id === id) {
          d.title = title;
          d.status = status;
          d.updated_at = updated_at;
        }
      }
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // Snapshots queries
    if (q === 'SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM snapshots WHERE draft_id = ?') {
      const matching = this.tables.snapshots.filter((s) => s.draft_id === params[0]);
      const maxVer = matching.reduce((max, s) => Math.max(max, Number(s.version_number)), 0);
      return { results: [{ max_ver: maxVer } as T], success: true, meta: {} };
    }
    if (q === 'SELECT * FROM snapshots WHERE draft_id = ? ORDER BY version_number DESC') {
      const rows = this.tables.snapshots
        .filter((s) => s.draft_id === params[0])
        .sort((a, b) => Number(b.version_number) - Number(a.version_number));
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q === 'SELECT * FROM snapshots WHERE id = ?') {
      const rows = this.tables.snapshots.filter((s) => s.id === params[0]);
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q === 'SELECT * FROM snapshots WHERE id = ? AND draft_id = ?') {
      const rows = this.tables.snapshots.filter(
        (s) => s.id === params[0] && s.draft_id === params[1]
      );
      return { results: rows as T[], success: true, meta: {} };
    }

    // Proposals queries
    if (q === 'SELECT * FROM proposals WHERE id = ?') {
      const rows = this.tables.proposals.filter((p) => p.id === params[0]);
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q.startsWith('SELECT * FROM proposals')) {
      let rows = [...this.tables.proposals];
      const whereMatch = q.match(/WHERE (.+?) ORDER BY/i);
      if (whereMatch) {
        const conds = whereMatch[1].split(' AND ').map((c) => c.trim());
        conds.forEach((cond, idx) => {
          const col = cond.split('=')[0].trim();
          rows = rows.filter((r) => r[col] === params[idx]);
        });
      }
      rows.sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)));
      return { results: rows as T[], success: true, meta: {} };
    }
    if (q === 'UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?') {
      const [status, updated_at, id] = params;
      for (const p of this.tables.proposals) {
        if (p.id === id) {
          p.status = status;
          p.updated_at = updated_at;
        }
      }
      return { results: [], success: true, meta: { changes: 1 } };
    }

    // Reviews queries
    if (q === 'SELECT * FROM reviews WHERE proposal_id = ? ORDER BY created_at ASC') {
      const rows = this.tables.reviews
        .filter((r) => r.proposal_id === params[0])
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
      return { results: rows as T[], success: true, meta: {} };
    }

    // Publications queries
    if (q === 'SELECT * FROM publications WHERE proposal_id = ? ORDER BY published_at DESC') {
      const rows = this.tables.publications
        .filter((p) => p.proposal_id === params[0])
        .sort((a, b) => String(b.published_at).localeCompare(String(a.published_at)));
      return { results: rows as T[], success: true, meta: {} };
    }
    if (
      q ===
      "SELECT COUNT(*) AS cnt FROM publications WHERE model_id = ? AND target_type = 'r2_bundle'"
    ) {
      const cnt = this.tables.publications.filter(
        (p) => p.model_id === params[0] && p.target_type === 'r2_bundle'
      ).length;
      return { results: [{ cnt } as T], success: true, meta: {} };
    }

    // Audit log queries
    if (q === 'SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?') {
      const limit = Number(params[0] ?? 100);
      const rows = [...this.tables.audit_log]
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))
        .slice(0, limit);
      return { results: rows as T[], success: true, meta: {} };
    }

    throw new Error(`FakeD1Database: unsupported query: ${q}`);
  }
}

function makeEnv(overrides?: Partial<WorkerEnv>): WorkerEnv {
  return {
    DB: new FakeD1Database(),
    MODELS_BUCKET: new FakeR2Bucket(),
    OIDC_ISSUER: 'https://id.oimlsmart.org',
    OIDC_REDIRECT_URI: 'https://www.oimlsmart.org/studio/api/auth/callback',
    WRITE_PATHS_ENABLED: 'false',
    GITHUB_TARGET_REPO: 'oimlsmart/model-library',
    GITHUB_BASE_BRANCH: 'main',
    ALLOW_FALLBACK_VALIDATOR: 'true',
    ...overrides
  };
}

function extractCookies(res: Response): string[] {
  const anyHeaders = res.headers as unknown as { getSetCookie?: () => string[] };
  if (typeof anyHeaders.getSetCookie === 'function') {
    return anyHeaders.getSetCookie();
  }
  const single = res.headers.get('Set-Cookie');
  return single ? [single] : [];
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0];
}

async function loginAs(
  router: (req: Request, env: WorkerEnv) => Promise<Response>,
  env: WorkerEnv,
  claims: { sub: string; email: string; name: string; roles: string[] }
): Promise<string> {
  const loginRes = await router(new Request('https://www.oimlsmart.org/studio/api/auth/login'), env);
  assert.equal(loginRes.status, 302);
  const location = loginRes.headers.get('Location');
  assert.ok(location);
  const authUrl = new URL(location);
  const state = authUrl.searchParams.get('state');
  assert.ok(state);

  const stateCookieHeader = extractCookies(loginRes).map(cookiePair).join('; ');

  const cbRouter = createCoreRouter({
    fetchFn: async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === 'https://id.oimlsmart.org/.well-known/openid-configuration') {
        return new Response(
          JSON.stringify({
            authorization_endpoint: 'https://id.oimlsmart.org/op/authorize',
            token_endpoint: 'https://id.oimlsmart.org/op/token',
            jwks_uri: 'https://id.oimlsmart.org/jwks.json'
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      assert.equal(url, 'https://id.oimlsmart.org/op/token');
      return new Response(JSON.stringify({ id_token: 'mock.id.token' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    },
    verifyIdToken: async () => claims
  });

  const cbRes = await cbRouter(
    new Request(
      `https://www.oimlsmart.org/studio/api/auth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`,
      { headers: { Cookie: stateCookieHeader } }
    ),
    env
  );
  assert.equal(cbRes.status, 200);
  const sessionCookie = extractCookies(cbRes).find((c) => c.startsWith('studio_session='));
  assert.ok(sessionCookie);
  return cookiePair(sessionCookie);
}

test('health endpoint & fail-closed OIDC when OIDC_CLIENT_ID is absent', async () => {
  const env = makeEnv({ OIDC_CLIENT_ID: undefined, WRITE_PATHS_ENABLED: 'false' });
  const router = createCoreRouter();

  const healthRes = await router(new Request('https://www.oimlsmart.org/studio/api/health'), env);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as {
    ok: boolean;
    writePathsEnabled: boolean;
    oidcConfigured: boolean;
  };
  assert.equal(health.ok, true);
  assert.equal(health.writePathsEnabled, false);
  assert.equal(health.oidcConfigured, false);

  const loginRes = await router(new Request('https://www.oimlsmart.org/studio/api/auth/login'), env);
  assert.equal(loginRes.status, 503);
  const err = (await loginRes.json()) as { error: string; message: string };
  assert.equal(err.error, 'oidc_not_configured');
  assert.match(err.message, /owner-gated/i);
});

test('OIDC login URL (PKCE S256 + state), callback session, /api/auth/me, and logout', async () => {
  const env = makeEnv({ OIDC_CLIENT_ID: 'studio-client-id' });
  const router = createCoreRouter();

  const loginRes = await router(new Request('https://www.oimlsmart.org/studio/api/auth/login'), env);
  assert.equal(loginRes.status, 302);
  const authUrl = new URL(loginRes.headers.get('Location')!);
  assert.equal(authUrl.origin, 'https://id.oimlsmart.org');
  assert.equal(authUrl.pathname, '/op/authorize');
  assert.equal(authUrl.searchParams.get('client_id'), 'studio-client-id');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authUrl.searchParams.get('code_challenge'));
  assert.ok(authUrl.searchParams.get('state'));

  const sessionCookie = await loginAs(router, env, {
    sub: 'sub-alice',
    email: 'alice@oimlsmart.org',
    name: 'Alice Author',
    roles: ['author']
  });

  const meRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/me', {
      headers: { Cookie: sessionCookie }
    }),
    env
  );
  assert.equal(meRes.status, 200);
  const meBody = (await meRes.json()) as { user: { sub: string; roles: string[] } };
  assert.equal(meBody.user.sub, 'sub-alice');
  assert.deepEqual(meBody.user.roles, ['author']);

  const logoutRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/logout', {
      method: 'POST',
      headers: { Cookie: sessionCookie }
    }),
    env
  );
  assert.equal(logoutRes.status, 200);

  const meAfterLogout = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/me', {
      headers: { Cookie: sessionCookie }
    }),
    env
  );
  assert.equal(meAfterLogout.status, 401);
});

test('owner-gated write protection: write routes return 403 when WRITE_PATHS_ENABLED !== "true"', async () => {
  const env = makeEnv({ OIDC_CLIENT_ID: 'studio-client-id', WRITE_PATHS_ENABLED: 'false' });
  const router = createCoreRouter();
  const sessionCookie = await loginAs(router, env, {
    sub: 'sub-author',
    email: 'author@oimlsmart.org',
    name: 'Author',
    roles: ['author']
  });

  const createDraftRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ modelId: 'oiml-r60', title: 'Test', content: 'package r60 {}' })
    }),
    env
  );
  assert.equal(createDraftRes.status, 403);
  const body = (await createDraftRes.json()) as { error: string };
  assert.equal(body.error, 'write_paths_disabled');

  const publishRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals/prop-1/publish', {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle' })
    }),
    env
  );
  assert.equal(publishRes.status, 403);
  assert.equal(((await publishRes.json()) as { error: string }).error, 'write_paths_disabled');
});

test('draft CRUD + immutable versioned snapshots in D1/R2 with SHA-256 verification', async () => {
  const env = makeEnv({ OIDC_CLIENT_ID: 'studio-client-id', WRITE_PATHS_ENABLED: 'true' });
  const router = createCoreRouter();
  const sessionCookie = await loginAs(router, env, {
    sub: 'sub-author',
    email: 'author@oimlsmart.org',
    name: 'Author',
    roles: ['author']
  });

  // Create draft
  const createRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'oiml-r60',
        title: 'R60 Draft v1',
        content: 'model oiml_r60 { version = 1 }',
        baseVersion: '1.0.0'
      })
    }),
    env
  );
  assert.equal(createRes.status, 201);
  const { draft } = (await createRes.json()) as { draft: { id: string; r2_key: string } };

  // Snapshot v1
  const snap1Res = await router(
    new Request(`https://www.oimlsmart.org/studio/api/drafts/${draft.id}/snapshots`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ provenance: { reason: 'initial' } })
    }),
    env
  );
  assert.equal(snap1Res.status, 201);
  const { snapshot: snap1 } = (await snap1Res.json()) as {
    snapshot: { id: string; version_number: number; sha256: string; r2_key: string };
  };
  assert.equal(snap1.version_number, 1);
  assert.equal(snap1.sha256, await computeSha256Hex('model oiml_r60 { version = 1 }'));

  // Update draft
  const updatedContent = 'model oiml_r60 { version = 2 }';
  const updateRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/drafts/${draft.id}`, {
      method: 'PUT',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'R60 Draft v2', content: updatedContent })
    }),
    env
  );
  assert.equal(updateRes.status, 200);

  // Snapshot v2
  const snap2Res = await router(
    new Request(`https://www.oimlsmart.org/studio/api/drafts/${draft.id}/snapshots`, {
      method: 'POST',
      headers: { Cookie: sessionCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }),
    env
  );
  assert.equal(snap2Res.status, 201);
  const { snapshot: snap2 } = (await snap2Res.json()) as {
    snapshot: { id: string; version_number: number; sha256: string; r2_key: string };
  };
  assert.equal(snap2.version_number, 2);
  assert.equal(snap2.sha256, await computeSha256Hex(updatedContent));

  // Verify snapshot v1 in R2 remains immutable with original content
  const r2Snap1 = await env.MODELS_BUCKET.get(snap1.r2_key);
  assert.ok(r2Snap1);
  assert.equal(await r2Snap1.text(), 'model oiml_r60 { version = 1 }');

  // List drafts & snapshots
  const listRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      headers: { Cookie: sessionCookie }
    }),
    env
  );
  assert.equal(listRes.status, 200);
  const { drafts } = (await listRes.json()) as { drafts: Array<{ id: string }> };
  assert.equal(drafts.length, 1);
});

test('proposal creation, separation of duties, reviewer approval/rejection, and publishing (r2_bundle & github_pr)', async () => {
  const env = makeEnv({
    OIDC_CLIENT_ID: 'studio-client-id',
    WRITE_PATHS_ENABLED: 'true',
    GITHUB_PUBLISH_TOKEN: 'ghp-test-token'
  });

  const githubCalls: Array<{ method: string; url: string; body?: unknown }> = [];
  const mockGithubFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    githubCalls.push({ method, url, body });

    if (method === 'GET' && url.endsWith('/git/ref/heads/main')) {
      return new Response(JSON.stringify({ object: { sha: 'base-sha-000' } }), { status: 200 });
    }
    if (method === 'POST' && url.endsWith('/git/refs')) {
      return new Response(JSON.stringify({ ref: body.ref }), { status: 201 });
    }
    if (method === 'GET' && url.includes('/contents/models/')) {
      return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
    }
    if (method === 'PUT' && url.includes('/contents/models/')) {
      return new Response(JSON.stringify({ content: { path: 'models/oiml-r60.prl' } }), { status: 201 });
    }
    if (method === 'POST' && url.endsWith('/pulls')) {
      return new Response(
        JSON.stringify({ number: 42, html_url: 'https://github.com/oimlsmart/model-library/pull/42' }),
        { status: 201 }
      );
    }
    return new Response('Not Found', { status: 404 });
  };

  const router = createCoreRouter({ fetchFn: mockGithubFetch });

  // Author (who also has reviewer role to test separation of duties!)
  const authorCookie = await loginAs(router, env, {
    sub: 'sub-alice',
    email: 'alice@oimlsmart.org',
    name: 'Alice',
    roles: ['author', 'reviewer']
  });
  const reviewerCookie = await loginAs(router, env, {
    sub: 'sub-bob',
    email: 'bob@oimlsmart.org',
    name: 'Bob',
    roles: ['reviewer', 'owner']
  });

  // Create draft
  const draftRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'oiml-r60',
        title: 'R60 Update',
        content: 'package {\n  id oiml-r60\n  kind rec\n  version "1.0.0"\n}\nrole TestLab {\n  name "Testing laboratory"\n}\n'
      })
    }),
    env
  );
  const { draft } = (await draftRes.json()) as { draft: { id: string } };

  // Create proposal 1 (will be approved and published to r2_bundle)
  const prop1Res = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftId: draft.id,
        title: 'Add C3 accuracy class',
        summary: 'Adds C3 class definition',
        validation: { valid: true, errors: [], warnings: [] }
      })
    }),
    env
  );
  assert.equal(prop1Res.status, 201);
  const { proposal: prop1 } = (await prop1Res.json()) as { proposal: { id: string } };

  // Separation of duties: author cannot self-approve
  const selfApproveRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop1.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: 'LGTM myself' })
    }),
    env
  );
  assert.equal(selfApproveRes.status, 403);
  assert.equal(((await selfApproveRes.json()) as { error: string }).error, 'self_approval_forbidden');

  // Cannot publish before approval
  const earlyPubRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop1.id}/publish`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle' })
    }),
    env
  );
  assert.equal(earlyPubRes.status, 409);

  // Reviewer approves proposal 1
  const approveRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop1.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve', comment: 'Verified against R60' })
    }),
    env
  );
  assert.equal(approveRes.status, 201);
  const approveBody = (await approveRes.json()) as { proposal: { status: string } };
  assert.equal(approveBody.proposal.status, 'approved');

  // Publish proposal 1 to r2_bundle
  const pubR2Res = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop1.id}/publish`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle', provenance: { releaseNote: 'v1' } })
    }),
    env
  );
  assert.equal(pubR2Res.status, 201);
  const { publication: pubR2 } = (await pubR2Res.json()) as {
    publication: { target_type: string; target_ref: string; provenance_json: string };
  };
  assert.equal(pubR2.target_type, 'r2_bundle');
  assert.equal(pubR2.target_ref, 'published/oiml-r60/v1.prl');

  const r2BundleObj = await env.MODELS_BUCKET.get('published/oiml-r60/v1.prl');
  assert.ok(r2BundleObj);
  assert.equal(
    await r2BundleObj.text(),
    'package {\n  id oiml-r60\n  kind rec\n  version "1.0.0"\n}\nrole TestLab {\n  name "Testing laboratory"\n}\n'
  );

  const r2LatestObj = await env.MODELS_BUCKET.get('published/oiml-r60/latest.json');
  assert.ok(r2LatestObj);
  const latestJson = JSON.parse(await r2LatestObj.text()) as {
    revision: number;
    validation: { valid: boolean };
  };
  assert.equal(latestJson.revision, 1);
  assert.equal(latestJson.validation.valid, true);

  // Create proposal 2, approve, and publish to github_pr
  const prop2Res = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftId: draft.id,
        title: 'Publish C3 to model-library',
        summary: 'PR to oimlsmart/model-library',
        validation: { valid: true }
      })
    }),
    env
  );
  const { proposal: prop2 } = (await prop2Res.json()) as { proposal: { id: string } };

  await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop2.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    }),
    env
  );

  const pubGhRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop2.id}/publish`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'github_pr' })
    }),
    env
  );
  assert.equal(pubGhRes.status, 201);
  const { publication: pubGh } = (await pubGhRes.json()) as {
    publication: { target_type: string; target_ref: string };
  };
  assert.equal(pubGh.target_type, 'github_pr');
  assert.equal(pubGh.target_ref, 'https://github.com/oimlsmart/model-library/pull/42');
  assert.ok(githubCalls.some((c) => c.method === 'POST' && c.url.endsWith('/pulls')));

  // Rejection flow
  const prop3Res = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftId: draft.id,
        title: 'Bad proposal',
        validation: { valid: false, errors: ['syntax error'] }
      })
    }),
    env
  );
  const { proposal: prop3 } = (await prop3Res.json()) as { proposal: { id: string } };

  const rejectRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${prop3.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'reject', comment: 'Validation failed' })
    }),
    env
  );
  assert.equal(rejectRes.status, 201);
  assert.equal(
    ((await rejectRes.json()) as { proposal: { status: string } }).proposal.status,
    'rejected'
  );

  // Audit log endpoint (reviewer/owner allowed)
  const auditRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/audit', {
      headers: { Cookie: reviewerCookie }
    }),
    env
  );
  assert.equal(auditRes.status, 200);
  const { events } = (await auditRes.json()) as { events: Array<{ action: string }> };
  const actions = events.map((e) => e.action);
  assert.ok(actions.includes('draft.create'));
  assert.ok(actions.includes('snapshot.create'));
  assert.ok(actions.includes('proposal.create'));
  assert.ok(actions.includes('proposal.review'));
  assert.ok(actions.includes('proposal.publish'));
});

test('security regressions: server-side validation, SHA-256 tamper, self-publish block, open redirect, modelId traversal, malformed cookie', async () => {
  const env = makeEnv({
    OIDC_CLIENT_ID: 'studio-client-id',
    WRITE_PATHS_ENABLED: 'true'
  });
  const router = createCoreRouter();

  // M4 & R3: Open redirect (including tab/control-char bypass) rejected with 400
  const openRedirectRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/login?redirect=https://evil.example/pwn'),
    env
  );
  assert.equal(openRedirectRes.status, 400);
  const tabRedirectRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/login?redirect=/%09/evil.example'),
    env
  );
  assert.equal(tabRedirectRes.status, 400);

  // M10: Malformed cookie does not 500
  const badCookieRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/auth/me', {
      headers: { Cookie: 'studio_session=%' }
    }),
    env
  );
  assert.equal(badCookieRes.status, 401);

  const authorCookie = await loginAs(router, env, {
    sub: 'sub-author-sec',
    email: 'author-sec@oimlsmart.org',
    name: 'AuthorSec',
    roles: ['author', 'reviewer']
  });
  const reviewerCookie = await loginAs(router, env, {
    sub: 'sub-reviewer-sec',
    email: 'reviewer-sec@oimlsmart.org',
    name: 'ReviewerSec',
    roles: ['reviewer', 'owner']
  });

  // M5: Path traversal modelId rejected with 400
  const badModelRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: '../../.github/workflows/pwn',
        title: 'Bad',
        content: 'package { id bad }\nrole R { name "R" }\n'
      })
    }),
    env
  );
  assert.equal(badModelRes.status, 400);

  // C2: Forged client validation `{ valid: true }` cannot publish syntactically broken model
  const brokenDraftRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'oiml-r60',
        title: 'Broken Model',
        content: 'package { id "unclosed\n'
      })
    }),
    env
  );
  assert.equal(brokenDraftRes.status, 201);
  const { draft: brokenDraft } = (await brokenDraftRes.json()) as { draft: { id: string } };

  const brokenPropRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        draftId: brokenDraft.id,
        title: 'Forged Valid',
        validation: { valid: true }
      })
    }),
    env
  );
  assert.equal(brokenPropRes.status, 201);
  const { proposal: brokenProp } = (await brokenPropRes.json()) as {
    proposal: { id: string; validation_json: string };
  };
  assert.equal(JSON.parse(brokenProp.validation_json).valid, false);

  await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${brokenProp.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    }),
    env
  );

  const brokenPublishRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${brokenProp.id}/publish`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle' })
    }),
    env
  );
  assert.equal(brokenPublishRes.status, 422);

  // H3 & H1: Author cannot self-publish (403) and tampered R2 snapshot fails with 409
  const goodDraftRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/drafts', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        modelId: 'oiml-r60',
        title: 'Good Model',
        content: 'package {\n  id oiml-r60\n  kind rec\n  version "1.0.0"\n}\nrole TestLab {\n  name "Testing laboratory"\n}\n'
      })
    }),
    env
  );
  const { draft: goodDraft } = (await goodDraftRes.json()) as { draft: { id: string } };
  const goodPropRes = await router(
    new Request('https://www.oimlsmart.org/studio/api/proposals', {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ draftId: goodDraft.id, title: 'Good Proposal' })
    }),
    env
  );
  const { proposal: goodProp } = (await goodPropRes.json()) as {
    proposal: { id: string; snapshot_id: string };
  };
  await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${goodProp.id}/reviews`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approve' })
    }),
    env
  );

  // Author tries to self-publish -> 403
  const selfPubRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${goodProp.id}/publish`, {
      method: 'POST',
      headers: { Cookie: authorCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle' })
    }),
    env
  );
  assert.equal(selfPubRes.status, 403);

  // Tamper with snapshot in R2 -> reviewer publish fails with 409
  await env.MODELS_BUCKET.put(
    `snapshots/oiml-r60/${goodProp.snapshot_id}.prl`,
    'package {\n  id oiml-r60\n}\nrole Tampered {\n  name "Tampered"\n}\n'
  );
  const tamperPubRes = await router(
    new Request(`https://www.oimlsmart.org/studio/api/proposals/${goodProp.id}/publish`, {
      method: 'POST',
      headers: { Cookie: reviewerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetType: 'r2_bundle' })
    }),
    env
  );
  assert.equal(tamperPubRes.status, 409);
});
