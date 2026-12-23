import { HttpError } from '../auth/oidc.ts';
import type {
  AuthenticatedUser,
  D1DatabaseLike,
  DraftRecord,
  SnapshotRecord,
  WorkerEnv
} from '../types.ts';

export async function appendAuditLog(
  db: D1DatabaseLike,
  input: {
    actorId: string;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
  }
): Promise<void> {
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  await db
    .prepare(
      'INSERT INTO audit_log (id, actor_id, action, resource_type, resource_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(
      id,
      input.actorId,
      input.action,
      input.resourceType,
      input.resourceId,
      JSON.stringify(input.metadata ?? {}),
      now
    )
    .run();
}

export async function computeSha256Hex(content: string | ArrayBuffer): Promise<string> {
  const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content;
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hashArray = Array.from(new Uint8Array(digest));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

const SAFE_MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const VALID_DRAFT_STATUSES = new Set(['active', 'archived', 'submitted']);

export function assertValidModelId(modelId: string): void {
  if (!modelId || !SAFE_MODEL_ID_RE.test(modelId) || modelId.includes('..')) {
    throw new HttpError(
      400,
      'invalid_model_id',
      'modelId must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ and may not contain path traversal.'
    );
  }
}

export async function createDraft(
  env: WorkerEnv,
  user: AuthenticatedUser,
  input: {
    modelId: string;
    title: string;
    content: string;
    baseVersion?: string;
  }
): Promise<DraftRecord> {
  if (!input.modelId || !input.title || typeof input.content !== 'string') {
    throw new HttpError(400, 'invalid_draft_input', 'modelId, title, and content are required.');
  }
  assertValidModelId(input.modelId);

  const id = crypto.randomUUID();
  const r2Key = `drafts/${id}/current.prl`;
  const now = new Date().toISOString();
  const baseVersion = input.baseVersion ?? '';

  await env.MODELS_BUCKET.put(r2Key, input.content, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: { draftId: id, modelId: input.modelId }
  });

  await env.DB.prepare(
    'INSERT INTO drafts (id, model_id, title, author_id, r2_key, base_version, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(id, input.modelId, input.title, user.id, r2Key, baseVersion, 'active', now, now)
    .run();

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'draft.create',
    resourceType: 'draft',
    resourceId: id,
    metadata: { modelId: input.modelId, title: input.title, r2Key }
  });

  return {
    id,
    model_id: input.modelId,
    title: input.title,
    author_id: user.id,
    r2_key: r2Key,
    base_version: baseVersion,
    status: 'active',
    created_at: now,
    updated_at: now
  };
}

export async function getDraft(
  env: WorkerEnv,
  id: string
): Promise<{ draft: DraftRecord; content: string } | null> {
  const draft = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?')
    .bind(id)
    .first<DraftRecord>();
  if (!draft) return null;

  const obj = await env.MODELS_BUCKET.get(draft.r2_key);
  if (!obj) {
    throw new HttpError(
      500,
      'draft_payload_missing',
      `Draft ${id} payload missing in R2 (${draft.r2_key}).`
    );
  }
  const content = await obj.text();
  return { draft, content };
}

export async function listDrafts(
  env: WorkerEnv,
  filters?: { modelId?: string; authorId?: string; status?: string }
): Promise<DraftRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters?.modelId) {
    clauses.push('model_id = ?');
    params.push(filters.modelId);
  }
  if (filters?.authorId) {
    clauses.push('author_id = ?');
    params.push(filters.authorId);
  }
  if (filters?.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const query = `SELECT * FROM drafts ${where} ORDER BY updated_at DESC`;
  const res = await env.DB.prepare(query).bind(...params).all<DraftRecord>();
  return res.results;
}

export async function updateDraft(
  env: WorkerEnv,
  user: AuthenticatedUser,
  id: string,
  input: { title?: string; content?: string; status?: string }
): Promise<DraftRecord> {
  const existing = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?')
    .bind(id)
    .first<DraftRecord>();
  if (!existing) {
    throw new HttpError(404, 'draft_not_found', `Draft ${id} not found.`);
  }
  if (existing.author_id !== user.id && !user.roles.includes('owner')) {
    throw new HttpError(403, 'forbidden', 'Only the draft author or an owner may update this draft.');
  }

  const now = new Date().toISOString();
  const nextTitle = input.title ?? existing.title;
  const nextStatus = input.status ?? existing.status;
  if (!VALID_DRAFT_STATUSES.has(nextStatus)) {
    throw new HttpError(400, 'invalid_draft_status', `Invalid draft status: ${nextStatus}`);
  }

  if (typeof input.content === 'string') {
    await env.MODELS_BUCKET.put(existing.r2_key, input.content, {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      customMetadata: { draftId: id, modelId: existing.model_id }
    });
  }

  await env.DB.prepare(
    'UPDATE drafts SET title = ?, status = ?, updated_at = ? WHERE id = ?'
  )
    .bind(nextTitle, nextStatus, now, id)
    .run();

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'draft.update',
    resourceType: 'draft',
    resourceId: id,
    metadata: {
      titleUpdated: input.title !== undefined,
      contentUpdated: typeof input.content === 'string',
      status: nextStatus
    }
  });

  return {
    ...existing,
    title: nextTitle,
    status: nextStatus,
    updated_at: now
  };
}

export async function createSnapshot(
  env: WorkerEnv,
  user: AuthenticatedUser,
  draftId: string,
  input?: { provenance?: Record<string, unknown> }
): Promise<SnapshotRecord> {
  const found = await getDraft(env, draftId);
  if (!found) {
    throw new HttpError(404, 'draft_not_found', `Draft ${draftId} not found.`);
  }

  const { draft, content } = found;
  const maxRow = await env.DB.prepare(
    'SELECT COALESCE(MAX(version_number), 0) AS max_ver FROM snapshots WHERE draft_id = ?'
  )
    .bind(draftId)
    .first<{ max_ver: number }>();

  const versionNumber = Number(maxRow?.max_ver ?? 0) + 1;
  const snapshotId = crypto.randomUUID();
  const r2Key = `snapshots/${draft.model_id}/${snapshotId}.prl`;
  const sha256 = await computeSha256Hex(content);
  const now = new Date().toISOString();
  const provenanceJson = JSON.stringify({
    draftId,
    modelId: draft.model_id,
    baseVersion: draft.base_version,
    createdBy: user.id,
    ...input?.provenance
  });

  await env.MODELS_BUCKET.put(r2Key, content, {
    httpMetadata: { contentType: 'text/plain; charset=utf-8' },
    customMetadata: {
      snapshotId,
      draftId,
      modelId: draft.model_id,
      versionNumber: String(versionNumber),
      sha256
    }
  });

  await env.DB.prepare(
    'INSERT INTO snapshots (id, draft_id, model_id, version_number, r2_key, sha256, created_by, created_at, provenance_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      snapshotId,
      draftId,
      draft.model_id,
      versionNumber,
      r2Key,
      sha256,
      user.id,
      now,
      provenanceJson
    )
    .run();

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'snapshot.create',
    resourceType: 'snapshot',
    resourceId: snapshotId,
    metadata: { draftId, modelId: draft.model_id, versionNumber, sha256, r2Key }
  });

  return {
    id: snapshotId,
    draft_id: draftId,
    model_id: draft.model_id,
    version_number: versionNumber,
    r2_key: r2Key,
    sha256,
    created_by: user.id,
    created_at: now,
    provenance_json: provenanceJson
  };
}

export async function listSnapshots(env: WorkerEnv, draftId: string): Promise<SnapshotRecord[]> {
  const res = await env.DB.prepare(
    'SELECT * FROM snapshots WHERE draft_id = ? ORDER BY version_number DESC'
  )
    .bind(draftId)
    .all<SnapshotRecord>();
  return res.results;
}

export async function getSnapshotContent(
  env: WorkerEnv,
  snapshotId: string
): Promise<{ snapshot: SnapshotRecord; content: string } | null> {
  const snapshot = await env.DB.prepare('SELECT * FROM snapshots WHERE id = ?')
    .bind(snapshotId)
    .first<SnapshotRecord>();
  if (!snapshot) return null;

  const obj = await env.MODELS_BUCKET.get(snapshot.r2_key);
  if (!obj) {
    throw new HttpError(500, 'snapshot_payload_missing', `Snapshot R2 object ${snapshot.r2_key} missing.`);
  }
  const content = await obj.text();
  return { snapshot, content };
}
