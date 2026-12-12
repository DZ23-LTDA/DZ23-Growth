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
}

/**
 * F4-L1: o serviço do caminho antigo ficou só com a LEITURA das notas antigas (prontidão, lista, detalhe, XML/DANFE,
 * reconsulta e conciliação das pendentes). Emitir com payload cru, cancelar e enviar o certificado saíram: as rotas
 * antigas respondem 410 com o caminho v2 (plugins/public-fiscal-focus.ts) e o banco recusa nota nova sem origem e
 * cálculo (migração 20261210001430).
 */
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

  /**
   * FIX-O9 (item 9): "Notas do sistema anterior" — só `model_version = 1`, da mais nova para a mais antiga, por cursor opaco
   * (base64url de [criação ISO, id], o padrão das listas paginadas do projeto); `nextCursor` `null` no fim. "Só os seus" igual
   * à lista (WHERE antes do LIMIT).
   */
  async listLegacyPage(context: FiscalActorContext, limit: number, cursor: string | null, scope: FiscalOwnershipScope = {}):
    Promise<{ items: FiscalDocumentView[]; nextCursor: string | null }> {
    const before = cursor === null ? undefined : decodeLegacyCursor(cursor);
    const records = await this.options.repository.list(context, limit + 1, {
      legacyOnly: true, ...(scope.ownOnly ? { createdBy: context.actorId } : {}), ...(before ? { before } : {}),
    });
    const visible = records.filter((record) => (!scope.ownOnly || record.createdBy === context.actorId) && (record.modelVersion ?? 1) === 1);
    const page = visible.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map(toView), nextCursor: visible.length > limit && last ? encodeLegacyCursor(last) : null };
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

const LEGACY_CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u;
const LEGACY_CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/** FIX-O9 (item 9): cursor opaco da lista das notas antigas (base64url de [criação ISO, id]). */
function encodeLegacyCursor(record: Pick<FiscalDocumentRecord, 'createdAt' | 'id'>): string {
  return Buffer.from(JSON.stringify([record.createdAt.toISOString(), record.id]), 'utf8').toString('base64url');
}

function decodeLegacyCursor(value: string): { createdAt: Date; id: string } {
  const invalid = () => new FiscalFocusError('FISCAL_LEGACY_CURSOR_INVALID', 'A página pedida das notas do sistema anterior não é válida. Volte para a primeira página.', 400);
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw invalid();
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) throw invalid();
  const [createdAt, id] = parsed as unknown[];
  if (typeof createdAt !== 'string' || !LEGACY_CURSOR_TIME.test(createdAt) || typeof id !== 'string' || !LEGACY_CURSOR_ID.test(id)) throw invalid();
  const date = new Date(createdAt);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== createdAt) throw invalid();
  return { createdAt: date, id: id.toLowerCase() };
}
