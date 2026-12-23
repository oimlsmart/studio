import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  resolveBackendConfig,
  fetchBackendSession,
  loadInitialModelText,
  saveDraftToBackend,
} from '../src/lib/studio-backend.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

async function readRepoFile(relPath) {
  return readFile(path.join(ROOT, relPath), 'utf8')
}

test('public/llms.txt exists and documents all required surfaces', async () => {
  const content = await readRepoFile('public/llms.txt')
  for (const token of [
    '/studio/view',
    '/studio/edit',
    '/studio/models/oiml-r60.prl',
    '/mcp',
    '/api/health',
    '/api/models',
    '/api/models/validate',
    '/api/models/diff',
    '/api/drafts',
    '/api/proposals',
    'list_models',
    'validate_recommendation',
    'diff_models',
    'id.oimlsmart.org',
  ]) {
    assert.ok(content.includes(token), `llms.txt should reference ${token}`)
  }
})

test('public/.well-known/security.txt exists and satisfies RFC 9116 fields', async () => {
  const content = await readRepoFile('public/.well-known/security.txt')
  assert.match(content, /^Contact:\s+\S+/m)
  assert.match(content, /^Expires:\s+\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/m)
  assert.match(content, /^Canonical:\s+https:\/\/\S+\/\.well-known\/security\.txt/m)
  assert.match(content, /^Preferred-Languages:\s+\S+/m)
  assert.match(content, /^Policy:\s+https:\/\/\S+/m)
})

test('docs/governance-audit-trail.md covers owner sign-off, OIDC, separation of duties, and audit_log', async () => {
  const content = await readRepoFile('docs/governance-audit-trail.md')
  for (const token of [
    'WRITE_PATHS_ENABLED',
    'id.oimlsmart.org',
    'audit_log',
    'validateRecommendation',
    'snapshot_sha256',
    'validation_report',
    'author',
    'reviewer',
  ]) {
    assert.ok(content.includes(token), `governance-audit-trail.md should mention ${token}`)
  }
  assert.match(content, /sign-off/i)
  assert.match(content, /separation[- ]of[- ]duties/i)
})

test('.github/workflows/deploy-worker.yml is secret-gated and references worker/wrangler.toml', async () => {
  const content = await readRepoFile('.github/workflows/deploy-worker.yml')
  assert.ok(content.includes('worker/wrangler.toml'))
  assert.ok(content.includes('CLOUDFLARE_API_TOKEN'))
  assert.ok(content.includes('CLOUDFLARE_ACCOUNT_ID'))
  assert.ok(content.includes('::notice::'))
  assert.ok(content.includes('workflow_dispatch'))
  assert.ok(content.includes('worker/**'))
  assert.ok(content.includes('wrangler-action'))
})

test('/studio/view remains 100% static, public, read-only, and free of backend/OIDC coupling', async () => {
  const viewSource = await readRepoFile('src/pages/view.astro')
  assert.match(viewSource, /readOnly:\s*true/)
  assert.ok(!viewSource.includes('studio-backend'), 'view.astro must not import studio-backend')
  assert.ok(!viewSource.includes('/api/auth'), 'view.astro must not reference /api/auth')
  assert.ok(!viewSource.includes('id.oimlsmart.org'), 'view.astro must not couple to OIDC')
  assert.ok(!viewSource.includes('__STUDIO_API_BASE__'), 'view.astro must not read backend globals')
})

test('resolveBackendConfig returns null by default and resolves ?api= or global', () => {
  delete globalThis.__STUDIO_API_BASE__
  assert.equal(resolveBackendConfig(new URLSearchParams()), null)
  assert.equal(resolveBackendConfig(''), null)

  assert.deepEqual(
    resolveBackendConfig(new URLSearchParams('api=https://api.oimlsmart.org/studio/')),
    { apiBase: 'https://api.oimlsmart.org/studio' },
  )

  globalThis.__STUDIO_API_BASE__ = 'https://worker.oimlsmart.org/'
  try {
    assert.deepEqual(resolveBackendConfig(new URLSearchParams()), {
      apiBase: 'https://worker.oimlsmart.org',
    })
  } finally {
    delete globalThis.__STUDIO_API_BASE__
  }
})

test('loadInitialModelText uses static model by default with zero backend requests', async () => {
  delete globalThis.__STUDIO_API_BASE__
  const requestedUrls = []
  const mockFetch = async (url) => {
    requestedUrls.push(String(url))
    return new Response('package r60 {}', { status: 200 })
  }

  const text = await loadInitialModelText(
    new URLSearchParams(),
    '/studio/models/oiml-r60.prl',
    mockFetch,
  )
  assert.equal(text, 'package r60 {}')
  assert.deepEqual(requestedUrls, ['/studio/models/oiml-r60.prl'])
})

test('loadInitialModelText loads draft when ?draft= and ?api= are provided, and falls back on error', async () => {
  const requestedUrls = []
  const mockFetch = async (url) => {
    requestedUrls.push(String(url))
    if (String(url).includes('/api/drafts/draft-42')) {
      return new Response(JSON.stringify({ content: 'draft prl content' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('static prl', { status: 200 })
  }

  const draftText = await loadInitialModelText(
    new URLSearchParams('api=https://api.example.com&draft=draft-42'),
    '/studio/models/oiml-r60.prl',
    mockFetch,
  )
  assert.equal(draftText, 'draft prl content')
  assert.deepEqual(requestedUrls, ['https://api.example.com/api/drafts/draft-42'])

  // Fallback to static model when draft returns 404
  const fallbackUrls = []
  const failingDraftFetch = async (url) => {
    fallbackUrls.push(String(url))
    if (String(url).includes('/api/drafts/')) {
      return new Response('Not found', { status: 404 })
    }
    return new Response('static fallback prl', { status: 200 })
  }

  const fallbackText = await loadInitialModelText(
    new URLSearchParams('api=https://api.example.com&draft=missing'),
    '/studio/models/oiml-r60.prl',
    failingDraftFetch,
  )
  assert.equal(fallbackText, 'static fallback prl')
  assert.deepEqual(fallbackUrls, [
    'https://api.example.com/api/drafts/missing',
    '/studio/models/oiml-r60.prl',
  ])
})

test('fetchBackendSession handles 401/network failure and authenticated responses', async () => {
  const unauth = await fetchBackendSession('https://api.example.com', async () => {
    return new Response('Unauthorized', { status: 401 })
  })
  assert.deepEqual(unauth, { authenticated: false, user: null })

  const netErr = await fetchBackendSession('https://api.example.com', async () => {
    throw new Error('offline')
  })
  assert.deepEqual(netErr, { authenticated: false, user: null })

  const authed = await fetchBackendSession('https://api.example.com', async () => {
    return new Response(
      JSON.stringify({ authenticated: true, user: { sub: 'u1', roles: ['studio:author'] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  })
  assert.deepEqual(authed, {
    authenticated: true,
    user: { sub: 'u1', roles: ['studio:author'] },
  })
})

test('saveDraftToBackend handles 403 write_paths_disabled, 401, and 200 cleanly', async () => {
  const disabled = await saveDraftToBackend(
    'https://api.example.com',
    'd1',
    'model',
    async () =>
      new Response(JSON.stringify({ error: 'write_paths_disabled' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
  )
  assert.equal(disabled.ok, false)
  assert.equal(disabled.status, 403)
  assert.equal(disabled.error, 'write_paths_disabled')

  const unauth = await saveDraftToBackend(
    'https://api.example.com',
    'd1',
    'model',
    async () => new Response('Unauthorized', { status: 401 }),
  )
  assert.equal(unauth.ok, false)
  assert.equal(unauth.status, 401)
  assert.equal(unauth.error, 'unauthenticated')

  const saved = await saveDraftToBackend(
    'https://api.example.com',
    'd1',
    'model',
    async () =>
      new Response(JSON.stringify({ id: 'd1', updated: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  )
  assert.equal(saved.ok, true)
  assert.equal(saved.status, 200)
})
