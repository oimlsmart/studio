import type { AuthenticatedUser, Role, WorkerEnv } from '../types.ts';

export class HttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
  }
}

export interface IdTokenClaims {
  sub: string;
  email?: string;
  name?: string;
  roles?: string[];
  iss?: string;
  aud?: string | string[];
  exp?: number;
}

export type IdTokenVerifier = (
  idToken: string,
  env: WorkerEnv,
  fetchFn: typeof fetch
) => Promise<IdTokenClaims>;

export interface AuthorizationUrlResult {
  url: string;
  state: string;
  codeVerifier: string;
  stateCookie: string;
}

export interface CallbackResult {
  user: AuthenticatedUser;
  sessionId: string;
  sessionCookie: string;
  clearStateCookie: string;
  redirectTo?: string;
}

const STATE_COOKIE_NAME = 'studio_oidc_state';
const SESSION_COOKIE_NAME = 'studio_session';
const VALID_ROLES: ReadonlySet<Role> = new Set(['author', 'reviewer', 'owner']);

export function isOidcConfigured(env: WorkerEnv): boolean {
  return Boolean(env.OIDC_CLIENT_ID && env.OIDC_CLIENT_ID.trim().length > 0);
}

export function assertOidcConfigured(env: WorkerEnv): void {
  if (!isOidcConfigured(env)) {
    throw new HttpError(
      503,
      'oidc_not_configured',
      'OIDC client registration on id.oimlsmart.org is owner-gated and not configured.'
    );
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function base64UrlDecode(input: string): Uint8Array {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((input.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function randomBase64Url(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function parseCookies(cookieHeader: string | null): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key) {
      try {
        cookies[key] = decodeURIComponent(value);
      } catch {
        // Ignore malformed percent-encoding instead of crashing with 500
      }
    }
  }
  return cookies;
}

export function sanitizeRedirectPath(redirectTo?: string): string | undefined {
  if (!redirectTo) return undefined;
  if (/[\u0000-\u001F\u007F]/.test(redirectTo)) {
    throw new HttpError(400, 'invalid_redirect', 'redirect must not contain control characters.');
  }
  const trimmed = redirectTo.trim();
  // Only allow safe same-origin relative paths (reject protocol-relative `//` or absolute URLs)
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    throw new HttpError(400, 'invalid_redirect', 'redirect must be a relative path starting with /.');
  }
  const parsed = new URL(trimmed, 'https://www.oimlsmart.org');
  if (parsed.origin !== 'https://www.oimlsmart.org') {
    throw new HttpError(400, 'invalid_redirect', 'redirect must remain on the same origin.');
  }
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

function getIssuer(env: WorkerEnv): string {
  return (env.OIDC_ISSUER || 'https://id.oimlsmart.org').replace(/\/$/, '');
}

function getRedirectUri(env: WorkerEnv): string {
  return env.OIDC_REDIRECT_URI || 'https://www.oimlsmart.org/studio/api/auth/callback';
}

interface OidcEndpoints {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwksUri: string;
}

const discoveryCache = new Map<string, { endpoints: OidcEndpoints; expiresAt: number }>();

async function discoverOidcEndpoints(
  issuer: string,
  fetchFn?: typeof fetch
): Promise<OidcEndpoints> {
  const defaults: OidcEndpoints = {
    authorizationEndpoint: `${issuer}/op/authorize`,
    tokenEndpoint: `${issuer}/op/token`,
    jwksUri: `${issuer}/jwks.json`
  };

  const useCache = !fetchFn;
  if (useCache) {
    const cached = discoveryCache.get(issuer);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.endpoints;
    }
  }

  const doFetch = fetchFn ?? fetch;
  try {
    const res = await doFetch(`${issuer}/.well-known/openid-configuration`);
    if (res.ok) {
      const doc = (await res.json()) as {
        authorization_endpoint?: string;
        token_endpoint?: string;
        jwks_uri?: string;
      };
      const endpoints: OidcEndpoints = {
        authorizationEndpoint: doc.authorization_endpoint || defaults.authorizationEndpoint,
        tokenEndpoint: doc.token_endpoint || defaults.tokenEndpoint,
        jwksUri: doc.jwks_uri || defaults.jwksUri
      };
      if (useCache) {
        discoveryCache.set(issuer, { endpoints, expiresAt: Date.now() + 5 * 60 * 1000 });
      }
      return endpoints;
    }
  } catch {
    // Fall back to id.oimlsmart.org /op/* defaults
  }

  return defaults;
}

export async function buildAuthorizationUrl(
  env: WorkerEnv,
  options?: { redirectTo?: string; fetchFn?: typeof fetch }
): Promise<AuthorizationUrlResult> {
  assertOidcConfigured(env);

  const safeRedirectTo = sanitizeRedirectPath(options?.redirectTo);
  const state = randomBase64Url(24);
  const nonce = randomBase64Url(24);
  const codeVerifier = randomBase64Url(32);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier));
  const codeChallenge = base64UrlEncode(new Uint8Array(digest));

  const issuer = getIssuer(env);
  const { authorizationEndpoint } = await discoverOidcEndpoints(issuer, options?.fetchFn);
  const authUrl = new URL(authorizationEndpoint);
  authUrl.searchParams.set('client_id', env.OIDC_CLIENT_ID!);
  authUrl.searchParams.set('redirect_uri', getRedirectUri(env));
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('scope', 'openid profile email');
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('nonce', nonce);
  authUrl.searchParams.set('code_challenge', codeChallenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  const statePayload = JSON.stringify({
    state,
    nonce,
    codeVerifier,
    redirectTo: safeRedirectTo
  });
  const encodedState = base64UrlEncode(new TextEncoder().encode(statePayload));
  const stateCookie = `${STATE_COOKIE_NAME}=${encodedState}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600`;

  return {
    url: authUrl.toString(),
    state,
    codeVerifier,
    stateCookie
  };
}

const ALLOWED_JWT_ALGS = new Set(['RS256', 'ES256', 'PS256']);

export async function verifyIdTokenViaJwks(
  idToken: string,
  env: WorkerEnv,
  fetchFn: typeof fetch
): Promise<IdTokenClaims> {
  const parts = idToken.split('.');
  if (parts.length !== 3) {
    throw new HttpError(401, 'invalid_id_token', 'Malformed ID token.');
  }

  const [headerB64, payloadB64, signatureB64] = parts;
  const header = JSON.parse(new TextDecoder().decode(base64UrlDecode(headerB64))) as {
    alg?: string;
    kid?: string;
  };
  const claims = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadB64))) as IdTokenClaims;

  if (!header.alg || !ALLOWED_JWT_ALGS.has(header.alg)) {
    throw new HttpError(401, 'invalid_id_token', 'Unsupported or missing JWT signing algorithm.');
  }

  const issuer = getIssuer(env);
  if (!claims.iss || claims.iss.replace(/\/$/, '') !== issuer) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing or mismatched issuer.');
  }
  const audList = Array.isArray(claims.aud) ? claims.aud : claims.aud ? [claims.aud] : [];
  if (!env.OIDC_CLIENT_ID || audList.length === 0 || !audList.includes(env.OIDC_CLIENT_ID)) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing or mismatched audience.');
  }
  if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing or expired exp claim.');
  }

  const { jwksUri } = await discoverOidcEndpoints(issuer, fetchFn);

  const jwksRes = await fetchFn(jwksUri);
  if (!jwksRes.ok) {
    throw new HttpError(502, 'jwks_fetch_failed', 'Unable to fetch OIDC JWKS.');
  }
  const jwks = (await jwksRes.json()) as { keys?: Array<JsonWebKey & { kid?: string; use?: string }> };
  const keys = jwks.keys ?? [];
  const jwk = header.kid ? keys.find((k) => k.kid === header.kid) : keys.length === 1 ? keys[0] : undefined;
  if (!jwk) {
    throw new HttpError(401, 'invalid_id_token', 'No matching JWK found.');
  }

  const alg = header.alg;
  const importAlg: RsaHashedImportParams | EcKeyImportParams =
    alg === 'ES256'
      ? { name: 'ECDSA', namedCurve: 'P-256' }
      : alg === 'PS256'
        ? { name: 'RSA-PSS', hash: 'SHA-256' }
        : { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' };
  const verifyAlg: AlgorithmIdentifier | EcdsaParams | RsaPssParams =
    alg === 'ES256'
      ? { name: 'ECDSA', hash: 'SHA-256' }
      : alg === 'PS256'
        ? { name: 'RSA-PSS', saltLength: 32 }
        : 'RSASSA-PKCS1-v1_5';

  const cryptoKey = await crypto.subtle.importKey('jwk', jwk, importAlg, false, ['verify']);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlDecode(signatureB64);
  const valid = await crypto.subtle.verify(verifyAlg, cryptoKey, signature, signingInput);
  if (!valid) {
    throw new HttpError(401, 'invalid_id_token', 'ID token signature verification failed.');
  }

  if (!claims.sub) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing subject claim.');
  }
  return claims;
}

function normalizeRoles(rawRoles?: unknown): Role[] {
  if (!Array.isArray(rawRoles)) return ['author'];
  const filtered = rawRoles.filter((r): r is Role => typeof r === 'string' && VALID_ROLES.has(r as Role));
  return filtered.length > 0 ? filtered : ['author'];
}

export async function handleCallback(
  request: Request,
  env: WorkerEnv,
  options?: {
    fetchFn?: typeof fetch;
    verifyIdToken?: IdTokenVerifier;
  }
): Promise<CallbackResult> {
  assertOidcConfigured(env);

  const url = new URL(request.url);
  const oauthError = url.searchParams.get('error');
  if (oauthError) {
    throw new HttpError(400, 'oidc_error', `OIDC authorization error: ${oauthError}`);
  }

  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) {
    throw new HttpError(400, 'invalid_oidc_callback', 'Missing code or state parameter.');
  }

  const cookies = parseCookies(request.headers.get('Cookie'));
  const rawStateCookie = cookies[STATE_COOKIE_NAME];
  if (!rawStateCookie) {
    throw new HttpError(400, 'invalid_oidc_state', 'Missing OIDC state cookie.');
  }

  let parsedState: { state?: string; nonce?: string; codeVerifier?: string; redirectTo?: string };
  try {
    parsedState = JSON.parse(new TextDecoder().decode(base64UrlDecode(rawStateCookie)));
  } catch {
    throw new HttpError(400, 'invalid_oidc_state', 'Malformed OIDC state cookie.');
  }

  if (!parsedState.state || parsedState.state !== state || !parsedState.codeVerifier) {
    throw new HttpError(400, 'invalid_oidc_state', 'OIDC state mismatch.');
  }

  const fetchFn = options?.fetchFn ?? fetch;
  const issuer = getIssuer(env);
  const { tokenEndpoint } = await discoverOidcEndpoints(issuer, options?.fetchFn);
  const tokenParams = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: getRedirectUri(env),
    client_id: env.OIDC_CLIENT_ID!,
    code_verifier: parsedState.codeVerifier
  });
  if (env.OIDC_CLIENT_SECRET) {
    tokenParams.set('client_secret', env.OIDC_CLIENT_SECRET);
  }

  const tokenRes = await fetchFn(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: tokenParams.toString()
  });
  if (!tokenRes.ok) {
    throw new HttpError(502, 'oidc_token_exchange_failed', 'Failed to exchange authorization code.');
  }

  const tokenJson = (await tokenRes.json()) as { id_token?: string };
  if (!tokenJson.id_token) {
    throw new HttpError(502, 'oidc_missing_id_token', 'Token response did not include id_token.');
  }

  const verifier = options?.verifyIdToken ?? verifyIdTokenViaJwks;
  const claims = (await verifier(tokenJson.id_token, env, fetchFn)) as IdTokenClaims & { nonce?: string };
  if (!claims.sub) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing sub claim.');
  }
  if (parsedState.nonce && claims.nonce !== undefined && claims.nonce !== parsedState.nonce) {
    throw new HttpError(401, 'invalid_id_token', 'ID token nonce mismatch.');
  }
  if (!options?.verifyIdToken && parsedState.nonce && claims.nonce !== parsedState.nonce) {
    throw new HttpError(401, 'invalid_id_token', 'ID token missing or mismatched nonce.');
  }

  const now = new Date().toISOString();
  const email = claims.email ?? '';
  const name = claims.name ?? (email || claims.sub);
  const roles = normalizeRoles(claims.roles);
  const rolesJson = JSON.stringify(roles);

  const existing = await env.DB.prepare('SELECT id FROM users WHERE sub = ?')
    .bind(claims.sub)
    .first<{ id: string }>();

  let userId: string;
  if (existing) {
    userId = existing.id;
    await env.DB.prepare(
      'UPDATE users SET email = ?, name = ?, roles_json = ?, updated_at = ? WHERE id = ?'
    )
      .bind(email, name, rolesJson, now, userId)
      .run();
  } else {
    userId = crypto.randomUUID();
    await env.DB.prepare(
      'INSERT INTO users (id, sub, email, name, roles_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
      .bind(userId, claims.sub, email, name, rolesJson, now, now)
      .run();
  }

  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 86400 * 1000).toISOString();
  await env.DB.prepare(
    'INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)'
  )
    .bind(sessionId, userId, expiresAt, now)
    .run();

  await env.DB.prepare(
    'INSERT INTO audit_log (id, actor_id, action, resource_type, resource_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(
      crypto.randomUUID(),
      userId,
      'auth.login',
      'session',
      sessionId,
      JSON.stringify({ sub: claims.sub }),
      now
    )
    .run();

  const sessionCookie = `${SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=86400`;
  const clearStateCookie = `${STATE_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;

  return {
    user: { id: userId, sub: claims.sub, email, name, roles },
    sessionId,
    sessionCookie,
    clearStateCookie,
    redirectTo: parsedState.redirectTo
  };
}

export async function getSessionUser(
  request: Request,
  env: WorkerEnv
): Promise<AuthenticatedUser | null> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const sessionId = cookies[SESSION_COOKIE_NAME];
  if (!sessionId) return null;

  const row = await env.DB.prepare(
    'SELECT u.id, u.sub, u.email, u.name, u.roles_json, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?'
  )
    .bind(sessionId)
    .first<{
      id: string;
      sub: string;
      email: string;
      name: string;
      roles_json: string;
      expires_at: string;
    }>();

  if (!row) return null;
  if (row.expires_at <= new Date().toISOString()) {
    return null;
  }

  let roles: Role[] = ['author'];
  try {
    roles = normalizeRoles(JSON.parse(row.roles_json));
  } catch {
    roles = ['author'];
  }

  return {
    id: row.id,
    sub: row.sub,
    email: row.email,
    name: row.name,
    roles
  };
}

export async function logoutSession(
  request: Request,
  env: WorkerEnv
): Promise<{ clearCookie: string }> {
  const cookies = parseCookies(request.headers.get('Cookie'));
  const sessionId = cookies[SESSION_COOKIE_NAME];
  if (sessionId) {
    const existing = await env.DB.prepare('SELECT user_id FROM sessions WHERE id = ?')
      .bind(sessionId)
      .first<{ user_id: string }>();
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sessionId).run();
    if (existing?.user_id) {
      await env.DB.prepare(
        'INSERT INTO audit_log (id, actor_id, action, resource_type, resource_id, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          crypto.randomUUID(),
          existing.user_id,
          'auth.logout',
          'session',
          sessionId,
          JSON.stringify({ sessionId }),
          new Date().toISOString()
        )
        .run();
    }
  }
  return {
    clearCookie: `${SESSION_COOKIE_NAME}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`
  };
}

export async function requireAuth(request: Request, env: WorkerEnv): Promise<AuthenticatedUser> {
  const user = await getSessionUser(request, env);
  if (!user) {
    throw new HttpError(401, 'unauthorized', 'Authentication required.');
  }
  return user;
}

export function requireRole(user: AuthenticatedUser, allowedRoles: Role[]): void {
  const hasRole = user.roles.some((role) => allowedRoles.includes(role));
  if (!hasRole) {
    throw new HttpError(
      403,
      'forbidden',
      `Requires one of the following roles: ${allowedRoles.join(', ')}.`
    );
  }
}
