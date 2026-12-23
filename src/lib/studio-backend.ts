export interface BackendConfig {
  apiBase: string
}

export interface BackendUser {
  sub?: string
  email?: string
  name?: string
  roles?: string[]
}

export interface BackendSession {
  authenticated: boolean
  user: BackendUser | null
}

export interface SaveDraftResult {
  ok: boolean
  status: number
  error?: string
  message?: string
  draft?: unknown
}

function toSearchParams(
  searchParams?: URLSearchParams | string | null,
): URLSearchParams {
  if (searchParams instanceof URLSearchParams) return searchParams
  if (typeof searchParams === 'string') return new URLSearchParams(searchParams)
  if (typeof location !== 'undefined') return new URLSearchParams(location.search)
  return new URLSearchParams()
}

function normalizeApiBase(raw: string | undefined | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim().replace(/\/+$/, '')
  return trimmed.length > 0 ? trimmed : null
}

/**
 * Resolve optional Studio backend API base from `?api=` or `window.__STUDIO_API_BASE__`.
 * Returns `null` when not configured so static deployments never make failing requests.
 */
export function resolveBackendConfig(
  searchParams?: URLSearchParams | string | null,
): BackendConfig | null {
  const params = toSearchParams(searchParams)
  const fromQuery = normalizeApiBase(params.get('api'))
  if (fromQuery) return { apiBase: fromQuery }

  const globalObj = globalThis as { __STUDIO_API_BASE__?: unknown }
  const fromGlobal =
    typeof globalObj.__STUDIO_API_BASE__ === 'string'
      ? normalizeApiBase(globalObj.__STUDIO_API_BASE__)
      : null
  if (fromGlobal) return { apiBase: fromGlobal }

  return null
}

/**
 * Fetch the current OIDC-backed session from `${apiBase}/api/auth/me`.
 * Returns `{ authenticated: false, user: null }` on 401 or network error.
 */
export async function fetchBackendSession(
  apiBase: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BackendSession> {
  const base = normalizeApiBase(apiBase)
  if (!base) return { authenticated: false, user: null }

  try {
    const res = await fetchImpl(`${base}/api/auth/me`, {
      credentials: 'include',
    })
    if (!res.ok) return { authenticated: false, user: null }
    const data = (await res.json()) as {
      authenticated?: unknown
      user?: BackendUser | null
    }
    return {
      authenticated: Boolean(data?.authenticated),
      user: data?.user ?? null,
    }
  } catch {
    return { authenticated: false, user: null }
  }
}

/**
 * Load initial `.prl` model text for `/studio/edit`.
 * If `?draft=<id>` and a backend API base are configured, attempts to load the
 * draft from `${apiBase}/api/drafts/<id>`; otherwise (or on fallback) loads
 * `?model=` or `defaultModelUrl`.
 */
export async function loadInitialModelText(
  searchParams: URLSearchParams | string | null | undefined,
  defaultModelUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const params = toSearchParams(searchParams)
  const draftId = params.get('draft')?.trim()
  const config = resolveBackendConfig(params)

  if (draftId && config) {
    const draftUrl = `${config.apiBase}/api/drafts/${encodeURIComponent(draftId)}`
    try {
      const res = await fetchImpl(draftUrl, { credentials: 'include' })
      if (res.ok) {
        const contentType = res.headers?.get?.('content-type') || ''
        if (contentType.includes('application/json')) {
          const data = (await res.json()) as { content?: unknown; text?: unknown }
          if (typeof data?.content === 'string') return data.content
          if (typeof data?.text === 'string') return data.text
        } else {
          return await res.text()
        }
      } else {
        console.warn('Draft fetch returned', res.status, draftUrl)
      }
    } catch (e) {
      console.warn('Failed to load draft, falling back to static model', draftUrl, e)
    }
  }

  const modelUrl = params.get('model') || defaultModelUrl
  try {
    const res = await fetchImpl(modelUrl)
    if (res.ok) return await res.text()
    console.warn('Model fetch returned', res.status, modelUrl)
  } catch (e) {
    console.error('Failed to load model', modelUrl, e)
  }
  return undefined
}

/**
 * Save a draft `.prl` payload to `${apiBase}/api/drafts/${draftId}`.
 * Handles 401 (unauthenticated) and 403 (`write_paths_disabled`) cleanly.
 */
export async function saveDraftToBackend(
  apiBase: string,
  draftId: string,
  content: string,
  fetchImpl: typeof fetch = fetch,
): Promise<SaveDraftResult> {
  const base = normalizeApiBase(apiBase)
  if (!base) {
    return {
      ok: false,
      status: 0,
      error: 'missing_api_base',
      message: 'Backend API base URL is not configured.',
    }
  }

  const url = `${base}/api/drafts/${encodeURIComponent(draftId)}`
  try {
    const res = await fetchImpl(url, {
      method: 'PUT',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    })

    let body: { error?: string; code?: string; message?: string } | null = null
    try {
      body = (await res.json()) as {
        error?: string
        code?: string
        message?: string
      }
    } catch {
      body = null
    }

    if (res.status === 401) {
      return {
        ok: false,
        status: 401,
        error: body?.error || 'unauthenticated',
        message: body?.message || 'Authentication required to save drafts.',
      }
    }

    if (res.status === 403) {
      const code =
        body?.error === 'write_paths_disabled' || body?.code === 'write_paths_disabled'
          ? 'write_paths_disabled'
          : body?.error || 'forbidden'
      return {
        ok: false,
        status: 403,
        error: code,
        message:
          body?.message ||
          (code === 'write_paths_disabled'
            ? 'Write paths are currently disabled by governance policy.'
            : 'You do not have permission to save this draft.'),
      }
    }

    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: body?.error || 'request_failed',
        message: body?.message || `Draft save failed with status ${res.status}.`,
      }
    }

    return {
      ok: true,
      status: res.status,
      draft: body,
    }
  } catch (e) {
    return {
      ok: false,
      status: 0,
      error: 'network_error',
      message: e instanceof Error ? e.message : 'Network error while saving draft.',
    }
  }
}
