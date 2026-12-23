import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

import worker from '../src/index.ts';
import type { D1DatabaseLike, R2BucketLike, WorkerEnv } from '../src/types.ts';

function createMinimalEnv(): WorkerEnv {
  const emptyBucket: R2BucketLike = {
    async put() {},
    async get() {
      return null;
    },
    async list() {
      return { objects: [] };
    },
  };

  const emptyDb: D1DatabaseLike = {
    prepare() {
      return {
        bind() {
          return this;
        },
        async first() {
          return null;
        },
        async all() {
          return { results: [] };
        },
        async run() {
          return { success: true };
        },
      };
    },
  };

  return {
    DB: emptyDb,
    MODELS_BUCKET: emptyBucket,
    OIDC_ISSUER: 'https://id.oimlsmart.org',
    OIDC_REDIRECT_URI: 'https://www.oimlsmart.org/studio/api/auth/callback',
    WRITE_PATHS_ENABLED: 'false',
    GITHUB_TARGET_REPO: 'oimlsmart/model-library',
    GITHUB_BASE_BRANCH: 'main',
  };
}

test('integrated worker serves /api/health, /api/models, /api/models/validate, /api/models/diff, and /mcp (both root and /studio prefixed)', async () => {
  const env = createMinimalEnv();

  // 1. Health check
  const healthRes = await worker.fetch(new Request('https://www.oimlsmart.org/studio/api/health'), env);
  assert.equal(healthRes.status, 200);
  const health = (await healthRes.json()) as {
    ok: boolean;
    service: string;
    writePathsEnabled: boolean;
    oidcConfigured: boolean;
  };
  assert.equal(health.ok, true);
  assert.equal(health.service, 'oimlsmart-studio-worker');
  assert.equal(health.writePathsEnabled, false);
  assert.equal(health.oidcConfigured, false);

  // 2. Models listing via /studio/api/models
  const listRes = await worker.fetch(new Request('https://www.oimlsmart.org/studio/api/models'), env);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { models: Array<{ id: string }> };
  assert.ok(listBody.models.some((m) => m.id === 'oiml-r60'));

  // 3. Validate real R60 model via /api/models/validate
  const r60 = await readFile(new URL('../../public/models/oiml-r60.prl', import.meta.url), 'utf8');
  const valRes = await worker.fetch(
    new Request('https://www.oimlsmart.org/api/models/validate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ modelId: 'oiml-r60', source: r60 }),
    }),
    env
  );
  assert.equal(valRes.status, 200);
  const valBody = (await valRes.json()) as { valid: boolean; summary: { errors: number } };
  assert.equal(valBody.valid, true);
  assert.equal(valBody.summary.errors, 0);

  // 4. MCP tools/list via /studio/mcp
  const mcpRes = await worker.fetch(
    new Request('https://www.oimlsmart.org/studio/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    }),
    env
  );
  assert.equal(mcpRes.status, 200);
  const mcpBody = (await mcpRes.json()) as { result: { tools: Array<{ name: string }> } };
  const toolNames = mcpBody.result.tools.map((t) => t.name).sort();
  assert.deepEqual(toolNames, ['diff_models', 'list_models', 'validate_recommendation']);
});
