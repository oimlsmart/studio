import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { handleFetch } from "../src/index.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCHEMA = readFileSync(join(ROOT, "schema.sql"), "utf8");

function makeDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(SCHEMA);
  db.prepare("INSERT INTO models(id, title, version, source, sha256, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("oiml-r60", "OIML R 60 Load cells", "1.0.0", "model-library#c3d4565", "abc", "2026-12-22T00:00:00Z");
  const shim = {
    prepare(sql) {
      let bound = [];
      const st = {
        bind(...v) { bound = v; return st; },
        async all() { const p = db.prepare(sql); return { results: bound.length ? p.all(...bound) : p.all() }; },
        async first() { const p = db.prepare(sql); const row = bound.length ? p.get(...bound) : p.get(); return row ?? null; },
        async run() { db.prepare(sql).run(...bound); return {}; },
      };
      return st;
    },
  };
  return { db, shim };
}

function makeR2(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    async get(key) { return store.has(key) ? { async text() { return store.get(key); } } : null; },
    async put(key, value) { store.set(key, typeof value === "string" ? value : new TextDecoder().decode(value)); },
    store,
  };
}

const MODEL = "package oiml-r60\nprocess cell\nrequirement linearity\n";

function makeEnv(overrides = {}) {
  const { db, shim } = makeDb();
  return {
    db,
    env: {
      DB: shim,
      ARTIFACTS: makeR2({ "models/oiml-r60.prl": MODEL }),
      ADMIN_TOKEN: "admin-secret",
      OIDC_ISSUER: "https://id.example.test",
      ...overrides,
    },
  };
}

function req(env, path, init) {
  return handleFetch(new Request(`https://studio-api.example.test${path}`, init), env);
}

test("healthz and public model/validate/diff endpoints", async () => {
  const { env } = makeEnv();
  assert.equal((await req(env, "/healthz")).status, 200);
  const list = await (await req(env, "/api/v1/models")).json();
  assert.equal(list.count, 1);
  assert.equal(list.models[0].id, "oiml-r60");
  const model = await (await req(env, "/studio/api/v1/models/oiml-r60")).json();
  assert.match(model.model.content, /process cell/);
  const valid = await (await req(env, "/v1/validate", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: "oiml-r60" }) })).json();
  assert.equal(valid.valid, true);
  const diff = await (await req(env, "/v1/diff?from=oiml-r60&to=oiml-r60")).json();
  assert.equal(diff.added, 0);
  assert.equal(diff.removed, 0);
});

test("write routes require authentication and draft lifecycle works with admin token", async () => {
  const { env } = makeEnv();
  const noAuth = await req(env, "/v1/drafts", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ modelId: "oiml-r60", content: MODEL }) });
  assert.equal(noAuth.status, 401);
  const auth = { Authorization: "Bearer admin-secret", "Content-Type": "application/json" };
  const created = await req(env, "/v1/drafts", { method: "POST", headers: auth, body: JSON.stringify({ modelId: "oiml-r60", content: MODEL, title: "Draft" }) });
  assert.equal(created.status, 201);
  const draft = (await created.json()).draft;
  assert.equal(draft.revision, 1);
  const id = draft.id;
  assert.equal((await req(env, `/v1/drafts/${id}`, { headers: auth })).status, 200);
  const updated = await req(env, `/v1/drafts/${id}`, { method: "PUT", headers: auth, body: JSON.stringify({ content: MODEL + "requirement repeatability\n" }) });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).draft.revision, 2);
  assert.equal((await req(env, `/v1/drafts/${id}/submit`, { method: "POST", headers: auth })).status, 200);
  assert.equal((await req(env, `/v1/drafts/${id}/approve`, { method: "POST", headers: auth, body: "{}" })).status, 200);
  const pub = await req(env, `/v1/drafts/${id}/publish`, { method: "POST", headers: auth });
  assert.equal(pub.status, 503);
  assert.equal((await pub.json()).error.code, "publish_not_configured");
  const audit = await (await req(env, "/v1/audit", { headers: auth })).json();
  assert.ok(audit.events.length >= 4);
});

test("discovery and MCP tools", async () => {
  const { env } = makeEnv();
  const openapi = await (await req(env, "/openapi.json")).json();
  assert.equal(openapi.openapi, "3.1.0");
  const card = await (await req(env, "/.well-known/mcp")).json();
  assert.equal(card.endpoint, "/mcp");
  const tools = await (await req(env, "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json();
  assert.deepEqual(tools.result.tools.map((t) => t.name), ["list_models", "get_model", "validate_model", "diff_models"]);
  const call = await (await req(env, "/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "validate_model", arguments: { id: "oiml-r60" } } }) })).json();
  assert.equal(call.result.structuredContent.valid, true);
});

test("root index describes the service", async () => {
  const { env } = makeEnv();
  const res = await req(env, "/");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.service, "oiml-studio-worker");
  assert.equal(body.endpoints.models, "/v1/models");
});
