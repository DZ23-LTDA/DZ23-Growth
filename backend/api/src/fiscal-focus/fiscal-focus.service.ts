import { createHash, randomUUID } from 'node:crypto';

import { FiscalFocusError, fiscalErrorCode } from './fiscal-focus.errors.js';

import type { IntegrationConnectionService } from '../integration-connections/index.js';
import type {
  FiscalActorContext,
  FiscalArtifact,
  FiscalArtifactKind,
  FiscalArtifactProviderClient,
  FiscalDocumentRecord,
  FiscalDocumentRepository,
  FiscalDocumentType,
  FiscalDocumentView,
  FiscalOwnershipScope,
  FiscalCertificateInput,
  FiscalCertificateResult,
  FiscalExtendedProviderClient,
  FiscalOperation,
  FiscalProviderClient,
  FiscalProviderCredential,
  FiscalProviderId,
} from './fiscal-focus.types.js';

/** Fiscal só pela Focus NFe (D4). */
const FISCAL_PROVIDER: FiscalProviderId = 'focus_nfe';

export interface FiscalFocusServiceOptions {
  repository: FiscalDocumentRepository;
  integrations: IntegrationConnectionService;
  /** Cliente da Focus NFe, o único provedor fiscal (D4). */
  client: FiscalProviderClient;
  now?: () => Date;
  /**
   * D18 (F0-D6c): cota de notas do mês da empresa. `assertAvailable` confere
   * antes de reservar a referência (402 cedo, sem gastar); `consume` gasta só
   * depois que o insert da reserva vence (replay não gasta); `refund` devolve
   * quando o provedor recusa antes de emitir.
   */
  issueQuota?: FiscalIssueQuota;
  /**
   * F0-D6d (Qwen F): falhas de limpeza (desfazer a reserva, devolver a cota) ficam
   * registradas aqui, só com código e nome do erro — nunca payload nem credencial.
   */
  logger?: FiscalServiceLogger;
}

export type FiscalServiceLogger = {
  error(context: Record<string, unknown>, message: string): void;
};

export type FiscalIssueQuota = {
  assertAvailable(scope: { tenantId: string; companyId: string }): Promise<void>;
  consume(scope: { tenantId: string; companyId: string }): Promise<void>;
  refund(scope: { tenantId: string; companyId: string }): Promise<void>;
};

/**
 * Falhas em que a nota com certeza não foi emitida: o provedor respondeu
 * recusando, ou a requisição nem saiu (FISCAL_PROVIDER_UNREACHABLE só para erro
 * de conexão antes de enviar: recusa, DNS). Timeout (504) e conexão caída depois
 * de conectar (FISCAL_PROVIDER_CONNECTION_LOST) podem ter emitido: não devolve.
 */
const NOT_ISSUED_CODES: ReadonlySet<string> = new Set([
  'FISCAL_PROVIDER_REJECTED',
  'FISCAL_PROVIDER_CREDENTIAL_REJECTED',
  'FISCAL_PROVIDER_UNREACHABLE',
]);

export class FiscalFocusService {
  private readonly now: () => Date;
  constructor(private readonly options: FiscalFocusServiceOptions) {
    this.now = options.now ?? (() => new Date());
  }

  async readiness(context: FiscalActorContext): Promise<{
    ready: boolean;
    provider: FiscalProviderId;
    environment?: 'production' | 'homologation';
  }> {
    const provider = FISCAL_PROVIDER;
    const runtime = await this.providerRuntime(context, provider);
    if (!runtime) return { ready: false, provider };
    return {
      ready: true,
      provider,
      environment: runtime.credential.baseUrl?.includes('homologacao') ? 'homologation' : 'production',
    };
  }

  /**
   * F4 onda 0 (auditoria): com `ownOnly` (perfil com "só os seus" em `fiscal`), só as notas que a
   * própria pessoa emitiu (`createdBy`). A rota decide pelo perfil; o serviço falha fechado.
   * FIX-O1: o filtro vai para o repositório (WHERE antes do LIMIT); o filtro de cá fica como segunda trava.
   */
  async list(context: FiscalActorContext, limit = 100, scope: FiscalOwnershipScope = {}): Promise<FiscalDocumentView[]> {
    const records = await this.options.repository.list(context, limit, scope.ownOnly ? { createdBy: context.actorId } : {});
    return records.filter((record) => !scope.ownOnly || record.createdBy === context.actorId).map(toView);
  }

  async uploadCertificate(
    context: FiscalActorContext,
    input: FiscalCertificateInput,
  ): Promise<FiscalCertificateResult> {
    const provider = FISCAL_PROVIDER;
    const runtime = await this.requiredProviderRuntime(context, provider);
    const client = runtime.client as Partial<FiscalExtendedProviderClient>;
    if (typeof client.uploadCertificate !== 'function') {
      throw new FiscalFocusError(
        'FISCAL_PROVIDER_CERTIFICATE_UNSUPPORTED',
        'The selected fiscal provider does not support certificate upload.',
        409,
      );
    }
    try {
      const result = await client.uploadCertificate(runtime.credential, input);
      await this.options.repository.recordAudit({
        ...context,
        providerId: provider,
        type: 'nfe',
        reference: `certificate-${hash(input.cnpj)}`,
        operation: 'certificate_upload',
        outcome: 'success',
        providerHttpStatus: result.providerHttpStatus,
        occurredAt: this.now(),
      });
      return result;
    } catch (error) {
      await this.options.repository.recordAudit({
        ...context,
        providerId: provider,
        type: 'nfe',
        reference: `certificate-${hash(input.cnpj)}`,
        operation: 'certificate_upload',
        outcome: 'failure',
        errorCode: fiscalErrorCode(error),
        occurredAt: this.now(),
      });
      throw error;
    }
  }

  async get(context: FiscalActorContext, id: string, scope: FiscalOwnershipScope = {}): Promise<FiscalDocumentView> {
    return toView(await this.requiredDocument(context, id, scope));
  }

  async downloadArtifact(
    context: FiscalActorContext,
    id: string,
    kind: FiscalArtifactKind,
    scope: FiscalOwnershipScope = {},
  ): Promise<FiscalArtifact> {
    const record = await this.requiredDocument(context, id, scope);
    const runtime = await this.requiredProviderRuntime(context, record.providerId);
    const client = runtime.client as Partial<FiscalArtifactProviderClient>;
    if (typeof client.downloadArtifact !== 'function') {
      throw new FiscalFocusError(
        'FISCAL_PROVIDER_ARTIFACT_UNSUPPORTED',
        'The selected fiscal provider does not support secure document download.',
        409,
      );
    }
    try {
      const artifact = await client.downloadArtifact(
        runtime.credential,
        record.type,
        record.reference,
        kind,
      );
      await this.audit(context, record, 'download_artifact', 'success', 200);
      return artifact;
    } catch (error) {
      await this.auditFailure(context, record.providerId, record.type, record.reference, 'download_artifact', error, record.id);
      throw error;
    }
  }

  async issue(
    context: FiscalActorContext,
    input: {
      type: FiscalDocumentType;
      reference: string;
      payload: Record<string, unknown>;
      idempotencyKey: string;
    },
  ): Promise<FiscalDocumentView> {
    const keyHash = hash(input.idempotencyKey);
    const requestHash = hash(stableJson({ type: input.type, reference: input.reference, payload: input.payload }));
    const replay = await this.options.repository.findByIssueIdempotencyKey(context, keyHash);
    if (replay) return this.assertReplay(replay, requestHash);
    const referenceRecord = await this.options.repository.findByReference(
      context, input.type, input.reference,
    );
    if (referenceRecord) {
      if (referenceRecord.issueRequestHash === requestHash) return toView(referenceRecord);
      throw new FiscalFocusError(
        'FISCAL_REFERENCE_CONFLICT',
        'This fiscal reference is already associated with another request.',
        409,
      );
    }

    const quotaScope = { tenantId: context.tenantId, companyId: context.companyId };
    await this.options.issueQuota?.assertAvailable(quotaScope);
    const provider = FISCAL_PROVIDER;
    const runtime = await this.requiredProviderRuntime(context, provider);
    const timestamp = this.now();
    const reservation: FiscalDocumentRecord = {
      id: randomUUID(),
      tenantId: context.tenantId,
      companyId: context.companyId,
      providerId: provider,
      type: input.type,
      reference: input.reference,
      issueIdempotencyKeyHash: keyHash,
      issueRequestHash: requestHash,
      providerStatus: 'submitting',
      providerHttpStatus: 0,
      providerResponse: {},
      createdBy: context.actorId,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (!await this.options.repository.insert(reservation)) {
      const concurrent = await this.options.repository.findByIssueIdempotencyKey(context, keyHash)
        ?? await this.options.repository.findByReference(context, input.type, input.reference);
      if (concurrent?.issueRequestHash === requestHash) return toView(concurrent);
      throw new FiscalFocusError(
        'FISCAL_IDEMPOTENCY_CONFLICT',
        'The idempotency key or fiscal reference is already in use.',
        409,
      );
    }
    // A reserva venceu: só agora a nota gasta cota. Sem cota (corrida com outra
    // emissão), desfaz a reserva para a mesma chave valer depois.
    try {
      await this.options.issueQuota?.consume(quotaScope);
    } catch (error) {
      // Qwen F: se desfazer a reserva falhar, o erro original (o 402) é o que sobe.
      await this.options.repository.deleteSubmittingReservation(reservation).catch((cleanupError: unknown) => {
        this.logCleanupFailure('fiscal_reservation_rollback_failed', cleanupError, 'Fiscal reservation rollback failed after quota refusal.');
      });
      throw error;
    }
    try {
      const result = await runtime.client.issue(
        runtime.credential, input.type, input.reference, input.payload,
      );
      const record = await this.options.repository.update({
        ...reservation,
        providerStatus: result.providerStatus,
        providerHttpStatus: result.httpStatus,
        providerResponse: result.payload,
        updatedAt: this.now(),
      });
      await this.audit(context, record, 'issue', 'success', result.httpStatus);
      return toView(record);
    } catch (error) {
      await this.options.repository.update({
        ...reservation,
        providerStatus: 'error',
        providerHttpStatus: error instanceof FiscalFocusError ? error.statusCode : 500,
        providerResponse: error instanceof FiscalFocusError ? (error.details ?? {}) : {},
        updatedAt: this.now(),
      }).catch(() => undefined);
      await this.auditFailure(context, provider, input.type, input.reference, 'issue', error);
      if (error instanceof FiscalFocusError && NOT_ISSUED_CODES.has(error.code)) {
        await this.options.issueQuota?.refund(quotaScope).catch((refundError: unknown) => {
          this.logCleanupFailure('fiscal_quota_refund_failed', refundError, 'Fiscal quota refund failed after provider refusal.');
        });
      }
      throw error;
    }
  }

  async consult(context: FiscalActorContext, id: string): Promise<FiscalDocumentView> {
    const record = await this.requiredDocument(context, id);
    try {
      const runtime = await this.requiredProviderRuntime(context, record.providerId);
      const result = await runtime.client.consult(
        runtime.credential, record.type, record.reference,
      );
      const updated = await this.options.repository.update({
        ...record,
        providerStatus: result.providerStatus,
        providerHttpStatus: result.httpStatus,
        providerResponse: { ...record.providerResponse, ...result.payload },
        updatedAt: this.now(),
      });
      await this.audit(context, updated, 'consult', 'success', result.httpStatus);
      return toView(updated);
    } catch (error) {
      await this.auditFailure(context, record.providerId, record.type, record.reference, 'consult', error, record.id);
      throw error;
    }
  }

  async reconcileInvoices(
    context: FiscalActorContext,
    limit = 50,
  ): Promise<{ inspected: number; reconciled: number; failed: number; documents: FiscalDocumentView[] }> {
    const candidates = (await this.options.repository.list(context, Math.min(limit, 200)))
      .filter((record) => ['submitting', 'processing', 'cancelling', 'error'].includes(record.providerStatus))
      .slice(0, limit);
    const documents: FiscalDocumentView[] = [];
    let failed = 0;
    for (const record of candidates) {
      try {
        documents.push(await this.consult(context, record.id));
      } catch {
        failed += 1;
      }
    }
    return { inspected: candidates.length, reconciled: documents.length, failed, documents };
  }

  async cancel(
    context: FiscalActorContext,
    id: string,
    input: { justification: string; idempotencyKey: string },
  ): Promise<FiscalDocumentView> {
    const record = await this.requiredDocument(context, id);
    const keyHash = hash(input.idempotencyKey);
    const requestHash = hash(stableJson({ id, justification: input.justification }));
    if (record.cancelIdempotencyKeyHash) {
      if (
        record.cancelIdempotencyKeyHash === keyHash
        && record.cancelRequestHash === requestHash
      ) {
        if (record.cancelledAt) return toView(record);
        throw new FiscalFocusError(
          'FISCAL_CANCEL_STATUS_UNCERTAIN',
          'The cancellation request may have reached the fiscal provider. Refresh the document status before retrying.',
          409,
        );
      }
      throw new FiscalFocusError(
        'FISCAL_CANCEL_IDEMPOTENCY_CONFLICT',
        'This document already has a different cancellation request.',
        409,
      );
    }
    const claimed = await this.options.repository.claimCancellation(record, keyHash, requestHash);
    if (!claimed) {
      const concurrent = await this.requiredDocument(context, id);
      if (
        concurrent.cancelIdempotencyKeyHash === keyHash
        && concurrent.cancelRequestHash === requestHash
      ) return toView(concurrent);
      throw new FiscalFocusError(
        'FISCAL_CANCEL_IDEMPOTENCY_CONFLICT',
        'This document already has a different cancellation request.',
        409,
      );
    }
    try {
      const runtime = await this.requiredProviderRuntime(context, claimed.providerId);
      const result = await runtime.client.cancel(
        runtime.credential,
        claimed.type,
        claimed.reference,
        input.justification,
      );
      const updated = await this.options.repository.update({
        ...claimed,
        providerStatus: result.providerStatus,
        providerHttpStatus: result.httpStatus,
        providerResponse: { ...claimed.providerResponse, ...result.payload },
        cancelIdempotencyKeyHash: keyHash,
        cancelRequestHash: requestHash,
        cancelledAt: this.now(),
        updatedAt: this.now(),
      });
      await this.audit(context, updated, 'cancel', 'success', result.httpStatus);
      return toView(updated);
    } catch (error) {
      await this.auditFailure(context, claimed.providerId, claimed.type, claimed.reference, 'cancel', error, claimed.id);
      throw error;
    }
  }

  private async providerRuntime(
    context: FiscalActorContext,
    provider: FiscalProviderId,
  ): Promise<{ client: FiscalProviderClient; credential: FiscalProviderCredential } | undefined> {
    // Um documento antigo de outro provedor (removido na F0-B4) não é consultado na Focus NFe.
    if (provider !== 'focus_nfe') {
      throw new FiscalFocusError(
        'FISCAL_PROVIDER_NOT_SUPPORTED',
        'The selected fiscal provider is not available in this deployment.',
        409,
      );
    }
    const credential = await this.options.integrations.resolveRuntimeCredential(context, provider);
    return credential ? { client: this.options.client, credential } : undefined;
  }

  private async requiredProviderRuntime(context: FiscalActorContext, provider: FiscalProviderId) {
    const runtime = await this.providerRuntime(context, provider);
    if (!runtime) {
      throw new FiscalFocusError(
        'FISCAL_PROVIDER_NOT_CONNECTED',
        'Connect and validate Focus NFe before performing fiscal operations.',
        409,
      );
    }
    return runtime;
  }

  private async requiredDocument(
    context: FiscalActorContext,
    id: string,
    scope: FiscalOwnershipScope = {},
  ): Promise<FiscalDocumentRecord> {
    const found = await this.options.repository.findById(context, id);
    // Nota de outra pessoa com "só os seus": responde como inexistente (não revela que existe).
    const record = found && (!scope.ownOnly || found.createdBy === context.actorId) ? found : undefined;
    if (!record) throw new FiscalFocusError('FISCAL_DOCUMENT_NOT_FOUND', 'Fiscal document not found.', 404);
    return record;
  }

  private assertReplay(record: FiscalDocumentRecord, requestHash: string): FiscalDocumentView {
    if (record.issueRequestHash !== requestHash) {
      throw new FiscalFocusError(
        'FISCAL_IDEMPOTENCY_CONFLICT',
        'The idempotency key was already used with another request.',
        409,
      );
    }
    return toView(record);
  }

  private async audit(
    context: FiscalActorContext,
    record: FiscalDocumentRecord,
    operation: FiscalOperation,
    outcome: 'success' | 'failure',
    providerHttpStatus?: number,
    errorCode?: string,
  ): Promise<void> {
    await this.options.repository.recordAudit({
      ...context,
      providerId: record.providerId,
      documentId: record.id,
      type: record.type,
      reference: record.reference,
      operation,
      outcome,
      ...(providerHttpStatus ? { providerHttpStatus } : {}),
      ...(errorCode ? { errorCode } : {}),
      occurredAt: this.now(),
    });
  }

  private logCleanupFailure(event: string, error: unknown, message: string): void {
    this.options.logger?.error({
      event,
      errorCode: fiscalErrorCode(error),
      errorName: error instanceof Error ? error.name : typeof error,
    }, message);
  }

  private async auditFailure(
    context: FiscalActorContext,
    providerId: FiscalProviderId,
    type: FiscalDocumentType,
    reference: string,
    operation: FiscalOperation,
    error: unknown,
    documentId?: string,
  ): Promise<void> {
    await this.options.repository.recordAudit({
      ...context,
      providerId,
      ...(documentId ? { documentId } : {}),
      type,
      reference,
      operation,
      outcome: 'failure',
      errorCode: fiscalErrorCode(error),
      occurredAt: this.now(),
    });
  }
}


export function toView(record: FiscalDocumentRecord): FiscalDocumentView {
  return {
    id: record.id,
    providerId: record.providerId,
    type: record.type,
    reference: record.reference,
    status: record.providerStatus,
    providerHttpStatus: record.providerHttpStatus,
    providerResponse: record.providerResponse,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    ...(record.cancelledAt ? { cancelledAt: record.cancelledAt.toISOString() } : {}),
  };
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
