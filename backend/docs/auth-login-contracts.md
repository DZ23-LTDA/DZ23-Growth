# Auth Login Contracts DZ23

## Objective

This document defines the login contracts for DZ23. `POST /api/auth/login` is the first public authentication endpoint and `POST /api/auth/refresh` rotates public refresh tokens. Deployment, frontend wiring, public registration and production database connections remain out of scope in this block.

## Structure

```text
api/src/auth/
  login/
  sessions/
  tokens/
  policies/
  use-cases/
```

## Contracts

- `LoginInput`
- `LoginResult`
- `LoginAttempt`
- `LoginPolicy`
- `SessionIdentity`
- `TokenPair`
- `AuthProvider`

## Input Schema

`loginInputSchema` validates:

- normalized email
- password placeholder as required string
- optional `tenantSlug`
- optional `companySlug`

Password is required structurally. Password hashes are not stored in `users`; credential persistence uses the separated `user_credentials` table.

## Login Policy

`DefaultLoginPolicy` enforces:

- email is required and normalized
- password placeholder is required
- inactive, suspended, blocked or pending users cannot authenticate
- recent failures can block brute force structurally

## Password Verifier Integration

`AuthenticateUserUseCase` can receive an optional `PasswordVerifier`.

When `CredentialsService` and `PasswordVerifier` are provided, the use case:

- loads the credential by `userId`
- blocks missing, inactive, revoked or rotating credentials
- verifies the password with the configured verifier
- marks `lastVerifiedAt` on success
- resolves membership only after credential validation

When a verifier and legacy `passwordHash` input are provided without `CredentialsService`, the use case keeps the structural verifier path for compatibility tests.

Invalid password returns:

```text
LOGIN_PASSWORD_INVALID
```

Without a verifier, the use case keeps structural mode for contract tests and does not perform productive password validation.

Credential failures return normalized codes:

```text
LOGIN_CREDENTIAL_NOT_FOUND
LOGIN_CREDENTIAL_INACTIVE
CREDENTIALS_UNAVAILABLE
```

## Credentials Lifecycle Integration

The application composition registers `CredentialsService` through `registerCredentialsPlugin`.

Fastify instance contract:

```text
app.credentials
```

Readiness includes credentials state. Public login uses this service through `AuthenticateUserUseCase`.

Credential repository selection:

- `connected`: Drizzle-backed credentials repository
- `development`/`test` disconnected: in-memory fallback
- `production` disconnected: `CREDENTIALS_UNAVAILABLE`

## Attempt Repository

`AuthAttemptRepository` defines:

- `recordAttempt`
- `countRecentFailures`
- `markSuccess`

`InMemoryAuthAttemptRepository` stores only structural attempt metadata. It does not store raw passwords, tokens, headers or secrets.

## Account Flow Persistence

Account flows for registration, password reset and claims are now backed by repository contracts and technical persistence.

Components:

- `AccountFlowService`
- `PasswordResetTokenRepository`
- `ClaimTokenRepository`
- `InMemoryAccountFlowRepository`
- `DrizzleAccountFlowRepository`
- `DrizzleAccountFlowPersistenceClient`
- `AccountFlowRepositoryFactory`
- `registerAccountFlowsPlugin`

Technical tables:

- `auth_password_reset_tokens`
- `auth_otp_challenges` (sem uso desde 01/01/2027: nenhuma rota cria nem confere código por e-mail; a tabela sai numa versão seguinte)
- `auth_claim_tokens`

Security rules:

- reset tokens are stored only as SHA-256 hashes
- claim tokens are stored only as SHA-256 hashes
- TTL is mandatory for every flow token
- attempts and max attempts are tracked structurally
- `consumed_at` and `revoked_at` record lifecycle transitions
- reset request keeps a generic response and does not reveal whether an e-mail exists
- reset confirm rotates the stored credential hash through `CredentialsService`
- registration creates a structural credential hash through `CredentialsService`

Factory behavior:

- database connected: `DrizzleAccountFlowRepository`
- database disconnected in `development`/`test`: `InMemoryAccountFlowRepository`
- database disconnected in `production`: `ACCOUNT_FLOWS_UNAVAILABLE`

Fastify instance contract:

```text
app.accountFlows
```

`/api/ready` includes `accountFlows.status`, `accountFlows.repository`, `accountFlows.databaseStatus` and optional `accountFlows.error`.

Responses and errors must never include raw password, reset token, claim token, token hash or credential hash.

## Initial Platform Owner Command

The first Admin Master account is provisioned through a CLI-only command, not a public endpoint:

```text
npm run platform:owner:create
npm run platform:owner:create:dry-run
```

The command uses `CreateInitialPlatformOwnerUseCase`, `CredentialsService`, `Argon2PasswordVerifier` and the existing membership tables to create the initial `platform_owner` account.

Required values come only from environment variables:

- `PLATFORM_OWNER_EMAIL`
- `PLATFORM_OWNER_NAME`
- `PLATFORM_OWNER_PASSWORD`
- `PLATFORM_TENANT_NAME`
- `PLATFORM_TENANT_SLUG`
- `PLATFORM_COMPANY_NAME`
- `PLATFORM_COMPANY_SLUG`

Production requires `PLATFORM_OWNER_CREATE_CONFIRM=yes`.

The command output never includes raw password, password hash, tokens or secrets.

The verification command confirms that the initial owner can reach Admin Master:

```text
npm run platform:owner:verify
npm run platform:owner:verify:dry-run
```

It validates active user, active credential, tenant/company/membership, effective `platform_owner` role, `platform:admin` or `platform:read` permissions, AuthContext construction and RBAC access. Its output masks the owner e-mail and does not print password, hashes, tokens or secrets.

## Auth Attempts Persistence

Login attempts can now be persisted structurally through `AuthAttemptsService`.

Components:

- `DrizzleAuthAttemptRepository`
- `DrizzleAuthAttemptPersistenceClient`
- `AuthAttemptRepositoryFactory`
- `AuthAttemptsService`
- `registerAuthAttemptsPlugin`

Persistence table:

```text
auth_login_attempts
```

Raw values are never persisted. The persistence layer stores:

- `email_hash`
- `ip_hash`
- `user_agent_hash`
- optional `tenant_id`
- optional `user_id`
- `status`
- `reason_code`
- `created_at`

Hashes use SHA-256 over normalized values. `countRecentFailures` uses the email hash so brute-force checks do not require storing raw email.

Factory behavior:

- database connected: `DrizzleAuthAttemptRepository`
- database disconnected in `development`/`test`: `InMemoryAuthAttemptRepository`
- database disconnected in `production`: `AUTH_ATTEMPTS_UNAVAILABLE`

Fastify instance contract:

```text
app.authAttempts
```

`/api/ready` includes `authAttempts.status`, `authAttempts.repository`, `authAttempts.databaseStatus` and optional `authAttempts.error`.

## AuthenticateUserUseCase

Structural flow:

```text
loginInputSchema
normalize email
record requested attempt
count recent failures
UsersService.validateUserActive
CredentialsService.verifyPassword when configured
AuthProvider.resolveTenantId / resolveCompanyId
MembershipService.resolveMembership
return structural result without real token issuance
```

Successful result without a token issuer returns safe user and membership context plus:

```text
session.issued=false
session.reason=TOKENS_NOT_IMPLEMENTED
```

When `sessionRepository` or `SessionsService` and `tokenIssuer` are supplied, the same use case can create a persistible structural session and return:

```text
session.issued=true
session.tokenType=Bearer
```

`POST /api/auth/login` uses this path to create the first public login session.

If a refresh token is issued, only its SHA-256 hash is handed to session persistence through `markRefreshRotated`. The raw refresh token is returned to the caller contract and must never be stored in the database, logs, errors or audit payloads.

## Session And Token Contracts

Session/token contracts live under:

```text
api/src/auth/sessions
api/src/auth/tokens
```

Implemented contracts:

- `AuthSession`
- `SessionRepository`
- `InMemorySessionRepository`
- `SessionPolicy`
- `TokenIssuer`
- `JwtTokenIssuer`

The access token is signed with existing JWT config and carries `sessionId`. Refresh tokens are opaque random strings and are hash-only at rest.

## Internal Refresh Contract

The internal refresh route exists only for `test` and `development` when internal routes are explicitly enabled:

```text
POST /api/internal/auth/refresh
```

This is not a public login or public refresh endpoint. It is protected by internal network policy and `X-Internal-Service-Token`.

The route accepts `sessionId` and `refreshToken`, validates the session, detects refresh reuse, rotates the refresh token and returns a new token pair. It intentionally does not require a user JWT because refresh can happen after access token expiration.

Session and refresh operations also emit structural audit events through `AuthSessionAuditService`.

Recorded events include:

- `session_created`
- `session_validated`
- `session_expired`
- `session_revoked`
- `refresh_requested`
- `refresh_rotated`
- `refresh_reused`
- `refresh_failed`

Audit persistence never stores access tokens, refresh tokens, refresh hashes, raw headers, raw IP or raw user-agent.

## Retention And Cleanup

Sessions and audit now have structural retention contracts:

- expired sessions can be marked `expired`
- revoked sessions are kept for an audit retention period
- regular session audit events can be cleaned after the default retention window
- critical events such as `refresh_reused` keep a longer retention window
- zero or too-short retention for critical events is rejected by policy

No cleanup job is scheduled or executed automatically in this block.

## Public Login Endpoint

The public login endpoint is:

```text
POST /api/auth/login
```

Request body:

```json
{
  "email": "user@example.com",
  "password": "placeholder-password",
  "tenantSlug": "optional-tenant",
  "companySlug": "optional-company"
}
```

The handler uses `loginInputSchema`, `AuthenticateUserUseCase`, `UsersService`, `CredentialsService`, `AuthAttemptsService`, `Argon2PasswordVerifier`, `MembershipService`, `SessionsService`, `JwtTokenIssuer` and `AuthSessionAuditService`.

Successful responses include only:

- `accessToken`
- `refreshToken`
- `expiresAt`
- safe user summary
- tenant summary
- company ids
- effective role
- derived permissions

The response never includes password, password hash, refresh hash, raw claims, headers or secrets.

## Public Refresh Endpoint

The public refresh endpoint is:

```text
POST /api/auth/refresh
```

Request body:

```json
{
  "sessionId": "session-id",
  "refreshToken": "opaque-refresh-token"
}
```

Flow:

- validate body
- validate session
- detect refresh token reuse
- revoke session on reuse
- rotate refresh token
- issue a new access token
- return a new opaque refresh token
- persist only the refresh token hash
- record session audit events

Successful responses include only:

- `accessToken`
- `refreshToken`
- `expiresAt`
- `sessionId`

Errors never include refresh token, refresh hash, access token, raw headers or secrets.

## Public Logout Endpoint

The public logout endpoint is:

```text
POST /api/auth/logout
```

Request body:

```json
{
  "sessionId": "session-id",
  "revokeAllDevices": false
}
```

Security requirements:

- requires a valid `Authorization: Bearer` access token
- body `sessionId` must match the authenticated token `sessionId`
- the session must belong to the authenticated user
- divergent sessions are rejected
- already revoked current session returns an idempotent success

When `revokeAllDevices=true`, all active sessions for the authenticated user are revoked through `SessionsService.revokeAllUserSessions`.

Successful response:

```json
{
  "loggedOut": true,
  "revokedAllDevices": false
}
```

The response and errors never include bearer token, refresh token, token hash, raw headers or secrets.

## Public Auth Context And Sessions

Authenticated public context endpoints:

```text
GET /api/auth/me
GET /api/auth/sessions
```

Both require `Authorization: Bearer`.

`GET /api/auth/me` returns:

- safe user summary
- tenant id
- company ids
- membership roles/status
- derived permissions
- effective role
- current session summary

`GET /api/auth/sessions` returns active sessions for the authenticated user only. Session summaries include:

- `sessionId`
- `current`
- `status`
- `createdAt`
- `lastUsedAt` when available
- `expiresAt`
- sanitized `deviceLabel` when available
- sanitized hash hints for IP/user-agent when available

These endpoints never return access token, refresh token, refresh hash, raw claims, raw headers, raw IP, raw user-agent or secrets.

## Public Device Session Management

Authenticated device management endpoints:

```text
PATCH /api/auth/sessions/:sessionId
DELETE /api/auth/sessions/:sessionId
```

Both require `Authorization: Bearer`. The current session is validated by the auth plugin before the handler runs.

`PATCH /api/auth/sessions/:sessionId` updates the safe device label only after confirming that the target session belongs to the authenticated user. The label is sanitized and limited to 80 characters.

`DELETE /api/auth/sessions/:sessionId` revokes a specific owned session. If the target is the current session, it behaves as logout for that device. A user cannot rename or revoke another user's session.

Audit events:

- `session_device_renamed`
- `session_revoked`

Responses never include access token, refresh token, refresh hash, password, raw claims, raw headers, cookies or secrets.

Persistent session support now lives behind:

- `DrizzleSessionRepository`
- `DrizzleSessionPersistenceClient`
- `SessionRepositoryFactory`
- `SessionsService`
- `registerSessionsPlugin`

The `auth_sessions` table stores hashed refresh token material, hashed client metadata and lifecycle timestamps. It does not store bearer tokens, refresh tokens in clear text, raw IP, raw user-agent or headers.

## Security

This block intentionally does not create:

- password hash in `users`
- public registration endpoint
- production cookie strategy
- frontend integration

Responses and attempts must not include raw password, token, bearer header, refresh token, JWT claims or secrets.

## Future Work

- Add public refresh only after client storage policy and CSRF/cookie strategy are decided.
- Add registration/invitation flows in a separate block.
