# External identity foundation

This foundation provides tenant- and company-scoped identities for customer and
employee portals. It deliberately exposes no HTTP route yet: authentication UX,
allowed portal capabilities, and the data visible to each external actor are
product authorization decisions and must not be inferred by the backend.

## Security contract

- Every identity, grant, session, and audit event carries both `tenant_id` and
  `company_id`.
- Database triggers reject grants, sessions, or audit events whose scope differs
  from the referenced identity.
- Invitation and session tokens are generated with a cryptographically secure
  RNG and only SHA-256 hashes are persisted.
- Email addresses are normalized and stored only as HMAC-SHA-256 values. The
  server-side pepper must contain at least 32 characters and must not reach the
  browser.
- Grants are single-use and redeemed inside a transaction with row locking.
- Session lookup and revocation remain scoped to the owning tenant and company.
- Successful grant issuance, redemption, and session revocation are audited.

## Integration boundary

`ExternalIdentityService` is the application boundary. Production composition
must inject `DrizzleExternalIdentityRepository` and a secret-backed email hash
pepper. The in-memory repository exists only for deterministic tests.

Before exposing a public route, define and test:

1. the login and invitation delivery flow;
2. customer and employee scope catalogs;
3. rate limiting, cookie/session transport, CSRF policy, and logout behavior;
4. resource-level authorization for each portal operation;
5. end-to-end tenant A/B isolation through the HTTP surface.
