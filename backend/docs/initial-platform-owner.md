# Initial Platform Owner DZ23

## Objective

Provision the first `platform_owner` account for the DZ23 Admin Master without creating a public endpoint, hardcoding secrets, using Supabase Auth or versioning real credentials.

## Commands

Dry-run:

```bash
npm run platform:owner:create:dry-run
npm run platform:owner:verify:dry-run
```

Create:

```bash
npm run platform:owner:create
npm run platform:owner:verify
```

Production requires:

```bash
PLATFORM_OWNER_CREATE_CONFIRM=yes
```

## Required Environment

The command reads all sensitive and business values from environment variables:

```text
PLATFORM_OWNER_EMAIL
PLATFORM_OWNER_NAME
PLATFORM_OWNER_PASSWORD
PLATFORM_TENANT_NAME
PLATFORM_TENANT_SLUG
PLATFORM_COMPANY_NAME
PLATFORM_COMPANY_SLUG
```

No password, token or hash is stored in source code, docs or examples.

## Flow

`CreateInitialPlatformOwnerUseCase`:

1. validates command environment
2. normalizes e-mail
3. validates password with `DefaultPasswordHashPolicy`
4. creates or reuses the root tenant
5. creates or reuses the root company
6. creates or reuses the user
7. creates credential hash through `CredentialsService` and Argon2id
8. creates tenant membership as `platform_owner`
9. creates company membership as `platform_owner`
10. returns a safe summary without password or hash

## Idempotency

The command checks existing tenant slug, company slug, user e-mail, credential and memberships before writing.

Running it again must not duplicate:

- tenant
- company
- user
- credential
- tenant membership
- company membership

## Dry-Run

Dry-run validates the same input and returns what would be created, but uses in-memory repositories and does not persist anything.

## Security

- raw password is never printed
- password hash is never printed
- hash values are not included in command output
- production requires explicit confirmation
- invalid passwords return safe errors
- no public HTTP endpoint exists for this operation
- no Supabase Auth dependency is used

## Output

Successful output contains only:

- safe user id/e-mail/name/status
- tenant id/slug/name
- company id/slug/name
- created flags
- effective `platform_owner` membership summary

It never contains:

- password
- password hash
- tokens
- secrets
- headers

## Verification Command

After creating the initial owner, run:

```bash
npm run platform:owner:verify
```

Required verification env:

```text
PLATFORM_OWNER_EMAIL
PLATFORM_TENANT_SLUG
PLATFORM_COMPANY_SLUG
```

The verification command checks:

- user exists
- user is `active`
- tenant exists
- company exists
- company belongs to tenant
- tenant membership exists
- effective role is `platform_owner`
- platform permissions include `platform:admin` or `platform:read`
- active credential exists
- auth context can be built
- RBAC allows Admin Master access

Output masks the e-mail and never includes password, password hash, token or secrets.
