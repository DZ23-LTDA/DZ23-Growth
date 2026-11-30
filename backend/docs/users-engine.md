# Users Engine DZ23

## Objective

The Users Engine is the structural identity domain for DZ23. It validates user records before future authentication, membership, tenant, and RBAC flows trust an actor.

This engine does not implement login, CRUD, public endpoints, passwords, refresh tokens, sessions, or external identity providers.

## Structure

```text
api/src/users/
  context/
  repositories/
  policies/
  services/
  use-cases/
```

## Domain Types

- `User`
- `UserStatus`
- `UserProfile`
- `UserContext`
- `UserRepository`
- `UserValidationResult`

## Status Policy

Only `active` users can authenticate in future runtime flows.

Blocked states:

- `inactive`
- `suspended`
- `blocked`
- `pending`

`platform_owner` and `system` roles do not bypass user status validation. They still need either a valid active user or a future explicitly separate service identity flow.

## Email Policy

Emails are normalized with:

```text
trim + lowercase
```

Repository lookup normalizes incoming email. Authentication validation also requires persisted email to already be normalized, avoiding multiple canonical identities for the same user.

## Token Binding

When a future token provides `userId`, the token subject must match the resolved user id.

Mismatch returns:

```text
USER_ID_MISMATCH
```

## Persistence

Technical table:

```text
users
```

Fields:

- `id`
- `email`
- `name`
- `status`
- `avatar_url`
- `created_at`
- `updated_at`

Indexes:

- unique `email`
- `email`
- `status`
- `created_at`

The schema intentionally does not contain `passwordHash`, password salt, refresh token, session token, OAuth secret, or provider credential.

## Repository

Repositories:

- `InMemoryUserRepository`
- `DrizzleUserRepository`
- `UserRepositoryFactory`
- `DrizzleUserPersistenceClient`

`InMemoryUserRepository` is a development/test fallback only.

`DrizzleUserRepository` reads the technical `users` table through `DatabaseService`. It does not create login, sessions, password handling, CRUD, public endpoints, or seed data.

## Service

`UsersService` exposes:

- `getUserById`
- `getUserByEmail`
- `validateUserActive`
- `buildUserContext`
- `health`
- `shutdown`

`buildUserContext` only builds a safe context after validation. It does not create a session or login.

## Factory & Readiness

`UserRepositoryFactory` chooses the implementation through `DatabaseService.health()`:

- `connected`: `DrizzleUserRepository`
- `disconnected` in `development` or `test`: `InMemoryUserRepository`
- `disconnected` in `production`: unavailable repository with `USERS_UNAVAILABLE`

`registerUsersPlugin` decorates Fastify with:

```text
app.users
```

`GET /api/ready` includes:

```text
users.status
users.repository
users.databaseStatus
users.error
```

## Security

The user context must not carry:

- password hashes
- refresh tokens
- session tokens
- raw headers
- API keys
- provider secrets

The safe context is built with explicit fields instead of spreading unknown persistence fields.

Future auth integration must pass through:

```text
JWT/Auth Adapter -> UsersService -> MembershipService -> AuthContextProvider -> RBAC
```

## Runtime Auth Integration

The Fastify Auth Plugin now validates users before resolving membership:

```text
Authorization Bearer
JwtAuthAdapter
AuthClaims
UsersService.validateUserActive
MembershipService.resolveMembership
AuthContextProvider
AuthenticatedActor
```

Runtime behavior:

- missing user returns `AUTH_USER_NOT_FOUND`
- suspended, inactive or pending user returns `AUTH_USER_INACTIVE`
- blocked user returns `AUTH_USER_BLOCKED`
- `USER_ID_MISMATCH` is treated as invalid token
- membership resolution is not called when user validation fails
- `request.userContext` is decorated only after user validation succeeds
- `RequestSecurityContext` includes safe user context but audit context does not expose email

## Internal Protected Endpoint

Test/development can register:

```text
GET /api/internal/users/me/context
```

Registration requires:

- `INTERNAL_ROUTES_ENABLED=true`
- `NODE_ENV=test` or `development`

Production never registers the route, even when the flag is true.

The route requires:

- internal network policy
- `X-Internal-Service-Token`
- `Authorization: Bearer`
- active `UserContext`
- resolved `MembershipContext`
- resolved `TenantContext`
- RBAC permission `user:read:self`

The response intentionally omits email, raw claims, headers, tokens and secrets.

## Future Work

- Add passwordless/OIDC/Auth provider integration only after the runtime path is stable.
