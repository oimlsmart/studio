import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { handleModelsApi, type ModelsApiEnv, type R2ObjectSummary } from '../src/api/models.ts';
import { handleMcpRequest } from '../src/mcp/server.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const R60_PATH = resolve(REPO_ROOT, 'public/models/oiml-r60.prl');

function createInMemoryR2(objects: R2ObjectSummary[]): ModelsApiEnv['MODELS_BUCKET'] {
  return {
    async list(options?: { prefix?: string }) {
      const prefix = options?.prefix ?? '';
      return {
        objects: objects.filter((obj) => obj.key.startsWith(prefix)),
        truncated: false,
      };
    },
  };
}

const MINIMAL_VALID_PRL = `package {
  id minimal-rec
  kind rec
  title "Minimal Recommendation"
  version "1.0"
}

metadata {
  title "Minimal Recommendation"
  schema "1.0"
  edition "2026"
  author "OIML"
  namespace "oiml-minimal"
}

role evaluator {
  name "evaluator"
  label "Evaluator"
  description "Performs evaluation"
}

term accuracy_class {
  id accuracy_class
  term "Accuracy class"
  definition "Class of a measuring instrument"
}
`;

const MINIMAL_MODIFIED_PRL = `package {
  id minimal-rec
  kind rec
  title "Minimal Recommendation"
  version "2.0"
}

metadata {
  title "Minimal Recommendation"
  schema "1.0"
  edition "2026"
  author "OIML"
  namespace "oiml-minimal"
}

role evaluator {
  name "evaluator"
  label "Lead Evaluator"
  description "Performs evaluation and sign-off"
}

term accuracy_class {
  id accuracy_class
  term "Accuracy class"
  definition "Class of a measuring instrument"
}

term repeatability {
  id repeatability
  term "Repeatability"
  definition "Closeness of agreement between successive results"
}
`;

const BROKEN_PRL = `package {
  id broken-rec
  title "Unclosed model

role evaluator {
  label "Missing closing brace"
`;

describe('Models HTTP API (/api/models*)', () => {
  it('returns null for non-matching paths', async () => {
    const res = await handleModelsApi(new Request('https://studio.test/other'), {});
    assert.equal(res, null);
  });

  it('GET /api/models lists builtin catalog with empty R2 bucket', async () => {
    const env: ModelsApiEnv = {
      MODELS_BUCKET: createInMemoryR2([]),
    };
    const res = await handleModelsApi(new Request('https://studio.test/api/models'), env);
    assert.ok(res);
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      models: Array<{ id: string; source: string }>;
      revisions: unknown[];
      drafts: unknown[];
    };
    assert.ok(body.models.some((m) => m.id === 'oiml-r60' && m.source === 'builtin'));
    assert.equal(body.revisions.length, 0);
    assert.equal(body.drafts.length, 0);
  });

  it('GET /api/models combines builtin catalog with seeded published R2 entries', async () => {
    const env: ModelsApiEnv = {
      MODELS_BUCKET: createInMemoryR2([
        {
          key: 'published/oiml-r60/2021-rev1.prl',
          size: 1024,
          etag: 'etag-r60-rev1',
          uploaded: '2026-01-15T10:00:00.000Z',
          customMetadata: {
            title: 'OIML R 60:2021 Rev 1',
            version: '2021-rev1',
          },
        },
        {
          key: 'drafts/ignored-draft.prl',
          size: 256,
        },
      ]),
    };

    const res = await handleModelsApi(new Request('https://studio.test/api/models'), env);
    assert.ok(res);
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      models: Array<{ id: string; source: string; key?: string }>;
      revisions: Array<{ key: string; modelId: string; revision: string }>;
    };
    assert.ok(body.models.some((m) => m.id === 'oiml-r60' && m.source === 'builtin'));
    assert.ok(
      body.models.some(
        (m) => m.id === 'oiml-r60' && m.source === 'r2' && m.key === 'published/oiml-r60/2021-rev1.prl',
      ),
    );
    assert.equal(body.revisions.length, 1);
    assert.equal(body.revisions[0].revision, '2021-rev1');
  });

  it('POST /api/models/validate validates the real public/models/oiml-r60.prl model', async () => {
    const r60Source = readFileSync(R60_PATH, 'utf8');
    const res = await handleModelsApi(
      new Request('https://studio.test/api/models/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: r60Source, modelId: 'oiml-r60' }),
      }),
      {},
    );
    assert.ok(res);
    assert.equal(res.status, 200);

    const report = (await res.json()) as {
      valid: boolean;
      validator: string;
      modelId?: string;
      packageId?: string;
      summary: { errors: number; warnings: number; info: number };
      issues: unknown[];
    };
    assert.equal(report.valid, true);
    assert.equal(report.modelId, 'oiml-r60');
    assert.equal(report.packageId, 'oiml-r60-lml');
    assert.equal(report.summary.errors, 0);
    assert.ok(report.validator === 'primmel' || report.validator === 'fallback');
  });

  it('POST /api/models/validate validates minimal valid and broken .prl models', async () => {
    const validRes = await handleModelsApi(
      new Request('https://studio.test/api/models/validate', {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: MINIMAL_VALID_PRL,
      }),
      {},
    );
    assert.ok(validRes);
    assert.equal(validRes.status, 200);
    const validReport = (await validRes.json()) as {
      valid: boolean;
      packageId?: string;
      summary: { errors: number };
    };
    assert.equal(validReport.valid, true);
    assert.equal(validReport.packageId, 'minimal-rec');
    assert.equal(validReport.summary.errors, 0);

    const brokenRes = await handleModelsApi(
      new Request('https://studio.test/api/models/validate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: BROKEN_PRL }),
      }),
      {},
    );
    assert.ok(brokenRes);
    assert.equal(brokenRes.status, 200);
    const brokenReport = (await brokenRes.json()) as {
      valid: boolean;
      summary: { errors: number };
      issues: Array<{ severity: string; message: string }>;
    };
    assert.equal(brokenReport.valid, false);
    assert.ok(brokenReport.summary.errors > 0);
    assert.ok(brokenReport.issues.some((i) => i.severity === 'error'));
  });

  it('POST /api/models/validate returns 400 on empty or missing body', async () => {
    const res = await handleModelsApi(
      new Request('https://studio.test/api/models/validate', {
        method: 'POST',
        body: '',
      }),
      {},
    );
    assert.ok(res);
    assert.equal(res.status, 400);
  });

  it('POST /api/models/diff compares identical and modified models', async () => {
    const sameRes = await handleModelsApi(
      new Request('https://studio.test/api/models/diff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceA: MINIMAL_VALID_PRL,
          sourceB: MINIMAL_VALID_PRL,
          aLabel: 'v1',
          bLabel: 'v1-copy',
        }),
      }),
      {},
    );
    assert.ok(sameRes);
    assert.equal(sameRes.status, 200);
    const sameDiff = (await sameRes.json()) as {
      engine: string;
      empty: boolean;
      reportText: string;
    };
    assert.equal(sameDiff.empty, true);
    assert.ok(sameDiff.engine === 'primmel-model-diff' || sameDiff.engine === 'text-fallback');

    const changedRes = await handleModelsApi(
      new Request('https://studio.test/api/models/diff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sourceA: MINIMAL_VALID_PRL,
          sourceB: MINIMAL_MODIFIED_PRL,
          aLabel: 'v1',
          bLabel: 'v2',
        }),
      }),
      {},
    );
    assert.ok(changedRes);
    assert.equal(changedRes.status, 200);
    const changedDiff = (await changedRes.json()) as {
      engine: string;
      empty: boolean;
      summary: { added: number; removed: number; changed: number };
      reportText: string;
    };
    assert.equal(changedDiff.empty, false);
    assert.ok(changedDiff.reportText.length > 0);
    assert.ok(changedDiff.summary.added > 0 || changedDiff.summary.changed > 0);
  });

  it('POST /api/models/diff returns 400 when inputs are missing', async () => {
    const res = await handleModelsApi(
      new Request('https://studio.test/api/models/diff', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sourceA: MINIMAL_VALID_PRL }),
      }),
      {},
    );
    assert.ok(res);
    assert.equal(res.status, 400);
  });
});

describe('MCP Server (/mcp)', () => {
  it('returns null for non-/mcp paths and discovery JSON for GET /mcp', async () => {
    const miss = await handleMcpRequest(new Request('https://studio.test/api/models'), {});
    assert.equal(miss, null);

    const getRes = await handleMcpRequest(new Request('https://studio.test/mcp'), {});
    assert.ok(getRes);
    assert.equal(getRes.status, 200);
    const info = (await getRes.json()) as { name: string; protocolVersion: string };
    assert.equal(info.name, 'oimlsmart-studio');
    assert.equal(info.protocolVersion, '2025-03-26');
  });

  it('handles initialize and tools/list', async () => {
    const initRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }),
      {},
    );
    assert.ok(initRes);
    const initBody = (await initRes.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: { tools: Record<string, unknown> };
        serverInfo: { name: string; version: string };
      };
    };
    assert.equal(initBody.jsonrpc, '2.0');
    assert.equal(initBody.id, 1);
    assert.equal(initBody.result.protocolVersion, '2025-03-26');
    assert.deepEqual(initBody.result.capabilities, { tools: {} });
    assert.deepEqual(initBody.result.serverInfo, {
      name: 'oimlsmart-studio',
      version: '0.1.0',
    });

    const listRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
      }),
      {},
    );
    assert.ok(listRes);
    const listBody = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: { type: string; required?: string[] };
        }>;
      };
    };
    const names = listBody.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['list_models', 'validate_recommendation', 'diff_models']);
    for (const tool of listBody.result.tools) {
      assert.equal(tool.inputSchema.type, 'object');
    }
  });

  it('dispatches tools/call for list_models, validate_recommendation, and diff_models', async () => {
    const env: ModelsApiEnv = {
      MODELS_BUCKET: createInMemoryR2([
        { key: 'published/oiml-r60/2021.prl', size: 500 },
      ]),
    };

    const listCallRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 10,
          method: 'tools/call',
          params: { name: 'list_models', arguments: {} },
        }),
      }),
      env,
    );
    assert.ok(listCallRes);
    const listCallBody = (await listCallRes.json()) as {
      result: {
        content: Array<{ type: string; text: string }>;
        structuredContent: { models: Array<{ id: string }>; revisions: unknown[] };
        isError: boolean;
      };
    };
    assert.equal(listCallBody.result.isError, false);
    assert.equal(listCallBody.result.content[0].type, 'text');
    assert.ok(listCallBody.result.structuredContent.models.some((m) => m.id === 'oiml-r60'));
    assert.equal(listCallBody.result.structuredContent.revisions.length, 1);

    const validateCallRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 11,
          method: 'tools/call',
          params: {
            name: 'validate_recommendation',
            arguments: { source: MINIMAL_VALID_PRL, modelId: 'minimal-rec' },
          },
        }),
      }),
      env,
    );
    assert.ok(validateCallRes);
    const validateCallBody = (await validateCallRes.json()) as {
      result: {
        structuredContent: { valid: boolean; packageId?: string };
        isError: boolean;
      };
    };
    assert.equal(validateCallBody.result.isError, false);
    assert.equal(validateCallBody.result.structuredContent.valid, true);
    assert.equal(validateCallBody.result.structuredContent.packageId, 'minimal-rec');

    const diffCallRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'diff_models',
            arguments: {
              sourceA: MINIMAL_VALID_PRL,
              sourceB: MINIMAL_MODIFIED_PRL,
              aLabel: 'v1',
              bLabel: 'v2',
            },
          },
        }),
      }),
      env,
    );
    assert.ok(diffCallRes);
    const diffCallBody = (await diffCallRes.json()) as {
      result: {
        structuredContent: { empty: boolean; reportText: string };
        isError: boolean;
      };
    };
    assert.equal(diffCallBody.result.isError, false);
    assert.equal(diffCallBody.result.structuredContent.empty, false);
    assert.ok(diffCallBody.result.structuredContent.reportText.length > 0);
  });

  it('returns proper JSON-RPC errors for invalid JSON, unknown method, and unknown tool', async () => {
    const parseErrRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not-valid-json',
      }),
      {},
    );
    assert.ok(parseErrRes);
    const parseErrBody = (await parseErrRes.json()) as { error: { code: number } };
    assert.equal(parseErrBody.error.code, -32700);

    const methodErrRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'unknown/method' }),
      }),
      {},
    );
    assert.ok(methodErrRes);
    const methodErrBody = (await methodErrRes.json()) as { error: { code: number } };
    assert.equal(methodErrBody.error.code, -32601);

    const toolErrRes = await handleMcpRequest(
      new Request('https://studio.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 21,
          method: 'tools/call',
          params: { name: 'nonexistent_tool', arguments: {} },
        }),
      }),
      {},
    );
    assert.ok(toolErrRes);
    const toolErrBody = (await toolErrRes.json()) as { error: { code: number } };
    assert.equal(toolErrBody.error.code, -32602);
  });
});
