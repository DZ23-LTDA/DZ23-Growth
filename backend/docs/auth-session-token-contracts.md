# Auth Session Token Contracts DZ23

## Objective

This document defines session and token contracts. `POST /api/auth/login` creates public login sessions and `POST /api/auth/refresh` rotates public refresh tokens. Deployment, real production database connection and frontend changes remain out of scope.

## Contracts

- `AuthSession`
- `AuthSessionStatus`
- `SessionRepository`
- `TokenIssuer`
- `TokenIssueInput`
- `TokenIssueResult`
- `RefreshTokenInput`
- `RefreshTokenRotationInput`
- `RefreshTokenRotationResult`
- `RefreshTokenReuseDetectionResult`
- `SessionValidationResult`
- `RevokeSessionInput`
- `TokenClaimsBuilder`

## Session Policy

`SessionPolicy` defines:

- short access token TTL: 15 minutes
- longer refresh token TTL: 30 days
- refresh-token rotation
- refresh-token reuse detection
- structural revocation
- sanitized metadata only

Metadata rules:

- raw IP is not stored
- raw user-agent is not stored
- IP and user-agent become hashes
- device metadata is trimmed and bounded
- raw headers are not accepted

## Token Issuer

`JwtTokenIssuer` uses the existing JWT config:

- `JWT_ISSUER`
- `JWT_AUDIENCE`
- `JWT_ALLOWED_ALGORITHMS`
- `JWT_SECRET`
- `JWT_CLOCK_TOLERANCE_SECONDS`

Methods:

- `buildClaims`
- `issueAccessToken`
- `issueRefreshToken`
- `issueTokenPair`

The access token is a signed JWT. The refresh token is an opaque token prefixed with `dz23_rt_`: a 48-byte body plus a seal that binds it to the session. The body is random, except when the browser identifies its renewal request with `attemptId`: then it is derived with a server key (HKDF, separate from the access token key), so the same request always gets the same token. It is returned only to the caller contract and must never be persisted in clear text.

## Session Repository

`SessionRepository` defines:

- `createSession`
- `getSessionById`
- `getRefreshTokenHash`
- `revokeSession`
- `markRefreshRotated`
- `listActiveSessionsByUser`

Implementations:

- `InMemorySessionRepository` for tests and development fallback.
- `DrizzleSessionRepository` for the persistent contract.
- `SessionsService` for lifecycle, health and shutdown.
- `SessionRepositoryFactory` for environment-aware repository selection.

## Session Persistence

The persistent session table is:

```text
auth_sessions
```

Fields:

- `id`
- `user_id`
- `tenant_id`
- `company_id`
- `status`
- `refresh_token_hash`
- `refresh_token_version`
- `device_label`
- `ip_hash`
- `user_agent_hash`
- `created_at`
- `updated_at`
- `expires_at`
- `revoked_at`
- `last_used_at`
- `rotated_at`

The schema also stores `role` so future token/session reconstruction can preserve the effective authorization context without reading raw JWT claims.

Indexes:

- `user_id`
- `tenant_id`
- `company_id`
- `status`
- `expires_at`
- `created_at`
- unique partial `refresh_token_hash` when not null

Factory behavior:

- database connected: `DrizzleSessionRepository`
- database disconnected in `development` or `test`: `InMemorySessionRepository`
- database disconnected in `production`: `SESSIONS_UNAVAILABLE`

`GET /api/ready` includes:

```text
sessions.status
sessions.repository
sessions.databaseStatus
sessions.error
```

## Login Integration

`AuthenticateUserUseCase` keeps the old result when no session repository and token issuer are provided:

```text
session.issued=false
session.reason=TOKENS_NOT_IMPLEMENTED
```

When both `sessionRepository` or `SessionsService` and `tokenIssuer` are provided, it creates a persistible structural session and returns a structural token pair.

After issuing a refresh placeholder, the use case calls `markRefreshRotated` with only the SHA-256 hash of the refresh token. The refresh token value is never persisted in clear text.

## Refresh Rotation And Reuse Detection

`SessionsService` owns refresh/session security:

- `rotateRefreshToken`
- `detectRefreshReuse`
- `validateSession`
- `revokeAllUserSessions`
- `revokeSession`

Rules:

- the current refresh token is verified by comparing its SHA-256 hash with the stored hash
- a successful rotation stores only the hash of the new refresh token
- the old refresh token cannot be reused
- detected reuse revokes the session, including any earlier token issued for that session (recognized by its seal, without storing its hash)
- a made-up token, or one issued for another session, is refused without ending the session it names

### Repeating a lost answer

The page may leave, or the network may fail, before the browser stores the new cookie. The same request can then ask for the same answer again:

- same presented token, same `attemptId`, same IP and same browser as the request that rotated
- up to 10 seconds after the rotation (`REFRESH_REPEAT_WINDOW_MS`)
- the session is active and the answer is still the current refresh token

Nothing is stored in a repetition: the token, its generation and the session expiration stay the same, so there is never a second valid branch. It is audited as `refresh_rotated` with reason `REFRESH_RESPONSE_REPEATED`. Anything else that presents a rotated token is reuse and ends the session. Without `attemptId` there is no repetition.

RFC 9700 (sections 2.2.2 and 4.14.2) requires rotation or sender-constrained refresh tokens for public clients and does not define this window; it is a decision of this product.

- missing hash returns `REFRESH_TOKEN_INVALID`
- expired session returns `SESSION_EXPIRED`
- revoked session returns `SESSION_REVOKED`

Normalized errors:

- `SESSION_EXPIRED`
- `SESSION_REVOKED`
- `REFRESH_TOKEN_REUSED`
- `REFRESH_TOKEN_INVALID`

The `AuthSession` object never exposes `refresh_token_hash`; only the internal repository port can read it for validation.

## Internal Refresh Route

The internal test/dev route is:

```text
POST /api/internal/auth/refresh
```

It is registered only when internal routes are enabled in `test` or `development`; `production` never registers it.

Request body:

```text
sessionId
refreshToken
attemptId (optional: 32 to 64 characters of A-Z a-z 0-9 _ -, a secret drawn by the client for this request)
```

Security requirements:

- internal network policy
- `X-Internal-Service-Token`
- no user JWT required
- session must be active and not expired
- refresh token must match the stored hash

Response contains a new token pair and never includes `refresh_token_hash`.

Errors:

- `AUTH_REFRESH_INVALID`
- `AUTH_REFRESH_REUSED`
- `AUTH_REFRESH_SESSION_EXPIRED`
- `AUTH_REFRESH_SESSION_REVOKED`

## Public Refresh Route

The public refresh route is:

```text
POST /api/auth/refresh
```

Request body:

```text
sessionId
refreshToken
attemptId (optional: 32 to 64 characters of A-Z a-z 0-9 _ -, a secret drawn by the client for this request)
```

It does not require a user access token because access tokens may be expired when refresh runs. The route validates the session, emits a new access token, rotates the refresh token and stores only the hash of the new refresh token.

Public refresh emits:

- `refresh_requested`
- `refresh_rotated`
- `refresh_reused`
- `refresh_failed`

Reuse detection revokes the session. Expired and revoked sessions are rejected.

Response contains:

- `accessToken`
- `refreshToken`
- `expiresAt`
- `sessionId`

Response and errors never contain refresh hash, raw token, raw headers or secrets.

## Client Session Security Policy

Current temporary policy:

- access token may live in memory or an auth store with short lifetime
- refresh token may be returned in JSON only as a controlled temporary contract
- frontend persistence must avoid localStorage for production-sensitive sessions
- refresh token must be treated as a secret and never logged

Future production policy:

- prefer HttpOnly, Secure, SameSite cookie for refresh token
- keep access token in memory
- add CSRF protection for cookie-based refresh
- require origin validation and bounded CORS allowlist
- rotate refresh token on every refresh
- revoke session on reuse detection
- add logout and revoke-all flows before public launch

CSRF preparation:

- cookie-based refresh must require a CSRF token or double-submit strategy
- refresh route must reject unsafe origins
- CSRF token must never be the refresh token

## Public Logout Route

The public logout route is:

```text
POST /api/auth/logout
```

It requires a valid `Authorization: Bearer` access token and accepts:

```text
sessionId
revokeAllDevices
```

Rules:

- `sessionId` must match the authenticated token `sessionId`
- users cannot revoke sessions owned by another user
- already revoked current sessions are treated as idempotent success
- `revokeAllDevices=true` revokes all active sessions for the authenticated user
- no token, refresh hash, bearer header or raw cookie is returned

Audit:

- normal logout emits `session_revoked`
- all-device logout emits `session_revoke_all_requested` and per-session `session_revoked`

## Public Auth Me And Sessions

The public authenticated context routes are:

```text
GET /api/auth/me
GET /api/auth/sessions
```

They require a valid access token and therefore pass through the Auth Plugin, user validation, membership validation and session validation.

`GET /api/auth/me` exposes safe user, tenant, company, membership, permission and current-session context for UI bootstrapping.

`GET /api/auth/sessions` lists active sessions belonging only to the authenticated user. It marks the current session by matching the `sessionId` claim. Device and network details are sanitized:

- raw IP is never returned
- raw user-agent is never returned
- full hashes are never returned
- optional hints use short hash prefixes only
- device labels are stripped of dangerous characters and length bounded

## Session And Refresh Audit

Session/refresh audit events are recorded in:

```text
auth_session_audit_events
```

Actions:

- `session_created`
- `session_validated`
- `session_expired`
- `session_revoked`
- `session_revoke_all_requested`
- `refresh_requested`
- `refresh_rotated`
- `refresh_reused`
- `refresh_failed`

The repository contract exposes:

- `record(event)`
- `listBySession(sessionId)`
- `listByUser(userId)`
- `listByTenant(tenantId)`

Factory behavior:

- database connected: Drizzle repository
- database disconnected in `development` or `test`: in-memory fallback
- database disconnected in `production`: `AUTH_SESSION_AUDIT_UNAVAILABLE`

Security:

- access token is never stored
- refresh token is never stored
- refresh token hash is never stored in audit
- raw headers are never stored
- IP and user-agent are stored only as hashes when available

`GET /api/ready` includes `authSessionAudit.status`, `authSessionAudit.repository`, `authSessionAudit.databaseStatus` and optional `authSessionAudit.error`.

## Retention And Cleanup

Structural retention contracts:

- `SessionRetentionPolicy`
- `SessionCleanupInput`
- `SessionCleanupResult`
- `SessionAuditRetentionPolicy`
- `RevokeAllUserSessionsInput`
- `RevokeAllUserSessionsResult`
- `AuthSessionCleanupJob`
- `AuthSessionAuditCleanupJob`

Default session policy:

- expired sessions retained for 30 days
- revoked sessions retained for 90 days
- minimum session retention window: 7 days

Default audit policy:

- regular audit events retained for 180 days
- critical audit events retained for 730 days
- minimum critical event retention window: 365 days

Critical audit events:

- `refresh_reused`
- `session_revoked`
- `session_revoke_all_requested`

`SessionsService` exposes:

- `expireOldSessions(now)`
- `cleanupExpiredSessions(now)`
- `revokeAllUserSessions(input)`

`AuthSessionAuditService` exposes:

- `cleanupOldEvents(now)`
- `listCriticalEvents()`

Cleanup is structural and testable. It does not run as a real background job in this block and does not connect to a real database.

## Security

- tokens must not appear in errors
- refresh token must not be persisted in clear text
- only `refresh_token_hash` may be persisted
- raw IP and raw user-agent must not be persisted
- session metadata must not include raw headers
- claims are built from validated user, tenant and membership context
- public login can create sessions only through `POST /api/auth/login`
- public refresh can rotate sessions only through `POST /api/auth/refresh`
- public logout can revoke sessions only through `POST /api/auth/logout`
- public context can be read only through `GET /api/auth/me`
- public sessions can be listed only through `GET /api/auth/sessions`
- public device labels can be changed only through `PATCH /api/auth/sessions/:sessionId`
- public device sessions can be revoked only through `DELETE /api/auth/sessions/:sessionId`
- refresh token is opaque and hash-only at rest

## Public Device Session Management

Authenticated public device management endpoints:

```text
PATCH /api/auth/sessions/:sessionId
DELETE /api/auth/sessions/:sessionId
```

Both endpoints require a valid `Authorization: Bearer` token. The auth plugin validates the current access-token session before the handler runs, so a revoked current session cannot rename or revoke any device session.

`PATCH /api/auth/sessions/:sessionId` accepts only:

```json
{
  "deviceLabel": "Front Desk"
}
```

The device label is trimmed, limited to 80 characters, and sanitized to letters, numbers, spaces, dot, underscore and hyphen. Labels that become empty after sanitization are rejected.

`DELETE /api/auth/sessions/:sessionId` revokes only sessions owned by the authenticated user. Revoking the current session is allowed and acts as logout for that device. Revoking a session owned by another user is denied.

Audit events:

- `session_device_renamed`
- `session_revoked`

Responses never include bearer tokens, refresh tokens, refresh hashes, raw claims, raw headers, cookies or secrets.

## Future Work

- add refresh-token family/reuse telemetry
- implement HttpOnly cookie refresh strategy and CSRF guard
- add explicit revoke-all confirmation and device/session listing
