# Auth Password Verifier DZ23

## Objective

This block defines the password verification contract for DZ23 without creating a public login endpoint, connecting a real database, adding `passwordHash` to the users schema, or issuing real tokens.

## Library Choice

The verifier uses `argon2` with Argon2id.

Argon2id is preferred for password hashing because it is memory-hard and purpose-built for password storage. Bcrypt was not chosen because it has weaker memory-hardness characteristics and more legacy constraints.

## Contracts

- `PasswordHash`
- `PasswordVerificationInput`
- `PasswordVerificationResult`
- `PasswordVerifier`
- `PasswordHashPolicy`

## PasswordHashPolicy

`DefaultPasswordHashPolicy` enforces:

- password is not empty
- minimum 12 characters
- common passwords are blocked structurally
- password must not contain the user's email
- password must not contain the user's name

## Argon2PasswordVerifier

Methods:

- `hashPassword(password)`
- `verifyPassword(input)`
- `needsRehash(passwordHash)`

Errors are normalized:

- `PASSWORD_INVALID`
- `PASSWORD_HASH_INVALID`

The verifier does not log passwords or hashes.

## Login Integration

`AuthenticateUserUseCase` accepts an optional `passwordVerifier`.

Behavior:

- without verifier: keeps the structural contract mode from previous blocks
- with `CredentialsService` and verifier: loads the password hash from `user_credentials`
- with verifier and `passwordHash`: validates password before membership resolution
- invalid password returns `LOGIN_PASSWORD_INVALID`
- no access token or refresh token is emitted

The direct `passwordHash` input remains a legacy structural path for tests only. The official persistence path is `CredentialsService`.

## Credentials Persistence

Password hashes are stored outside `users`, in the technical table `user_credentials`.

Fields:

- `user_id`
- `password_hash`
- `password_algorithm`
- `password_version`
- `status`
- `rotated_at`
- `last_verified_at`

Credential statuses:

- `active`
- `inactive`
- `revoked`
- `rotating`

Only `active` credentials can be verified. Inactive, revoked and rotating credentials are denied before password verification.

`password_hash` and raw passwords must never appear in logs, errors, responses or attempts.

## Account Flow Integration

`AccountFlowService` uses the same `PasswordVerifier` contract for account flows:

- registration hashes the submitted password and stores the structural credential through `CredentialsService`
- password reset confirmation hashes the new password and calls `CredentialsService.rotatePasswordHash`
- password reset request stores only a reset token hash
- reset responses never reveal whether the e-mail exists

The account flow tables never store raw passwords, password hashes in responses, reset tokens, OTP codes or claim tokens in clear text.

## Credentials Service Lifecycle

`CredentialsService` can receive either a concrete `CredentialRepository` or a `CredentialRepositoryFactory`.

Factory behavior:

- database connected: `DrizzleCredentialRepository`
- database disconnected in `development`/`test`: `InMemoryCredentialRepository`
- database disconnected in `production`: unavailable repository with `CREDENTIALS_UNAVAILABLE`

`registerCredentialsPlugin` decorates Fastify with:

```text
app.credentials
```

`/api/ready` reports:

```text
credentials.status
credentials.repository
credentials.databaseStatus
credentials.error
```

Production must never use an in-memory credentials fallback silently.

## Explicit Non-Goals

This block does not add:

- `passwordHash` column to `users`
- password reset
- refresh tokens
- login HTTP endpoint
- cookies
- session persistence
- external auth provider

## Future Work

- Add password rotation and reset contracts.
- Add token issuer only after audit and session policy are ready.
