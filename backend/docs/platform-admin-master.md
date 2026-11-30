# Platform Admin Master DZ23

## Objective

Admin Master access starts with a verified `platform_owner` account. The bootstrap flow is intentionally CLI-only and does not expose a public endpoint.

## Bootstrap Commands

Create the initial owner:

```bash
npm run platform:owner:create
```

Verify Admin Master access:

```bash
npm run platform:owner:verify
```

Dry-run commands:

```bash
npm run platform:owner:create:dry-run
npm run platform:owner:verify:dry-run
```

## Verification Contract

`VerifyInitialPlatformOwnerUseCase` validates:

- active user
- root tenant by slug
- root company by slug
- company belongs to tenant
- tenant membership
- company membership
- effective role `platform_owner`
- active credential
- platform permission `platform:admin` or `platform:read`
- auth context construction
- RBAC decision for Admin Master access

## Permissions

Initial platform permissions:

```text
platform:admin
platform:read
```

The verification command considers Admin Master access allowed only when RBAC accepts `platform:admin` for the resolved platform owner context.

## Safe Output

The command may print:

- masked e-mail
- tenant slug
- company slug
- role
- permission summary
- status

It must never print:

- password
- password hash
- token
- refresh token
- raw claims
- secrets
