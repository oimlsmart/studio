import {
  validateRecommendation,
  type RecommendationValidationReport,
} from '../validation/recommendation.ts';
import {
  diffRecommendationModels,
  type ModelDiffReport,
} from '../diff/model-diff.ts';

export interface R2ObjectSummary {
  key: string;
  size: number;
  etag?: string;
  uploaded?: Date | string;
  customMetadata?: Record<string, string>;
}

export interface R2ListResult {
  objects: R2ObjectSummary[];
  truncated?: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<R2ListResult>;
  get?(key: string): Promise<{ text(): Promise<string> } | null>;
}

export interface D1PreparedStatementLike {
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  bind(...values: unknown[]): {
    all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  };
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface ModelsApiEnv {
  MODELS_BUCKET?: R2BucketLike;
  DB?: D1DatabaseLike;
}

export interface ModelCatalogEntry {
  id: string;
  kind: string;
  title: string;
  version?: string;
  baseUrn?: string;
  source: 'builtin' | 'r2';
  url?: string;
  key?: string;
  revision?: string;
  size?: number;
  etag?: string;
  uploaded?: string;
}

export interface PublishedRevisionEntry {
  key: string;
  modelId: string;
  revision: string;
  size: number;
  etag?: string;
  uploaded?: string;
  customMetadata?: Record<string, string>;
}

export interface DraftSummaryEntry {
  id: string;
  modelId?: string;
  status?: string;
  updatedAt?: string;
}

export interface ModelsListResponse {
  models: ModelCatalogEntry[];
  revisions: PublishedRevisionEntry[];
  drafts: DraftSummaryEntry[];
}

const BUILTIN_CATALOG: ModelCatalogEntry[] = [
  {
    id: 'oiml-r60',
    kind: 'rec',
    title: 'OIML R 60:2021 — the eight-terms package (the LutaML surface)',
    version: '2021',
    baseUrn: 'urn:oiml:pub:r:60:2021',
    source: 'builtin',
    url: '/studio/models/oiml-r60.prl',
  },
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
    },
  });
}

function parsePublishedKey(key: string): { modelId: string; revision: string } {
  const withoutPrefix = key.startsWith('published/') ? key.slice('published/'.length) : key;
  const parts = withoutPrefix.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const modelId = parts[0];
    const filename = parts.slice(1).join('/');
    const revision = filename.replace(/\.prl$/i, '');
    return { modelId, revision };
  }
  const single = (parts[0] || withoutPrefix).replace(/\.prl$/i, '');
  return { modelId: single, revision: 'latest' };
}

function formatUploaded(uploaded: Date | string | undefined): string | undefined {
  if (!uploaded) return undefined;
  if (uploaded instanceof Date) return uploaded.toISOString();
  return String(uploaded);
}

export async function listModels(
  env: ModelsApiEnv,
  options?: { prefix?: string },
): Promise<ModelsListResponse> {
  const models: ModelCatalogEntry[] = [...BUILTIN_CATALOG];
  const revisions: PublishedRevisionEntry[] = [];
  const drafts: DraftSummaryEntry[] = [];

  if (env.MODELS_BUCKET) {
    const prefix = options?.prefix
      ? options.prefix.startsWith('published/')
        ? options.prefix
        : `published/${options.prefix}`
      : 'published/';

    const listed = await env.MODELS_BUCKET.list({ prefix });
    for (const obj of listed.objects ?? []) {
      // Skip non-.prl metadata pointers such as published/<model>/latest.json
      if (!obj.key.endsWith('.prl')) {
        continue;
      }
      const { modelId, revision } = parsePublishedKey(obj.key);
      const uploaded = formatUploaded(obj.uploaded);
      revisions.push({
        key: obj.key,
        modelId,
        revision,
        size: obj.size,
        etag: obj.etag,
        uploaded,
        customMetadata: obj.customMetadata,
      });

      const title =
        obj.customMetadata?.title || `${modelId} (${revision})`;
      models.push({
        id: modelId,
        kind: obj.customMetadata?.kind || 'rec',
        title,
        version: obj.customMetadata?.version || revision,
        source: 'r2',
        key: obj.key,
        revision,
        size: obj.size,
        etag: obj.etag,
        uploaded,
      });
    }
  }

  // Private draft metadata is intentionally excluded from the unauthenticated
  // public catalog; authenticated callers use GET /api/drafts instead.
  return { models, revisions, drafts };
}

const MAX_MODEL_BODY_BYTES = 5 * 1024 * 1024;

async function handleValidateEndpoint(request: Request): Promise<Response> {
  const contentType = (request.headers.get('content-type') || '').toLowerCase();
  const rawBody = await request.text();

  if (rawBody.length > MAX_MODEL_BODY_BYTES) {
    return jsonResponse({ error: 'Request body exceeds 5 MB limit.' }, 413);
  }

  if (!rawBody || rawBody.trim().length === 0) {
    return jsonResponse({ error: 'Request body is required.' }, 400);
  }

  let source: string | undefined;
  let modelId: string | undefined;

  const looksLikeJson =
    contentType.includes('application/json') ||
    (!contentType.includes('text/plain') && rawBody.trimStart().startsWith('{'));

  if (looksLikeJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return jsonResponse({ error: 'Request body must be a JSON object.' }, 400);
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.source !== 'string' || obj.source.trim().length === 0) {
      return jsonResponse({ error: 'Missing or empty `source` string.' }, 400);
    }
    source = obj.source;
    if (typeof obj.modelId === 'string') {
      modelId = obj.modelId;
    }
  } else {
    source = rawBody;
  }

  const report: RecommendationValidationReport = await validateRecommendation(source, { modelId });
  return jsonResponse(report, 200);
}

async function handleDiffEndpoint(request: Request): Promise<Response> {
  const declaredLength = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declaredLength) && declaredLength > MAX_MODEL_BODY_BYTES) {
    return jsonResponse({ error: 'Request body exceeds 5 MB limit.' }, 413);
  }
  const rawBody = await request.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_MODEL_BODY_BYTES) {
    return jsonResponse({ error: 'Request body exceeds 5 MB limit.' }, 413);
  }
  if (!rawBody || rawBody.trim().length === 0) {
    return jsonResponse({ error: 'Request body is required.' }, 400);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return jsonResponse({ error: 'Request body must be a JSON object.' }, 400);
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.sourceA !== 'string' || typeof obj.sourceB !== 'string') {
    return jsonResponse(
      { error: 'Both `sourceA` and `sourceB` string fields are required.' },
      400,
    );
  }

  const aLabel = typeof obj.aLabel === 'string' ? obj.aLabel : undefined;
  const bLabel = typeof obj.bLabel === 'string' ? obj.bLabel : undefined;

  const report: ModelDiffReport = await diffRecommendationModels(obj.sourceA, obj.sourceB, {
    aLabel,
    bLabel,
  });
  return jsonResponse(report, 200);
}

export async function handleModelsApi(
  request: Request,
  env: ModelsApiEnv,
): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;

  if (path !== '/api/models' && !path.startsWith('/api/models/')) {
    return null;
  }

  const method = request.method.toUpperCase();

  if (path === '/api/models') {
    if (method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed.' }, 405);
    }
    const prefix = url.searchParams.get('prefix') || undefined;
    const catalog = await listModels(env, { prefix });
    return jsonResponse(catalog, 200);
  }

  if (path === '/api/models/validate') {
    if (method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed.' }, 405);
    }
    return handleValidateEndpoint(request);
  }

  if (path === '/api/models/diff') {
    if (method !== 'POST') {
      return jsonResponse({ error: 'Method not allowed.' }, 405);
    }
    return handleDiffEndpoint(request);
  }

  const revMatch = path.match(/^\/api\/models\/([A-Za-z0-9][A-Za-z0-9._-]*)\/revisions\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
  if (revMatch) {
    if (method !== 'GET') {
      return jsonResponse({ error: 'Method not allowed.' }, 405);
    }
    if (!env.MODELS_BUCKET || typeof env.MODELS_BUCKET.get !== 'function') {
      return jsonResponse({ error: 'Published model storage is not configured.' }, 404);
    }
    const modelId = revMatch[1];
    const rev = revMatch[2].endsWith('.prl') ? revMatch[2] : `${revMatch[2]}.prl`;
    const key = `published/${modelId}/${rev}`;
    const obj = await env.MODELS_BUCKET.get(key);
    if (!obj) {
      return jsonResponse({ error: `Published revision not found: ${key}` }, 404);
    }
    const text = await obj.text();
    return new Response(text, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300',
      },
    });
  }

  return jsonResponse({ error: 'Not found.' }, 404);
}
