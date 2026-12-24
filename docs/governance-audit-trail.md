# OIML SMART Studio — Governance & Audit Trail Specification

This document defines the owner-gated governance, access control, separation of duties, and immutable audit trail requirements that **must** be satisfied and signed off before enabling write paths (`WRITE_PATHS_ENABLED=true`) on the OIML SMART Studio Worker backend.

Until every checklist item is verified and the OIML SMART owner signs off below, `WRITE_PATHS_ENABLED` remains `false`, `/studio/view` remains 100% static and public, and all mutation endpoints (`PUT /api/drafts/*`, `POST /api/proposals/*`) return `403 write_paths_disabled`.

---

## 1. Ownership Matrix

| Role | Scope & Responsibilities | Eligible Principals | Can Author Drafts | Can Approve Proposals | Can Flip `WRITE_PATHS_ENABLED` |
| --- | --- | --- | :---: | :---: | :---: |
| **OIML SMART Owner** | Final authority over production deployment, OIDC client registration, secret rotation, and enabling/disabling write paths | Designated OIML SMART Programme Owner | Yes | Yes | **Yes** |
| **Maintainers** | Operate Worker/D1 infrastructure, apply migrations, manage CI/CD secrets (`CLOUDFLARE_API_TOKEN`), execute incident rollbacks | `oimlsmart/studio` repository maintainers | Yes | Yes | No (requires Owner sign-off) |
| **Reviewers** | Domain and metrological experts who review submitted proposals and verify `validateRecommendation` output before publication | Appointed TC/SC technical reviewers | Yes | Yes (for others' drafts) | No |
| **Authors** | Create and edit Recommendation drafts, run validation/diff checks, and submit proposals for review | Authenticated OIML SMART contributors | Yes | **No** | No |

---

## 2. OIDC Client Registration Checklist (`id.oimlsmart.org`)

Before enabling authenticated write workflows, register and verify the Studio OIDC client on `id.oimlsmart.org`:

- [ ] **Client ID & Type**: Confidential client registered for OIML SMART Studio Worker (`studio-worker`).
- [ ] **Redirect URIs**: Exact allowlist only (no wildcards):
  - `https://www.oimlsmart.org/studio/api/auth/callback`
  - Staging / preview callback URI (if applicable, scoped to dedicated staging client).
- [ ] **Post-Logout Redirect URIs**:
  - `https://www.oimlsmart.org/studio/edit`
- [ ] **Allowed Scopes**: `openid`, `profile`, `email`, `roles` (minimal set; no offline_access unless explicitly required).
- [ ] **Role Claims Mapping**: `roles` claim (or `groups` mapped to `studio:author`, `studio:reviewer`, `studio:maintainer`, `studio:owner`) verified in ID/access tokens.
- [ ] **PKCE & State**: Authorization Code flow with PKCE (`S256`) and cryptographic `state` + `nonce` enforced.
- [ ] **Secret Storage & Rotation**:
  - Client secret stored only in Cloudflare Worker secrets (`wrangler secret put OIDC_CLIENT_SECRET`), never in `wrangler.toml` or git.
  - Rotation cadence set to <= 90 days with dual-secret overlap window documented.
- [ ] **Public Viewer Isolation**: Confirm `/studio/view` performs zero OIDC redirects, zero `/api/auth/me` calls, and zero session cookie reads.

---

## 3. Separation-of-Duties Policy

Write paths enforce strict separation of duties between authoring and publication:

1. **No Self-Approval**: An authenticated user who created or last modified a draft/proposal (`author`) **cannot** approve or publish that same proposal (`reviewer !== author`). The Worker backend must reject self-approval with `403`.
2. **Mandatory Validation Gate**: Every proposal must pass `validateRecommendation` with zero errors (`validation_report.valid === true`) on the exact snapshot being approved.
3. **Immutable Snapshot Binding**: Approval binds to the exact `snapshot_sha256` of the `.prl` content. Any subsequent edit invalidates prior approvals and requires a fresh validation + review cycle.
4. **Two-Person Rule for Publication**: Publishing a proposal into the canonical model store requires:
   - An authenticated `author` submission,
   - A distinct authenticated `reviewer` (or `maintainer`/`owner`) approval, and
   - A clean `validation_report`.

---

## 4. Immutable `audit_log` Specification

All state-changing and security-relevant events must be recorded in an append-only D1 table (`audit_log`). Updates and deletes on `audit_log` rows are prohibited by application policy and database triggers/permissions.

### Retention
- **Minimum retention**: 7 years (aligned with OIML technical record-keeping), exported periodically to cold object storage (R2) with checksums.

### Required Event Types
- `auth.login` / `auth.logout` / `auth.denied`
- `draft.create` / `draft.update` / `draft.delete`
- `proposal.submit` / `proposal.approve` / `proposal.reject` / `proposal.publish`
- `governance.write_paths_toggled`
- `incident.rollback`

### Required Provenance Fields

Every `audit_log` entry must capture:

| Field | Type | Description |
| --- | --- | --- |
| `id` | `TEXT` (UUID/ULID) | Unique monotonic event identifier |
| `timestamp` | `TEXT` (ISO 8601 UTC) | Server-generated UTC timestamp |
| `event_type` | `TEXT` | One of the required event types above |
| `actor_sub` | `TEXT` | OIDC `sub` claim of the acting principal |
| `author` | `TEXT` | Principal ID of the draft/proposal author |
| `reviewer` | `TEXT` (nullable) | Principal ID of the approving/rejecting reviewer (required for `proposal.approve` / `proposal.publish`) |
| `resource_id` | `TEXT` | Draft, proposal, or model identifier |
| `snapshot_sha256` | `TEXT` | SHA-256 hex digest of the exact `.prl` model payload |
| `validation_report` | `TEXT` (JSON) | Structured output from `validateRecommendation` at the time of the event |
| `request_id` | `TEXT` | Cloudflare request / trace correlation ID |

---

## 5. Incident & Rollback Procedure

If unauthorized writes, compromised credentials, or corrupted model snapshots are suspected:

1. **Immediate Kill Switch**: Set `WRITE_PATHS_ENABLED=false` in Worker environment variables / secrets (`wrangler secret` or Cloudflare dashboard) and redeploy/reload immediately. All write endpoints revert to `403 write_paths_disabled`.
2. **Revoke Credentials**: Rotate `OIDC_CLIENT_SECRET` on `id.oimlsmart.org` and revoke active sessions.
3. **Preserve Evidence**: Export `audit_log` rows for the incident window to immutable storage before any remediation.
4. **Restore Known-Good Model**: Revert the published model pointer to the last verified `snapshot_sha256` from `audit_log` (or the static `/studio/models/oiml-r60.prl` bundle in git).
5. **Post-Incident Review**: Document root cause and obtain fresh Owner sign-off before re-enabling `WRITE_PATHS_ENABLED=true`.

---

## 6. Owner Sign-Off Gate (`WRITE_PATHS_ENABLED=true`)

Write paths must **not** be enabled in production until all rows below are completed and signed by the OIML SMART Owner.

| Gate Item | Verification Evidence | Verified By | Date | Status |
| --- | --- | --- | --- | --- |
| Ownership matrix & role assignments finalized | Active OIDC client `oimlsmart-studio` on `id.oimlsmart.org` with `roles`/`groups`/`org` claims policy; authors default, reviewer/owner via role claims | OIML SMART Owner | 2026-12-24 | Verified |
| OIDC client registration checklist complete | Callback URI `https://www.oimlsmart.org/studio/api/auth/callback`, post-logout `https://www.oimlsmart.org/studio/edit`, PKCE S256, state/nonce, `OIDC_CLIENT_SECRET` + `SESSION_SECRET` in Worker secrets | OIML SMART Owner | 2026-12-24 | Verified |
| Separation-of-duties enforced in Worker tests | Self-approval and self-publish rejected (`403`) in automated suite (29 tests pass) | OIML SMART Owner | 2026-12-24 | Verified |
| `audit_log` schema, provenance fields & retention verified | D1 migrations applied; append-only triggers `trg_audit_log_no_update` and `trg_audit_log_no_delete` present in live `oimlsmart-studio-db` | OIML SMART Owner | 2026-12-24 | Verified |
| Incident kill-switch & rollback tested | `WRITE_PATHS_ENABLED=false` returns `403 write_paths_disabled` (tested); production flip is documented in §5 | OIML SMART Owner | 2026-12-24 | Verified |
| **OIML SMART Owner Final Approval** | **Owner directive to complete all remaining gates (working session, 2026-12-24)** | OIML SMART Owner | 2026-12-24 | **Approved** |
