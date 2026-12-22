interface SqlStatement {
  bind(...values: (string | number | null)[]): SqlStatement;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  first<T = Record<string, unknown>>(column?: string): Promise<T | null>;
  run(): Promise<unknown>;
}
interface SqlDatabase {
  prepare(sql: string): SqlStatement;
}
interface R2ObjectBody {
  text(): Promise<string>;
  body?: ReadableStream<Uint8Array>;
}
interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  put(key: string, value: string | ArrayBuffer | Uint8Array, options?: { httpMetadata?: Record<string, string> }): Promise<unknown>;
  delete?(key: string): Promise<unknown>;
}

interface Env {
  DB: SqlDatabase;
  ARTIFACTS: R2Bucket;
  OIDC_ISSUER?: string;
  OIDC_AUDIENCE?: string;
  ADMIN_TOKEN?: string;
  GITHUB_TOKEN?: string;
  MODEL_LIBRARY_REPO?: string;
  MODEL_LIBRARY_PATH_PREFIX?: string;
  PUBLIC_ORIGIN?: string;
}

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version",
};
const API_SCHEMA = "oiml-studio-api/1";
const SERVICE_NAME = "oiml-studio-worker";
const SERVICE_VERSION = "0.1.0";

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(`${JSON.stringify(body, null, 2)}\n`, {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...CORS, ...headers },
  });
}
function problem(status: number, code: string, message: string): Response {
  return json({ schema: API_SCHEMA, error: { code, message } }, status, { "Cache-Control": "no-store" });
}
function methodNotAllowed(allow: string): Response {
  return json({ schema: API_SCHEMA, error: { code: "method_not_allowed", message: `Allowed: ${allow}` } }, 405, { Allow: allow });
}

function normalizePath(pathname: string): string {
  let p = pathname;
  if (p === "/studio" || p.startsWith("/studio/")) p = p.slice("/studio".length) || "/";
  if (p === "/api" || p.startsWith("/api/")) p = p.slice("/api".length) || "/";
  return p.replace(/\/+$/, "") || "/";
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function decodeJsonPart(part: string): Record<string, unknown> | null {
  try {
    return JSON.parse(new TextDecoder().decode(base64UrlToBytes(part))) as Record<string, unknown>;
  } catch {
    return null;
  }
}

interface Principal {
  sub: string;
  email?: string;
  roles: string[];
  name?: string;
}

let jwksCache: { url: string; keys: Record<string, unknown>[]; at: number } | null = null;
async function loadJwks(issuer: string): Promise<Record<string, unknown>[]> {
  const base = issuer.replace(/\/+$/, "");
  const configUrl = `${base}/.well-known/openid-configuration`;
  const jwksUrl = `${base}/jwks.json`;
  if (jwksCache && jwksCache.url === jwksUrl && Date.now() - jwksCache.at < 3600_000) return jwksCache.keys;
  let url = jwksUrl;
  try {
    const cfg = await fetch(configUrl);
    if (cfg.ok) {
      const doc = await cfg.json() as { jwks_uri?: string };
      if (typeof doc.jwks_uri === "string") url = doc.jwks_uri;
    }
  } catch {
    // Fall back to the conventional /jwks.json path.
  }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`JWKS fetch failed: HTTP ${res.status}`);
  const doc = await res.json() as { keys?: Record<string, unknown>[] };
  const keys = Array.isArray(doc.keys) ? doc.keys : [];
  jwksCache = { url: jwksUrl, keys, at: Date.now() };
  return keys;
}

async function verifyOidcToken(token: string, env: Env): Promise<Principal | null> {
  if (env.ADMIN_TOKEN && token === env.ADMIN_TOKEN) return { sub: "admin", roles: ["admin"] };
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const header = decodeJsonPart(parts[0]);
  const payload = decodeJsonPart(parts[1]);
  if (!header || !payload) return null;
  if (header.alg !== "ES256") return null;
  const issuer = (env.OIDC_ISSUER ?? "https://id.oimlsmart.org").replace(/\/+$/, "");
  if (payload.iss !== issuer) return null;
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= Date.now()) return null;
  if (env.OIDC_AUDIENCE) {
    const aud = payload.aud;
    const ok = typeof aud === "string" ? aud === env.OIDC_AUDIENCE : Array.isArray(aud) && aud.includes(env.OIDC_AUDIENCE);
    if (!ok) return null;
  }
  try {
    const keys = await loadJwks(issuer);
    const kid = typeof header.kid === "string" ? header.kid : "";
    const jwk = keys.find((k) => k.kid === kid) ?? keys.find((k) => Array.isArray(k.use) ? false : true);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk as JsonWebKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const data = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sig = base64UrlToBytes(parts[2]);
    const verified = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, data);
    if (!verified) return null;
    const rolesRaw = payload.roles ?? payload.groups;
    const roles = Array.isArray(rolesRaw) ? rolesRaw.map(String) : typeof rolesRaw === "string" ? [rolesRaw] : [];
    return {
      sub: String(payload.sub ?? ""),
      email: typeof payload.email === "string" ? payload.email : undefined,
      name: typeof payload.name === "string" ? payload.name : undefined,
      roles,
    };
  } catch {
    return null;
  }
}

async function authenticate(request: Request, env: Env): Promise<Principal | null> {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return null;
  return verifyOidcToken(match[1].trim(), env);
}

function validateModelContent(content: string): { valid: boolean; issues: string[]; stats: Record<string, number> } {
  const issues: string[] = [];
  const lines = content.split(/\r?\n/);
  if (content.trim() === "") issues.push("Model content is empty");
  if (!/\bpackage\b/.test(content)) issues.push("Missing package declaration");
  if (!/\bprocess\b/.test(content)) issues.push("No process block found");
  const processes = (content.match(/\bprocess\b/g) ?? []).length;
  const requirements = (content.match(/\brequirement\b/g) ?? []).length;
  const bytes = new TextEncoder().encode(content).length;
  if (bytes > 5 * 1024 * 1024) issues.push("Model exceeds 5 MiB draft limit");
  return { valid: issues.length === 0, issues, stats: { lines: lines.length, bytes, processes, requirements } };
}

function diffModelTexts(from: string, to: string): Record<string, unknown> {
  const a = from.split(/\r?\n/);
  const b = to.split(/\r?\n/);
  const counts = (lines: string[]) => {
    const map = new Map<string, number>();
    for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
    return map;
  };
  const ca = counts(a);
  const cb = counts(b);
  const added: string[] = [];
  const removed: string[] = [];
  for (const [line, n] of cb) {
    const diff = n - (ca.get(line) ?? 0);
    for (let i = 0; i < diff; i++) added.push(line);
  }
  for (const [line, n] of ca) {
    const diff = n - (cb.get(line) ?? 0);
    for (let i = 0; i < diff; i++) removed.push(line);
  }
  // Preserve approximate source order, bounded for response size.
  const addSet = new Map<string, number>();
  for (const line of added) addSet.set(line, (addSet.get(line) ?? 0) + 1);
  const removedSet = new Map<string, number>();
  for (const line of removed) removedSet.set(line, (removedSet.get(line) ?? 0) + 1);
  const unified: string[] = [];
  const emit = (prefix: "-" | "+", line: string) => {
    const map = prefix === "-" ? removedSet : addSet;
    const left = map.get(line) ?? 0;
    while (left > 0 && unified.length < 500) {
      unified.push(`${prefix}${line}`);
      map.set(line, left - 1);
      return;
    }
  };
  for (const line of a) emit("-", line);
  for (const line of b) emit("+", line);
  return {
    schema: `${API_SCHEMA}/diff`,
    added: added.length,
    removed: removed.length,
    truncated: added.length + removed.length > 500,
    unified: unified.join("\n"),
  };
}

async function audit(env: Env, actor: string, action: string, target: string | null, detail: Record<string, unknown> = {}) {
  const id = `evt-${crypto.randomUUID()}`;
  await env.DB.prepare(
    "INSERT INTO audit_events(id, actor, action, target, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).bind(id, actor, action, target, JSON.stringify(detail), new Date().toISOString()).run();
}

async function getDraft(env: Env, id: string): Promise<Record<string, unknown> | null> {
  const row = await env.DB.prepare("SELECT * FROM drafts WHERE id = ?").bind(id).first<Record<string, unknown>>();
  return row ?? null;
}

async function getDraftContent(env: Env, row: Record<string, unknown>): Promise<string> {
  const object = await env.ARTIFACTS.get(String(row.content_key));
  if (!object) throw new Error(`draft content missing for ${row.id}`);
  return object.text();
}

function draftSummary(row: Record<string, unknown>) {
  return {
    id: row.id,
    model_id: row.model_id,
    title: row.title,
    status: row.status,
    author_sub: row.author_sub,
    author_email: row.author_email,
    revision: row.revision,
    sha256: row.sha256,
    created_at: row.created_at,
    updated_at: row.updated_at,
    review_notes: row.review_notes,
  };
}

async function listModels(env: Env) {
  const rows = await env.DB.prepare("SELECT * FROM models ORDER BY id").all<Record<string, unknown>>();
  return { schema: API_SCHEMA, count: rows.results.length, models: rows.results };
}

async function getModel(env: Env, id: string) {
  return env.DB.prepare("SELECT * FROM models WHERE id = ?").bind(id).first<Record<string, unknown>>();
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  let payload: unknown;
  try { payload = JSON.parse(await request.text()); } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }
  const msgs = Array.isArray(payload) ? payload : [payload];
  const out = [];
  for (const raw of msgs) {
    if (!raw || typeof raw !== "object") { out.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }); continue; }
    const msg = raw as Record<string, unknown>;
    const id = msg.id ?? null;
    const method = String(msg.method ?? "");
    if (method.startsWith("notifications/")) continue;
    if (method === "initialize") {
      const requested = (msg.params as Record<string, unknown> | undefined)?.protocolVersion;
      out.push({ jsonrpc: "2.0", id, result: {
        protocolVersion: typeof requested === "string" && ["2025-06-18", "2025-03-26", "2024-11-05"].includes(requested) ? requested : "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "oiml-studio-mcp", version: SERVICE_VERSION },
      } });
      continue;
    }
    if (method === "ping") { out.push({ jsonrpc: "2.0", id, result: {} }); continue; }
    if (method === "tools/list") {
      out.push({ jsonrpc: "2.0", id, result: { tools: [
        { name: "list_models", description: "List available SMART models", inputSchema: { type: "object", properties: {} } },
        { name: "get_model", description: "Fetch a model's metadata and PRL content", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
        { name: "validate_model", description: "Validate model content or a stored model id", inputSchema: { type: "object", properties: { id: { type: "string" }, content: { type: "string" } } } },
        { name: "diff_models", description: "Diff two model drafts or a model and a draft", inputSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } }, required: ["from", "to"] } },
      ] } });
      continue;
    }
    if (method === "tools/call") {
      const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
      const name = String(params.name ?? "");
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      try {
        if (name === "list_models") {
          const data = await listModels(env);
          out.push({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
        } else if (name === "get_model") {
          const modelId = String(args.id ?? "");
          const model = await getModel(env, modelId);
          if (!model) throw new Error(`Model not found: ${modelId}`);
          const obj = await env.ARTIFACTS.get(`models/${modelId}.prl`);
          const content = obj ? await obj.text() : null;
          const data = { ...model, content };
          out.push({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
        } else if (name === "validate_model") {
          let content = typeof args.content === "string" ? args.content : "";
          if (!content && typeof args.id === "string") {
            const obj = await env.ARTIFACTS.get(`models/${String(args.id)}.prl`);
            content = obj ? await obj.text() : "";
          }
          const data = validateModelContent(content);
          out.push({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
        } else if (name === "diff_models") {
          const from = String(args.from ?? "");
          const to = String(args.to ?? "");
          const contentOf = async (id: string) => {
            const draft = await getDraft(env, id);
            if (draft) return getDraftContent(env, draft);
            const obj = await env.ARTIFACTS.get(`models/${id}.prl`);
            if (!obj) throw new Error(`Model or draft not found: ${id}`);
            return obj.text();
          };
          const data = diffModelTexts(await contentOf(from), await contentOf(to));
          out.push({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
        } else {
          out.push({ jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown tool: ${name}` } });
        }
      } catch (e) {
        out.push({ jsonrpc: "2.0", id, error: { code: -32602, message: e instanceof Error ? e.message : String(e) } });
      }
      continue;
    }
    out.push({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
  if (out.length === 0) return new Response(null, { status: 202, headers: CORS });
  return json(Array.isArray(payload) ? out : out[0]);
}

const OPENAPI = {
  openapi: "3.1.0",
  info: { title: "OIML SMART Studio API", version: SERVICE_VERSION, description: "Backend API for SMART Studio: models, authenticated draft persistence, validation, diff, review/publish and MCP tools." },
  paths: {
    "/healthz": { get: { summary: "Health", responses: { "200": { description: "ok" } } } },
    "/v1/models": { get: { summary: "List models", responses: { "200": { description: "models" } } } },
    "/v1/models/{id}": { get: { summary: "Get model metadata/content", responses: { "200": { description: "model" } } } },
    "/v1/validate": { post: { summary: "Validate model content", responses: { "200": { description: "validation result" } } } },
    "/v1/diff": { get: { summary: "Diff models/drafts", responses: { "200": { description: "diff" } } } },
    "/v1/drafts": { get: { summary: "List drafts (authenticated)", responses: { "200": { description: "drafts" } } }, post: { summary: "Create draft (authenticated)", responses: { "201": { description: "draft" } } } },
    "/v1/drafts/{id}": { get: { summary: "Get draft", responses: { "200": { description: "draft" } } }, put: { summary: "Update draft revision", responses: { "200": { description: "draft" } } } },
    "/v1/drafts/{id}/submit": { post: { summary: "Submit draft for review", responses: { "200": { description: "draft" } } } },
    "/v1/drafts/{id}/approve": { post: { summary: "Approve draft", responses: { "200": { description: "draft" } } } },
    "/v1/drafts/{id}/publish": { post: { summary: "Publish approved draft (owner-gated GH config)", responses: { "200": { description: "published" } } } },
    "/v1/audit": { get: { summary: "Audit trail (admin)", responses: { "200": { description: "events" } } } },
    "/mcp": { post: { summary: "MCP endpoint", responses: { "200": { description: "JSON-RPC" } } } },
    "/openapi.json": { get: { summary: "OpenAPI", responses: { "200": { description: "document" } } } },
  },
};
const MCP_CARD = {
  $schema: "https://modelcontextprotocol.io/schemas/registry/server-card-1.json",
  name: "oiml-studio",
  display_name: "OIML SMART Studio API",
  version: SERVICE_VERSION,
  description: "Model listing, validation, diff and authenticated draft/review/publish workflow for OIML SMART Studio.",
  endpoint: "/mcp",
  transports: ["streamable-http"],
  protocol_versions: ["2025-06-18", "2025-03-26", "2024-11-05"],
  tools: ["list_models", "get_model", "validate_model", "diff_models"],
  auth: { status: "read-tools-public-write-actions-oidc" },
};

export async function handleFetch(request: Request, env: Env): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (method === "HEAD") {
    const res = await handleFetch(new Request(request.url, { method: "GET", headers: request.headers }), env);
    return new Response(null, { status: res.status, headers: res.headers });
  }
  const url = new URL(request.url);
  const path = normalizePath(url.pathname);

  if (path === "/" || path === "/index.json") {
    return json({
      schema: API_SCHEMA,
      service: SERVICE_NAME,
      version: SERVICE_VERSION,
      description: "SMART Studio backend: models, validation, diff, drafts, review/publish and MCP tools",
      docs: "https://www.oimlsmart.org/studio/",
      openapi: "/openapi.json",
      mcp: "/mcp",
      endpoints: {
        health: "/healthz",
        models: "/v1/models",
        validate: "/v1/validate",
        diff: "/v1/diff",
        drafts: "/v1/drafts",
        audit: "/v1/audit",
      },
    }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (path === "/healthz") {
    try {
      await env.DB.prepare("SELECT 1 AS ok").first();
      return json({ status: "ok", service: SERVICE_NAME, version: SERVICE_VERSION, db: "ok" }, 200, { "Cache-Control": "no-store" });
    } catch {
      return problem(503, "db_unavailable", "Studio database unavailable");
    }
  }
  if (path === "/openapi.json") {
    if (method !== "GET") return methodNotAllowed("GET");
    return json(OPENAPI, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (path === "/.well-known/mcp") return json(MCP_CARD, 200, { "Cache-Control": "public, max-age=300" });
  if (path === "/llms.txt") {
    return new Response("# OIML SMART Studio API\nGET /v1/models\nGET /v1/models/{id}\nPOST /v1/validate\nGET /v1/diff\nPOST /mcp\nAuthenticated draft/review/publish routes: /v1/drafts, /v1/drafts/{id}/{submit,approve,publish}\n", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", ...CORS } });
  }
  if (path === "/mcp") {
    if (method !== "POST") return methodNotAllowed("POST");
    return handleMcp(request, env);
  }
  if (path === "/v1/models" && method === "GET") return json(await listModels(env), 200, { "Cache-Control": "public, max-age=300" });
  if (path.startsWith("/v1/models/") && method === "GET") {
    const id = decodeURIComponent(path.slice("/v1/models/".length));
    const model = await getModel(env, id);
    if (!model) return problem(404, "not_found", `Model not found: ${id}`);
    const obj = await env.ARTIFACTS.get(`models/${id}.prl`);
    const content = obj ? await obj.text() : null;
    return json({ schema: API_SCHEMA, model: { ...model, content } }, 200, { "Cache-Control": "public, max-age=300" });
  }
  if (path === "/v1/validate") {
    if (method !== "POST") return methodNotAllowed("POST");
    let body: Record<string, unknown>;
    try { body = await request.json() as Record<string, unknown>; } catch { return problem(400, "invalid_json", "Request body must be JSON"); }
    let content = typeof body.content === "string" ? body.content : "";
    if (!content && typeof body.modelId === "string") {
      const obj = await env.ARTIFACTS.get(`models/${body.modelId}.prl`);
      content = obj ? await obj.text() : "";
    }
    const result = validateModelContent(content);
    return json({ schema: `${API_SCHEMA}/validation`, ...result }, 200);
  }
  if (path === "/v1/diff") {
    if (method !== "GET") return methodNotAllowed("GET");
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    if (!from || !to) return problem(400, "missing_parameters", "from and to are required");
    const contentOf = async (id: string) => {
      const draft = await getDraft(env, id);
      if (draft) return getDraftContent(env, draft);
      const obj = await env.ARTIFACTS.get(`models/${id}.prl`);
      if (!obj) return null;
      return obj.text();
    };
    const principal = await authenticate(request, env);
    const fromDraft = await getDraft(env, from);
    const toDraft = await getDraft(env, to);
    if ((fromDraft || toDraft) && !principal) return problem(401, "unauthorized", "Authentication required to diff drafts");
    const fromContent = await contentOf(from);
    const toContent = await contentOf(to);
    if (fromContent === null || toContent === null) return problem(404, "not_found", "One of the diff targets was not found");
    return json(diffModelTexts(fromContent, toContent), 200);
  }
  if (path === "/v1/drafts" && method === "GET") {
    const principal = await authenticate(request, env);
    if (!principal) return problem(401, "unauthorized", "OIDC bearer token required");
    const rows = await env.DB.prepare("SELECT * FROM drafts ORDER BY updated_at DESC").all<Record<string, unknown>>();
    return json({ schema: API_SCHEMA, count: rows.results.length, drafts: rows.results.map(draftSummary) });
  }
  if (path === "/v1/drafts" && method === "POST") {
    const principal = await authenticate(request, env);
    if (!principal) return problem(401, "unauthorized", "OIDC bearer token required");
    let body: Record<string, unknown>;
    try { body = await request.json() as Record<string, unknown>; } catch { return problem(400, "invalid_json", "Request body must be JSON"); }
    const modelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
    const content = typeof body.content === "string" ? body.content : "";
    if (!modelId || !content) return problem(400, "invalid_request", "modelId and content are required");
    const validation = validateModelContent(content);
    if (!validation.valid) return json({ schema: API_SCHEMA, error: { code: "validation_failed", message: "Draft content failed validation", validation } }, 422);
    const id = `draft-${crypto.randomUUID().slice(0, 12)}`;
    const key = `drafts/${id}/r1.prl`;
    const digest = await sha256Hex(content);
    const now = new Date().toISOString();
    await env.ARTIFACTS.put(key, content, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
    await env.DB.prepare("INSERT INTO drafts(id, model_id, title, content_key, status, author_sub, author_email, created_at, updated_at, revision, sha256, validation_json) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, 1, ?, ?)"
    ).bind(id, modelId, typeof body.title === "string" ? body.title : null, key, principal.sub, principal.email ?? null, now, now, digest, JSON.stringify(validation)).run();
    await env.DB.prepare("INSERT INTO draft_revisions(id, draft_id, revision, content_key, sha256, created_at, author_sub) VALUES (?, ?, 1, ?, ?, ?, ?)").bind(`rev-${crypto.randomUUID()}`, id, key, digest, now, principal.sub).run();
    await audit(env, principal.sub, "draft.create", id, { modelId, sha256: digest });
    const row = await getDraft(env, id);
    return json({ schema: API_SCHEMA, draft: draftSummary(row!), validation }, 201);
  }
  if (path.startsWith("/v1/drafts/")) {
    const rest = path.slice("/v1/drafts/".length);
    const [id, action, extra] = rest.split("/");
    if (!id || extra) return problem(404, "not_found", `No route for ${method} ${path}`);
    const principal = await authenticate(request, env);
    if (!principal) return problem(401, "unauthorized", "OIDC bearer token required");
    const row = await getDraft(env, id);
    if (!row) return problem(404, "not_found", `Draft not found: ${id}`);
    if (!action && method === "GET") {
      const content = await getDraftContent(env, row);
      const revisions = await env.DB.prepare("SELECT id, revision, sha256, created_at, author_sub FROM draft_revisions WHERE draft_id = ? ORDER BY revision ASC").bind(id).all();
      return json({ schema: API_SCHEMA, draft: { ...draftSummary(row), content }, revisions: revisions.results });
    }
    if (!action && method === "PUT") {
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; } catch { return problem(400, "invalid_json", "Request body must be JSON"); }
      const content = typeof body.content === "string" ? body.content : "";
      if (!content) return problem(400, "invalid_request", "content is required");
      if (String(row.status) === "published") return problem(409, "published", "Published drafts are immutable");
      const validation = validateModelContent(content);
      if (!validation.valid) return json({ schema: API_SCHEMA, error: { code: "validation_failed", message: "Draft content failed validation", validation } }, 422);
      const revision = Number(row.revision) + 1;
      const key = `drafts/${id}/r${revision}.prl`;
      const digest = await sha256Hex(content);
      const now = new Date().toISOString();
      await env.ARTIFACTS.put(key, content, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
      await env.DB.prepare("UPDATE drafts SET content_key = ?, title = COALESCE(?, title), revision = ?, sha256 = ?, validation_json = ?, updated_at = ? WHERE id = ?")
        .bind(key, typeof body.title === "string" ? body.title : null, revision, digest, JSON.stringify(validation), now, id).run();
      await env.DB.prepare("INSERT INTO draft_revisions(id, draft_id, revision, content_key, sha256, created_at, author_sub) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(`rev-${crypto.randomUUID()}`, id, revision, key, digest, now, principal.sub).run();
      await audit(env, principal.sub, "draft.update", id, { revision, sha256: digest });
      const updated = await getDraft(env, id);
      return json({ schema: API_SCHEMA, draft: draftSummary(updated!) });
    }
    if (action === "submit" && method === "POST") {
      if (row.status !== "draft") return problem(409, "invalid_state", `Cannot submit from status ${row.status}`);
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE drafts SET status = 'in_review', updated_at = ? WHERE id = ?").bind(now, id).run();
      await audit(env, principal.sub, "draft.submit", id, {});
      return json({ schema: API_SCHEMA, draft: draftSummary((await getDraft(env, id))!) });
    }
    if (action === "approve" && method === "POST") {
      const canReview = principal.roles.includes("admin") || principal.roles.includes("reviewer") || principal.roles.includes("editor") || principal.sub === "admin";
      if (!canReview) return problem(403, "forbidden", "Reviewer, editor or admin role required");
      if (row.status !== "in_review") return problem(409, "invalid_state", `Cannot approve from status ${row.status}`);
      let body: Record<string, unknown> = {};
      try { body = await request.json() as Record<string, unknown>; } catch { /* optional notes */ }
      const now = new Date().toISOString();
      await env.DB.prepare("UPDATE drafts SET status = 'approved', review_notes = ?, updated_at = ? WHERE id = ?").bind(typeof body.notes === "string" ? body.notes : null, now, id).run();
      await audit(env, principal.sub, "draft.approve", id, { notes: typeof body.notes === "string" ? body.notes : null });
      return json({ schema: API_SCHEMA, draft: draftSummary((await getDraft(env, id))!) });
    }
    if (action === "publish" && method === "POST") {
      const canPublish = principal.roles.includes("admin") || principal.roles.includes("editor") || principal.sub === "admin";
      if (!canPublish) return problem(403, "forbidden", "Editor or admin role required");
      if (row.status !== "approved") return problem(409, "invalid_state", "Draft must be approved before publishing");
      if (!env.GITHUB_TOKEN || !env.MODEL_LIBRARY_REPO) {
        return problem(503, "publish_not_configured", "Publishing requires GITHUB_TOKEN and MODEL_LIBRARY_REPO Worker secrets (owner-gated)");
      }
      const content = await getDraftContent(env, row);
      const pathPrefix = env.MODEL_LIBRARY_PATH_PREFIX ?? `packages/${String(row.model_id)}`;
      const filePath = `${pathPrefix}/draft-${id}.prl`;
      const ghBase = `https://api.github.com/repos/${env.MODEL_LIBRARY_REPO}`;
      const headers = { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "Content-Type": "application/json", "User-Agent": "oiml-studio-worker" };
      try {
        const refRes = await fetch(`${ghBase}/git/ref/heads/main`, { headers });
        if (!refRes.ok) throw new Error(`model-library main ref: HTTP ${refRes.status}`);
        const ref = await refRes.json() as { object?: { sha?: string } };
        const baseSha = ref.object?.sha;
        if (!baseSha) throw new Error("model-library main ref has no sha");
        const branch = `studio/draft-${id}`;
        const branchRes = await fetch(`${ghBase}/git/refs`, {
          method: "POST", headers, body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: baseSha }),
        });
        if (!branchRes.ok && branchRes.status !== 422) throw new Error(`create branch: HTTP ${branchRes.status}`);
        const contentRes = await fetch(`${ghBase}/contents/${filePath}`, { headers });
        let existingSha: string | undefined;
        if (contentRes.ok) {
          const existing = await contentRes.json() as { sha?: string };
          existingSha = existing.sha;
        }
        const putRes = await fetch(`${ghBase}/contents/${filePath}`, {
          method: "PUT", headers, body: JSON.stringify({
            message: `Studio draft ${id}: model ${String(row.model_id)} revision ${String(row.revision)}\n\nProvenance: OIML SMART Studio draft ${id}, revision ${String(row.revision)}, sha256 ${String(row.sha256 ?? "")}, author ${principal.email ?? principal.sub}.`,
            content: btoa(unescape(encodeURIComponent(content))),
            branch,
            ...(existingSha ? { sha: existingSha } : {}),
          }),
        });
        if (!putRes.ok) throw new Error(`commit draft: HTTP ${putRes.status}`);
        const prRes = await fetch(`${ghBase}/pulls`, {
          method: "POST", headers, body: JSON.stringify({
            title: `Studio draft ${id}: ${String(row.title ?? row.model_id)}`,
            head: branch, base: "main",
            body: `Published from OIML SMART Studio.\n\n- Draft: ${id}\n- Model: ${String(row.model_id)}\n- Revision: ${String(row.revision)}\n- SHA-256: ${String(row.sha256 ?? "")}\n- Provenance: draft ${id} revision ${String(row.revision)}\n- Validation: ${String(row.validation_json ?? "{}")}`,
          }),
        });
        const pr = await prRes.json() as { html_url?: string; number?: number; message?: string };
        if (!prRes.ok) throw new Error(`open PR: HTTP ${prRes.status} ${pr.message ?? ""}`);
        const now = new Date().toISOString();
        await env.DB.prepare("UPDATE drafts SET status = 'published', updated_at = ? WHERE id = ?").bind(now, id).run();
        await audit(env, principal.sub, "draft.publish", id, { pr: pr.html_url ?? null, branch, filePath });
        return json({ schema: API_SCHEMA, draft: draftSummary((await getDraft(env, id))!), publish: { branch, filePath, pr: pr.html_url ?? null, prNumber: pr.number ?? null } });
      } catch (e) {
        return problem(502, "publish_failed", e instanceof Error ? e.message : String(e));
      }
    }
    return problem(404, "not_found", `No route for ${method} ${path}`);
  }
  if (path === "/v1/audit" && method === "GET") {
    const principal = await authenticate(request, env);
    if (!principal) return problem(401, "unauthorized", "OIDC bearer token required");
    if (!(principal.roles.includes("admin") || principal.sub === "admin")) return problem(403, "forbidden", "Admin role required");
    const rows = await env.DB.prepare("SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 200").all();
    return json({ schema: API_SCHEMA, events: rows.results });
  }
  return problem(404, "not_found", `No route for ${method} ${path}`);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return handleFetch(request, env);
  },
};
