import { HttpError, requireRole } from '../auth/oidc.ts';
import {
  appendAuditLog,
  assertValidModelId,
  computeSha256Hex,
  createSnapshot,
  getSnapshotContent
} from '../storage/drafts.ts';
import { validateRecommendation } from '../validation/recommendation.ts';
import type {
  AuthenticatedUser,
  DraftRecord,
  ProposalRecord,
  ProposalStatus,
  PublicationRecord,
  PublishTargetType,
  ReviewDecision,
  ReviewRecord,
  SnapshotRecord,
  ValidationResult,
  WorkerEnv
} from '../types.ts';

function assertWritePathsEnabled(env: WorkerEnv): void {
  if (env.WRITE_PATHS_ENABLED !== 'true') {
    throw new HttpError(
      403,
      'write_paths_disabled',
      'Write paths are owner-gated and currently disabled (WRITE_PATHS_ENABLED !== "true").'
    );
  }
}

export async function createProposal(
  env: WorkerEnv,
  user: AuthenticatedUser,
  input: {
    draftId: string;
    snapshotId?: string;
    title: string;
    summary?: string;
    validation?: ValidationResult;
  }
): Promise<ProposalRecord> {
  if (!input.draftId || !input.title) {
    throw new HttpError(
      400,
      'invalid_proposal_input',
      'draftId and title are required.'
    );
  }

  const draft = await env.DB.prepare('SELECT * FROM drafts WHERE id = ?')
    .bind(input.draftId)
    .first<DraftRecord>();
  if (!draft) {
    throw new HttpError(404, 'draft_not_found', `Draft ${input.draftId} not found.`);
  }
  if (draft.author_id !== user.id && !user.roles.includes('owner')) {
    throw new HttpError(
      403,
      'forbidden',
      'Only the draft author or an owner may create a proposal for this draft.'
    );
  }

  let snapshot: SnapshotRecord | null = null;
  if (input.snapshotId) {
    snapshot = await env.DB.prepare('SELECT * FROM snapshots WHERE id = ? AND draft_id = ?')
      .bind(input.snapshotId, input.draftId)
      .first<SnapshotRecord>();
    if (!snapshot) {
      throw new HttpError(
        404,
        'snapshot_not_found',
        `Snapshot ${input.snapshotId} not found for draft ${input.draftId}.`
      );
    }
  } else {
    snapshot = await createSnapshot(env, user, input.draftId, {
      provenance: { frozenForProposal: true }
    });
  }

  // Server-side validation: never trust client-supplied validation results.
  const snapshotData = await getSnapshotContent(env, snapshot.id);
  if (!snapshotData) {
    throw new HttpError(404, 'snapshot_not_found', `Snapshot ${snapshot.id} not found.`);
  }
  const requireKernel = env.ALLOW_FALLBACK_VALIDATOR !== 'true';
  const serverReport = await validateRecommendation(snapshotData.content, {
    modelId: snapshot.model_id,
    requireKernel
  });
  if (serverReport.validator === 'unavailable') {
    throw new HttpError(
      503,
      'validator_unavailable',
      'Recommendation validator kernel (@primmel/primmel) is unavailable.'
    );
  }
  const serverValidation: ValidationResult = {
    valid: serverReport.valid,
    errors: serverReport.issues.filter((i) => i.severity === 'error').map((i) => i.message),
    warnings: serverReport.issues.filter((i) => i.severity === 'warning').map((i) => i.message),
    validator: serverReport.validator,
    summary: serverReport.summary
  };

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const summary = input.summary ?? '';
  const validationJson = JSON.stringify(serverValidation);

  await env.DB.prepare(
    'INSERT INTO proposals (id, draft_id, snapshot_id, model_id, title, summary, status, created_by, validation_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      id,
      input.draftId,
      snapshot.id,
      snapshot.model_id,
      input.title,
      summary,
      'open',
      user.id,
      validationJson,
      now,
      now
    )
    .run();

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'proposal.create',
    resourceType: 'proposal',
    resourceId: id,
    metadata: {
      draftId: input.draftId,
      snapshotId: snapshot.id,
      modelId: snapshot.model_id,
      valid: serverValidation.valid
    }
  });

  return {
    id,
    draft_id: input.draftId,
    snapshot_id: snapshot.id,
    model_id: snapshot.model_id,
    title: input.title,
    summary,
    status: 'open',
    created_by: user.id,
    validation_json: validationJson,
    created_at: now,
    updated_at: now
  };
}

export async function listProposals(
  env: WorkerEnv,
  filters?: { status?: ProposalStatus; modelId?: string }
): Promise<ProposalRecord[]> {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (filters?.status) {
    clauses.push('status = ?');
    params.push(filters.status);
  }
  if (filters?.modelId) {
    clauses.push('model_id = ?');
    params.push(filters.modelId);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const res = await env.DB.prepare(`SELECT * FROM proposals ${where} ORDER BY updated_at DESC`)
    .bind(...params)
    .all<ProposalRecord>();
  return res.results;
}

export async function getProposal(
  env: WorkerEnv,
  id: string
): Promise<{
  proposal: ProposalRecord;
  reviews: ReviewRecord[];
  publications: PublicationRecord[];
} | null> {
  const proposal = await env.DB.prepare('SELECT * FROM proposals WHERE id = ?')
    .bind(id)
    .first<ProposalRecord>();
  if (!proposal) return null;

  const reviewsRes = await env.DB.prepare(
    'SELECT * FROM reviews WHERE proposal_id = ? ORDER BY created_at ASC'
  )
    .bind(id)
    .all<ReviewRecord>();

  const pubRes = await env.DB.prepare(
    'SELECT * FROM publications WHERE proposal_id = ? ORDER BY published_at DESC'
  )
    .bind(id)
    .all<PublicationRecord>();

  return {
    proposal,
    reviews: reviewsRes.results,
    publications: pubRes.results
  };
}

export async function submitReview(
  env: WorkerEnv,
  user: AuthenticatedUser,
  proposalId: string,
  input: { decision: ReviewDecision; comment?: string }
): Promise<{ review: ReviewRecord; proposal: ProposalRecord }> {
  requireRole(user, ['reviewer', 'owner']);

  if (!['approve', 'reject', 'comment'].includes(input.decision)) {
    throw new HttpError(400, 'invalid_review_decision', 'decision must be approve, reject, or comment.');
  }

  const proposal = await env.DB.prepare('SELECT * FROM proposals WHERE id = ?')
    .bind(proposalId)
    .first<ProposalRecord>();
  if (!proposal) {
    throw new HttpError(404, 'proposal_not_found', `Proposal ${proposalId} not found.`);
  }

  if (proposal.status === 'published') {
    throw new HttpError(409, 'proposal_already_published', 'Cannot review an already published proposal.');
  }
  if (proposal.status === 'rejected' && input.decision !== 'comment') {
    throw new HttpError(409, 'proposal_rejected', 'Cannot approve or re-reject a rejected proposal.');
  }

  const draftForReview = await env.DB.prepare('SELECT author_id FROM drafts WHERE id = ?')
    .bind(proposal.draft_id)
    .first<{ author_id: string }>();

  if (
    input.decision === 'approve' &&
    (proposal.created_by === user.id || draftForReview?.author_id === user.id)
  ) {
    throw new HttpError(
      403,
      'self_approval_forbidden',
      'Separation of duties: draft/proposal author cannot self-approve.'
    );
  }

  const reviewId = crypto.randomUUID();
  const now = new Date().toISOString();
  const comment = input.comment ?? '';

  await env.DB.prepare(
    'INSERT INTO reviews (id, proposal_id, reviewer_id, decision, comment, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  )
    .bind(reviewId, proposalId, user.id, input.decision, comment, now)
    .run();

  let nextStatus: ProposalStatus = proposal.status;
  if (input.decision === 'approve') nextStatus = 'approved';
  if (input.decision === 'reject') nextStatus = 'rejected';

  if (nextStatus !== proposal.status) {
    await env.DB.prepare('UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?')
      .bind(nextStatus, now, proposalId)
      .run();
  }

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'proposal.review',
    resourceType: 'proposal',
    resourceId: proposalId,
    metadata: { reviewId, decision: input.decision, nextStatus }
  });

  return {
    review: {
      id: reviewId,
      proposal_id: proposalId,
      reviewer_id: user.id,
      decision: input.decision,
      comment,
      created_at: now
    },
    proposal: {
      ...proposal,
      status: nextStatus,
      updated_at: nextStatus !== proposal.status ? now : proposal.updated_at
    }
  };
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

async function publishToGitHubPr(
  env: WorkerEnv,
  proposal: ProposalRecord,
  snapshot: SnapshotRecord,
  content: string,
  provenance: Record<string, unknown>,
  validation: ValidationResult,
  fetchFn: typeof fetch
): Promise<string> {
  if (!env.GITHUB_PUBLISH_TOKEN) {
    throw new HttpError(
      503,
      'github_token_missing',
      'GITHUB_PUBLISH_TOKEN is not configured for GitHub PR publishing.'
    );
  }

  const repo = env.GITHUB_TARGET_REPO || 'oimlsmart/model-library';
  const baseBranch = env.GITHUB_BASE_BRANCH || 'main';
  const apiBase = `https://api.github.com/repos/${repo}`;
  const headers = {
    Authorization: `Bearer ${env.GITHUB_PUBLISH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'Content-Type': 'application/json',
    'User-Agent': 'oimlsmart-studio-worker'
  };

  // 1. Get base branch ref SHA
  const refRes = await fetchFn(`${apiBase}/git/ref/heads/${baseBranch}`, { headers });
  if (!refRes.ok) {
    throw new HttpError(502, 'github_api_error', `Failed to read base branch ${baseBranch}.`);
  }
  const refJson = (await refRes.json()) as { object?: { sha?: string } };
  const baseSha = refJson.object?.sha;
  if (!baseSha) {
    throw new HttpError(502, 'github_api_error', 'Base branch SHA missing from GitHub response.');
  }

  // 2. Create feature branch
  const branchName = `studio/${proposal.model_id}-${snapshot.id.slice(0, 8)}`;
  const createRefRes = await fetchFn(`${apiBase}/git/refs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      ref: `refs/heads/${branchName}`,
      sha: baseSha
    })
  });
  if (!createRefRes.ok) {
    throw new HttpError(502, 'github_api_error', `Failed to create branch ${branchName}.`);
  }

  // 3. Check if file exists on branch to get sha for update
  const filePath = `models/${proposal.model_id}.prl`;
  let existingFileSha: string | undefined;
  const getFileRes = await fetchFn(`${apiBase}/contents/${filePath}?ref=${branchName}`, { headers });
  if (getFileRes.ok) {
    const fileJson = (await getFileRes.json()) as { sha?: string };
    existingFileSha = fileJson.sha;
  }

  // 4. Commit updated model
  const commitRes = await fetchFn(`${apiBase}/contents/${filePath}`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      message: `studio: publish ${proposal.model_id} (v${snapshot.version_number})`,
      content: encodeBase64Utf8(content),
      branch: branchName,
      ...(existingFileSha ? { sha: existingFileSha } : {})
    })
  });
  if (!commitRes.ok) {
    throw new HttpError(502, 'github_api_error', `Failed to commit ${filePath} to ${branchName}.`);
  }

  // 5. Open PR with provenance & validation summary
  const prBody = [
    `## OIML SMART Studio Publication`,
    ``,
    `- **Proposal ID**: \`${proposal.id}\``,
    `- **Model ID**: \`${proposal.model_id}\``,
    `- **Snapshot ID**: \`${snapshot.id}\` (v${snapshot.version_number})`,
    `- **SHA-256**: \`${snapshot.sha256}\``,
    `- **Validation**: ${validation.valid ? 'PASS' : 'FAIL'}`,
    ``,
    `### Summary`,
    proposal.summary || '_No summary provided._',
    ``,
    `### Provenance`,
    '```json',
    JSON.stringify(provenance, null, 2),
    '```'
  ].join('\n');

  const prRes = await fetchFn(`${apiBase}/pulls`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: `[Studio] ${proposal.title}`,
      head: branchName,
      base: baseBranch,
      body: prBody
    })
  });
  if (!prRes.ok) {
    throw new HttpError(502, 'github_api_error', 'Failed to open GitHub pull request.');
  }

  const prJson = (await prRes.json()) as { html_url?: string; number?: number };
  return prJson.html_url || `pr#${prJson.number ?? 'unknown'}`;
}

export async function publishProposal(
  env: WorkerEnv,
  user: AuthenticatedUser,
  proposalId: string,
  input: {
    targetType: PublishTargetType;
    provenance?: Record<string, unknown>;
    fetchFn?: typeof fetch;
  }
): Promise<PublicationRecord> {
  assertWritePathsEnabled(env);
  requireRole(user, ['reviewer', 'owner']);

  if (input.targetType !== 'github_pr' && input.targetType !== 'r2_bundle') {
    throw new HttpError(400, 'invalid_publish_target', 'targetType must be github_pr or r2_bundle.');
  }

  const proposal = await env.DB.prepare('SELECT * FROM proposals WHERE id = ?')
    .bind(proposalId)
    .first<ProposalRecord>();
  if (!proposal) {
    throw new HttpError(404, 'proposal_not_found', `Proposal ${proposalId} not found.`);
  }

  const draftForPublish = await env.DB.prepare('SELECT author_id FROM drafts WHERE id = ?')
    .bind(proposal.draft_id)
    .first<{ author_id: string }>();

  if (proposal.created_by === user.id || draftForPublish?.author_id === user.id) {
    throw new HttpError(
      403,
      'self_publish_forbidden',
      'Separation of duties: draft/proposal author cannot publish their own proposal.'
    );
  }

  if (proposal.status !== 'approved') {
    throw new HttpError(
      409,
      'proposal_not_approved',
      `Proposal must be in 'approved' status before publishing (current: '${proposal.status}').`
    );
  }

  assertValidModelId(proposal.model_id);

  const snapshotData = await getSnapshotContent(env, proposal.snapshot_id);
  if (!snapshotData) {
    throw new HttpError(404, 'snapshot_not_found', `Snapshot ${proposal.snapshot_id} not found.`);
  }
  const { snapshot, content } = snapshotData;

  // Re-verify immutable snapshot integrity against D1 SHA-256 before publishing.
  const actualSha256 = await computeSha256Hex(content);
  if (actualSha256 !== snapshot.sha256) {
    throw new HttpError(
      409,
      'snapshot_integrity_mismatch',
      `Snapshot ${snapshot.id} content SHA-256 mismatch (expected ${snapshot.sha256}, got ${actualSha256}).`
    );
  }

  // Re-run server-side Recommendation validation on the actual snapshot payload.
  const requireKernel = env.ALLOW_FALLBACK_VALIDATOR !== 'true';
  const serverReport = await validateRecommendation(content, {
    modelId: proposal.model_id,
    requireKernel
  });
  if (serverReport.validator === 'unavailable') {
    throw new HttpError(
      503,
      'validator_unavailable',
      'Recommendation validator kernel (@primmel/primmel) is unavailable; refusing to publish.'
    );
  }
  const validation: ValidationResult = {
    valid: serverReport.valid,
    errors: serverReport.issues.filter((i) => i.severity === 'error').map((i) => i.message),
    warnings: serverReport.issues.filter((i) => i.severity === 'warning').map((i) => i.message),
    validator: serverReport.validator,
    summary: serverReport.summary
  };
  if (validation.valid !== true) {
    throw new HttpError(
      422,
      'validation_failed',
      'Cannot publish proposal with failing server-side validation.'
    );
  }

  const now = new Date().toISOString();
  const provenance: Record<string, unknown> = {
    proposalId: proposal.id,
    draftId: proposal.draft_id,
    snapshotId: snapshot.id,
    modelId: proposal.model_id,
    versionNumber: snapshot.version_number,
    sha256: snapshot.sha256,
    authorId: proposal.created_by,
    publishedBy: user.id,
    publishedAt: now,
    ...input.provenance
  };

  let targetRef: string;
  if (input.targetType === 'r2_bundle') {
    const countRow = await env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM publications WHERE model_id = ? AND target_type = 'r2_bundle'"
    )
      .bind(proposal.model_id)
      .first<{ cnt: number }>();
    const nextRev = Number(countRow?.cnt ?? 0) + 1;
    const bundleKey = `published/${proposal.model_id}/v${nextRev}.prl`;
    const latestKey = `published/${proposal.model_id}/latest.json`;

    await env.MODELS_BUCKET.put(bundleKey, content, {
      httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      customMetadata: {
        modelId: proposal.model_id,
        revision: String(nextRev),
        snapshotId: snapshot.id,
        sha256: snapshot.sha256
      }
    });

    await env.MODELS_BUCKET.put(
      latestKey,
      JSON.stringify(
        {
          modelId: proposal.model_id,
          revision: nextRev,
          bundleKey,
          snapshotId: snapshot.id,
          sha256: snapshot.sha256,
          provenance,
          validation
        },
        null,
        2
      ),
      {
        httpMetadata: { contentType: 'application/json; charset=utf-8' }
      }
    );

    targetRef = bundleKey;
  } else {
    targetRef = await publishToGitHubPr(
      env,
      proposal,
      snapshot,
      content,
      provenance,
      validation,
      input.fetchFn ?? fetch
    );
  }

  const publicationId = crypto.randomUUID();
  const provenanceJson = JSON.stringify(provenance);
  const validationJson = JSON.stringify(validation);

  await env.DB.prepare('UPDATE proposals SET status = ?, updated_at = ? WHERE id = ?')
    .bind('published', now, proposal.id)
    .run();

  await env.DB.prepare(
    'INSERT INTO publications (id, proposal_id, snapshot_id, model_id, target_type, target_ref, provenance_json, validation_json, published_by, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      publicationId,
      proposal.id,
      snapshot.id,
      proposal.model_id,
      input.targetType,
      targetRef,
      provenanceJson,
      validationJson,
      user.id,
      now
    )
    .run();

  await appendAuditLog(env.DB, {
    actorId: user.id,
    action: 'proposal.publish',
    resourceType: 'publication',
    resourceId: publicationId,
    metadata: {
      proposalId: proposal.id,
      snapshotId: snapshot.id,
      modelId: proposal.model_id,
      targetType: input.targetType,
      targetRef
    }
  });

  return {
    id: publicationId,
    proposal_id: proposal.id,
    snapshot_id: snapshot.id,
    model_id: proposal.model_id,
    target_type: input.targetType,
    target_ref: targetRef,
    provenance_json: provenanceJson,
    validation_json: validationJson,
    published_by: user.id,
    published_at: now
  };
}
