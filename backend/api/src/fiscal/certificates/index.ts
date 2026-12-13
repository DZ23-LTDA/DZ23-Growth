/**
 * F4-D6: certificado A1 (só metadados) e segredos fiscais por estabelecimento (CSC da NFC-e cifrado), só no backend.
 * Rotas em `plugins/fiscal-certificates.ts`; rotina `certificados-vencendo` em `certificate-expiry.job.ts`.
 */
export { CERTIFICATE_ERROR_CODES, CertificateError, certificateErrorStatus } from './certificate.errors.js';
export type { CertificateErrorCode } from './certificate.errors.js';
export { PFX_MAX_BYTES, PFX_MIN_BYTES, readPfxMetadata } from './pfx-metadata.js';
export type { CertificateChainStatus, PfxMetadata } from './pfx-metadata.js';
export {
  CERTIFICATE_EXPIRY_THRESHOLDS,
  PostgresCertificateStore,
  inMemoryCertificateStore,
  isCertificateUuid,
  postgresCertificateStore,
} from './certificate-metadata.repository.js';
export { withCertificateRemovalGuard } from './certificate-guard.js';
export type {
  CertificateEstablishmentRef,
  CertificateExpiryThreshold,
  CertificateRemovalBlockers,
  CertificateRemovalRow,
  CertificateState,
  CertificateRow,
  CertificateScope,
  CertificateStore,
  EstablishmentSecretKind,
  EstablishmentSecretRow,
  ExpiryAlertRow,
  InMemoryCertificateStore,
  ProviderCallRecord,
} from './certificate-metadata.repository.js';
export {
  CERTIFICATE_EXPIRY_ACTOR,
  FiscalCertificateService,
  NFCE_CSC_CRYPTO_PROVIDER,
  cnpjRootOf,
  expiryThresholdFor,
  scanCertificateExpiry,
} from './certificate.service.js';
export type {
  CertificateActorContext,
  CertificateAuditWriter,
  CertificateExpiryAlert,
  CertificateMetadata,
  CertificateProviderGateway,
  CertificateProviderResolver,
  CertificateRemovalResult,
  CertificateStatus,
  CertificateUploadResult,
  FiscalCertificateServiceOptions,
  NfceCscStatus,
} from './certificate.service.js';
export { CERTIFICATE_EXPIRY_JOB, certificateExpiryFiscalJob } from './certificate-expiry.job.js';
