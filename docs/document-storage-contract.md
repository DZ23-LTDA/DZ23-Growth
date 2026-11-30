# Document Storage Public Contract

Status: proposed, not implemented.

Date: 2026-07-14.

## Current Boundary

The current public Documents module is metadata/reference only:

- `GET /api/documents`
- `GET /api/documents/{id}`
- `POST /api/documents`
- `PATCH /api/documents/{id}`
- `DELETE /api/documents/{id}`

Those routes are backed by generic `workspace_records`. They do not create,
read, sign, share or verify MinIO/S3 objects.

Storage core already exists for internal use and supports upload policy,
object-key generation, audit and signed URLs. The only registered upload route is
`POST /api/internal/storage/upload`, protected by internal network and internal
service auth. It must not be called from the browser.

## Goals

- Allow authenticated tenant users to upload, download and share real documents.
- Keep MinIO credentials, bucket internals and raw object metadata server-side.
- Bind every stored object to an authorized `/api/documents` metadata record.
- Preserve tenant/company isolation across every storage operation.
- Make retries safe through idempotency.
- Make storage actions auditable.

## Non-Goals

- Public anonymous bucket access.
- Browser access to MinIO credentials.
- Reusing the internal storage route as a public browser route.
- Writing file bytes into `workspace_records`.
- Enabling share links before revocation, expiry and audit exist.

## Permissions

The first implementation should introduce explicit document storage permissions
instead of overloading `documents.view` alone:

- `documents.view`: list metadata and request download URL for allowed documents.
- `documents.write`: create metadata, request upload URL and complete upload.
- `documents.share`: create, revoke and inspect share artifacts.
- `documents.delete`: delete metadata or mark file records deleted.

Tenant/company authority must come from the authenticated membership context.
Request body `tenantId` and `companyId` must not be authority. If the API accepts
`companyId` as a selector, it must be checked against `allowedCompanyIds`.

## Routes

### POST /api/documents/uploads

Purpose: create a short-lived signed upload URL and a server upload session.

Required headers:

- `Authorization: Bearer ...`
- `Idempotency-Key: <client-generated-key>`

Request body:

```json
{
  "companyId": "optional-company-selector",
  "filename": "Contrato Aurora.pdf",
  "mimeType": "application/pdf",
  "sizeBytes": 123456,
  "documentId": "optional-existing-document-id",
  "metadata": {
    "clientId": "optional-client-id",
    "source": "documents-page"
  }
}
```

Validation:

- Authenticated user.
- `documents.write` for effective tenant/company.
- `Idempotency-Key` is required.
- Filename must pass existing safe filename rules.
- MIME, extension and size must pass `getUploadPolicy('documents')`.
- Existing `documentId`, when provided, must belong to the same tenant/company.

Response `201`:

```json
{
  "uploadSessionId": "docupl_...",
  "documentId": "optional-or-reserved-document-id",
  "method": "PUT",
  "uploadUrl": "https://signed-storage-url",
  "expiresAt": "2026-07-14T18:00:00.000Z",
  "requiredHeaders": {
    "Content-Type": "application/pdf"
  },
  "maxSizeBytes": 26214400
}
```

Security notes:

- Never return MinIO access key, secret key, bucket policy or internal endpoint.
- Signed upload URL TTL must be short. Recommended default: 300 seconds.
- Max TTL must not exceed `STORAGE_SIGNED_URL_TTL_SECONDS`.
- The upload session should persist hashed idempotency key, effective
  tenant/company, intended object key, filename, mime, size and status.

### POST /api/documents/uploads/{uploadSessionId}/complete

Purpose: verify the object exists, bind it to document metadata and mark upload
complete.

Required headers:

- `Authorization: Bearer ...`
- `Idempotency-Key: <client-generated-key>`

Request body:

```json
{
  "document": {
    "name": "Contrato Aurora.pdf",
    "type": "PDF",
    "clientName": "Aurora",
    "tags": ["contrato"],
    "validUntil": "2026-12-31"
  },
  "observedSizeBytes": 123456,
  "checksum": "sha256-optional-client-observed"
}
```

Validation:

- Authenticated user.
- `documents.write` for the session tenant/company.
- Upload session exists, is not expired and is not already failed.
- Upload session belongs to the authenticated tenant/company.
- Object exists at the exact server-generated object key.
- Object size and content type match the upload session where storage metadata
  makes that available.

Response `200`:

```json
{
  "document": {
    "id": "doc_...",
    "name": "Contrato Aurora.pdf",
    "type": "PDF",
    "storageStatus": "stored",
    "objectKey": "tenants/t1/companies/c1/documents/2026/07/id-Contrato_Aurora.pdf",
    "storageBucket": "redacted",
    "mimeType": "application/pdf",
    "sizeBytes": 123456,
    "checksum": "sha256-...",
    "uploadedBy": "user_...",
    "uploadedAt": "2026-07-14T18:00:00.000Z"
  }
}
```

The public response may include `objectKey` only if it is treated as an opaque
identifier and never as authority. It must not include storage secrets.

### POST /api/documents/{documentId}/download-url

Purpose: return a short-lived signed download URL for a stored document.

Required headers:

- `Authorization: Bearer ...`

Request body:

```json
{
  "ttlSeconds": 300
}
```

Validation:

- Authenticated user.
- `documents.view` for document tenant/company.
- Document exists and `storageStatus` is `stored`.
- Object key belongs to
  `tenants/{tenantId}/companies/{companyId}/documents/`.
- TTL is positive and not greater than configured signed URL max.

Response `200`:

```json
{
  "downloadUrl": "https://signed-storage-url",
  "expiresAt": "2026-07-14T18:00:00.000Z"
}
```

### POST /api/documents/{documentId}/share

Purpose: create a revocable, expiring share artifact.

Required headers:

- `Authorization: Bearer ...`
- `Idempotency-Key: <client-generated-key>`

Request body:

```json
{
  "expiresAt": "2026-07-21T18:00:00.000Z",
  "recipient": {
    "type": "email",
    "value": "cliente@example.com"
  },
  "permissions": ["download"]
}
```

Validation:

- Authenticated user.
- `documents.share` for document tenant/company.
- Document exists and is stored.
- Expiry must be bounded. Recommended maximum: 7 days for public links.
- Share token must be random, hash-only at rest, revocable and scoped to the
  document id.

Response `201`:

```json
{
  "shareId": "docshare_...",
  "shareUrl": "https://app.dz23.com.br/share/documents/...",
  "expiresAt": "2026-07-21T18:00:00.000Z"
}
```

Share delivery over WhatsApp or email should be a separate provider action. The
Documents UI must not enable "Enviar" until this route or an equivalent audited
share contract exists.

## Storage Key Policy

All browser-origin document objects must use server-generated keys:

```text
tenants/{tenantId}/companies/{companyId}/documents/{yyyy}/{mm}/{uuid}-{safeFilename}
```

Rules:

- `tenantId` and `companyId` come from membership context.
- The client never submits the final object key.
- Object key prefix must be revalidated before any signed download URL.
- `safeFilename` must strip path separators and dangerous characters.
- The key must be immutable after upload completion.

## Idempotency

Required for:

- `POST /api/documents/uploads`
- `POST /api/documents/uploads/{uploadSessionId}/complete`
- `POST /api/documents/{documentId}/share`

Rules:

- Header name: `Idempotency-Key`.
- Store only a hash of the key.
- Scope uniqueness by tenant id, company id, actor id, route, target id when
  present and key hash.
- Replay with the same request fingerprint returns the original successful
  response.
- Replay with a different request fingerprint returns `409 IDEMPOTENCY_CONFLICT`.
- Suggested retention: 24 hours for upload/share actions.

## Audit

Every action must record a sanitized audit event:

- `document_upload_requested`
- `document_upload_url_created`
- `document_upload_completed`
- `document_upload_failed`
- `document_download_url_created`
- `document_share_created`
- `document_share_revoked`

Audit payload must include:

- tenant id and company id
- actor id
- document id when available
- upload session id when available
- storage module `documents`
- object key hash or redacted object key reference
- filename, mime type and size
- request id
- result status and error code

Audit payload must not include:

- signed URLs
- MinIO credentials
- bearer tokens
- raw file bytes

## Error Contract

Use canonical API error envelopes.

Recommended codes:

- `DOCUMENT_UPLOAD_PERMISSION_DENIED` -> 403
- `DOCUMENT_UPLOAD_INVALID_FILE` -> 400
- `DOCUMENT_UPLOAD_TOO_LARGE` -> 413
- `DOCUMENT_UPLOAD_SESSION_NOT_FOUND` -> 404
- `DOCUMENT_UPLOAD_SESSION_EXPIRED` -> 410
- `DOCUMENT_UPLOAD_OBJECT_MISSING` -> 409
- `DOCUMENT_NOT_FOUND` -> 404
- `DOCUMENT_OBJECT_NOT_STORED` -> 409
- `DOCUMENT_SIGNED_URL_TTL_INVALID` -> 400
- `DOCUMENT_SHARE_PERMISSION_DENIED` -> 403
- `DOCUMENT_SHARE_EXPIRY_INVALID` -> 400
- `IDEMPOTENCY_KEY_REQUIRED` -> 400
- `IDEMPOTENCY_CONFLICT` -> 409
- `STORAGE_UNAVAILABLE` -> 503

## Frontend Capability Gate

The Documents UI may enable upload/download/share only after the backend exposes
an explicit capability or all routes above are present in the runtime contract.

Until then:

- Metadata/reference creation stays enabled.
- Upload, download and share/send stay disabled.
- The UI must not infer readiness from `storage.status=connected` alone.

## Minimum Implementation Order

1. Backend schemas and route policies.
2. Upload session persistence and idempotency storage.
3. Upload URL route.
4. Completion route with metadata binding to `/api/documents`.
5. Download URL route.
6. Share route and public token verification/revocation.
7. Frontend service methods and capability gate.
8. UI enablement behind backend capability.

## Minimum Contract Tests

Before unblocking production UI, add active tests for:

- unauthenticated upload request is rejected
- missing `documents.write` is rejected
- cross-company document id is rejected
- dangerous filename is rejected
- disallowed MIME/extension is rejected
- oversize file is rejected
- upload URL response does not include secrets
- idempotent upload URL replay returns the same response
- idempotent replay with a different body returns conflict
- completion rejects missing object
- completion stores document metadata and storage fields
- download URL rejects cross-tenant object key
- download URL enforces TTL max
- share requires `documents.share`
- share token is expiring, revocable and hash-only at rest
