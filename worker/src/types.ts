export type Role = 'author' | 'reviewer' | 'owner';

export interface D1ResultLike<T = Record<string, unknown>> {
  results: T[];
  success: boolean;
  meta: Record<string, unknown>;
}

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>>;
  run(): Promise<D1ResultLike>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface R2ObjectBodyLike {
  key: string;
  size: number;
  etag: string;
  httpMetadata?: Record<string, string>;
  customMetadata?: Record<string, string>;
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2PutOptionsLike {
  httpMetadata?: Record<string, string>;
  customMetadata?: Record<string, string>;
}

export interface R2ListResultLike {
  objects: Array<{ key: string; size: number; etag: string }>;
  truncated: boolean;
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectBodyLike | null>;
  put(key: string, value: string | ArrayBuffer | ArrayBufferView, options?: R2PutOptionsLike): Promise<R2ObjectBodyLike | null>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number }): Promise<R2ListResultLike>;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  MODELS_BUCKET: R2BucketLike;
  OIDC_ISSUER?: string;
  OIDC_CLIENT_ID?: string;
  OIDC_CLIENT_SECRET?: string;
  OIDC_REDIRECT_URI?: string;
  WRITE_PATHS_ENABLED?: string;
  GITHUB_TARGET_REPO?: string;
  GITHUB_BASE_BRANCH?: string;
  GITHUB_PUBLISH_TOKEN?: string;
  SESSION_SECRET?: string;
  ALLOW_FALLBACK_VALIDATOR?: string;
}

export interface AuthenticatedUser {
  id: string;
  sub: string;
  email: string;
  name: string;
  roles: Role[];
}

export interface DraftRecord {
  id: string;
  model_id: string;
  title: string;
  author_id: string;
  r2_key: string;
  base_version: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface SnapshotRecord {
  id: string;
  draft_id: string;
  model_id: string;
  version_number: number;
  r2_key: string;
  sha256: string;
  created_by: string;
  created_at: string;
  provenance_json: string;
}

export interface ValidationResult {
  valid: boolean;
  errors?: string[];
  warnings?: string[];
  checkedAt?: string;
  [key: string]: unknown;
}

export type ProposalStatus = 'open' | 'approved' | 'rejected' | 'published';

export interface ProposalRecord {
  id: string;
  draft_id: string;
  snapshot_id: string;
  model_id: string;
  title: string;
  summary: string;
  status: ProposalStatus;
  created_by: string;
  validation_json: string;
  created_at: string;
  updated_at: string;
}

export type ReviewDecision = 'approve' | 'reject' | 'comment';

export interface ReviewRecord {
  id: string;
  proposal_id: string;
  reviewer_id: string;
  decision: ReviewDecision;
  comment: string;
  created_at: string;
}

export type PublishTargetType = 'github_pr' | 'r2_bundle';

export interface PublicationRecord {
  id: string;
  proposal_id: string;
  snapshot_id: string;
  model_id: string;
  target_type: PublishTargetType;
  target_ref: string;
  provenance_json: string;
  validation_json: string;
  published_by: string;
  published_at: string;
}

export interface AuditEvent {
  id: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string;
  metadata_json: string;
  created_at: string;
}

export type ExtraRouteHandler = (request: Request, env: WorkerEnv) => Promise<Response | null>;
