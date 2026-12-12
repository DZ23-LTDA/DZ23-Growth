import { createHash } from 'node:crypto';

import { deterministicUuid } from '../../../../shared/src/deterministic-id.js';
import { FISCAL_PROVIDER_ERROR_CODES, ProviderError, isProviderError } from '../providers/index.js';
import { CertificateError } from './certificate.errors.js';
import { CERTIFICATE_EXPIRY_THRESHOLDS } from './certificate-metadata.repository.js';
import { readPfxMetadata } from './pfx-metadata.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { IntegrationCredentialCrypto } from '../../integration-connections/index.js';
import type { FiscalProviderErrorCode, FiscalProviderId } from '../providers/index.js';
import type {
  CertificateEstablishmentRef,
  CertificateExpiryThreshold,
  CertificateRow,
  CertificateScope,
  CertificateStore,
  ExpiryAlertRow,
} from './certificate-metadata.repository.js';
import type { CertificateChainStatus, PfxMetadata } from './pfx-metadata.js';

/**
 * F4-D6 (REQ-F4-034): certificado A1 e CSC da NFC-e SÓ NO BACKEND.
 *
 * Envio do certificado (`upload`), nesta ordem, tudo antes de gravar:
 *   1. estabelecimento da empresa da sessão (outra empresa → 404; desativado → 409);
 *   2. PFX lido só em memória (`readPfxMetadata`): senha, arquivo, CNPJ do titular, validade, cadeia;
 *   3. CNPJ do certificado × do estabelecimento pela RAIZ (8 primeiras posições; regra 213 do MOC 7.0 Anexo I: o e-CNPJ
 *      da matriz assina pela filial) → 422 CERTIFICATE_CNPJ_MISMATCH antes de enviar;
 *   4. vencido / ainda não válido → 422; autoassinado só onde `allowSelfSigned` (teste e simulação);
 *   5. idempotência: a chave vira o id (HKDF de empresa + estabelecimento + chave); mesma chave e mesmo certificado →
 *      o mesmo resultado sem reenviar; outro certificado → 409 FISCAL_IDEMPOTENCY_CONFLICT;
 *   6. envio ao emissor fiscal pela porta (`CertificateProviderGateway`; DEC-69: open_notas_br `POST /v1/me/certificados`,
 *      Focus só reserva). Sem emissor conectado → 409 FISCAL_PROVIDER_NOT_CONNECTED ("Pronto, aguardando credencial").
 *      A impressão digital que o emissor diz ter guardado tem de ser a do arquivo (senão 502, nada gravado);
 *   7. grava SÓ os metadados + trilha `fiscal_setup.certificate.upload` + `fiscal_audit_events`, na mesma transação.
 *   A senha e o arquivo atravessam só a memória até o emissor; nunca vão para banco, log, trilha, erro ou resposta.
 *
 * CSC da NFC-e (`setNfceCsc`): cifrado com a cripto do cofre de `integration_connections` (AES-256-GCM, chave
 * derivada por HKDF, contexto = empresa + "fiscal_nfce_csc" + id da linha) numa linha por estabelecimento; vai ao emissor
 * como credencial só de escrita (ONB-073) quando há emissor conectado. A resposta diz só "configurado".
 *
 * Vencimento (`scanCertificateExpiry`, rotina `certificados-vencendo`): alerta de 30, 15, 7 e 1 dia, uma vez cada, para
 * o certificado ATUAL de cada estabelecimento; rotina parada não despeja os alertas atrasados, só o mais urgente.
 */

const DAY_MS = 86_400_000;
const CERTIFICATE_ID_INFO = 'dz23:f4:fiscal-certificate-upload:v1';
const SECRET_ID_INFO = 'dz23:f4:fiscal-establishment-secret:v1';
/** Contexto da cripto do cofre para o CSC (o mesmo papel do `providerId` em integration_connections). */
export const NFCE_CSC_CRYPTO_PROVIDER = 'fiscal_nfce_csc';
const CSC_ID = /^\d{1,6}$/u;
const CSC_VALUE = /^[A-Za-z0-9]{16,36}$/u;

export interface CertificateMetadata {
  id: string;
  establishmentId: string;
  cnpj: string;
  subject: string;
  issuer: string;
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  sha256Fingerprint: string;
  chainStatus: CertificateChainStatus;
  chainLength: number;
  providerId: FiscalProviderId;
  uploadedAt: string;
  uploadedBy: string;
}

export type CertificateUploadResult = { certificate: CertificateMetadata; replayed: boolean };

export type NfceCscStatus = { configured: true; cscId: string; updatedAt: string; updatedBy: string };

export type CertificateExpiryAlert = { thresholdDays: CertificateExpiryThreshold; notAfter: string; createdAt: string };

export type CertificateStatus = {
  establishmentId: string;
  certificate: CertificateMetadata | null;
  /** Dias inteiros até vencer (negativo = vencido); `null` sem certificado. */
  daysToExpire: number | null;
  expired: boolean;
  /** Alertas já gerados para o certificado atual (fonte do sino, I7). */
  expiryAlerts: CertificateExpiryAlert[];
  nfceCsc: NfceCscStatus | null;
  /** FIX-O9 (item 7): remoção pedida e ainda não concluída no emissor (a emissão fica bloqueada até concluir); senão `null`. */
  removal: { status: 'pendente'; requestedAt: string; requestedBy: string } | null;
};

/**
 * Porta de envio ao emissor fiscal (DEC-69: `open_notas_br`; Focus só reserva). Quem implementa resolve a conexão
 * da empresa (credencial cifrada em integration_connections, decifrada só para a chamada) e fala com o provedor;
 * o serviço nunca vê a credencial do provedor. Junção: `FiscalProviderClientV2.uploadCertificate` (fora desta tarefa).
 */
export interface CertificateProviderGateway {
  readonly providerId: FiscalProviderId;
  uploadCertificate(input: {
    establishmentId: string;
    cnpj: string;
    /** Apelido no emissor (sem dado do arquivo). */
    alias: string;
    pfx: Uint8Array;
    password: string;
    /** Impressão digital esperada (pública), para o emissor ou o simulador conferirem. */
    sha256Fingerprint: string;
  }): Promise<{ providerCertificateRef: string | null; sha256Fingerprint: string | null }>;
  /** CSC da NFC-e como credencial só de escrita no emissor (ONB-073); sem o método, o CSC fica só no cofre do DZ23. */
  setNfceCsc?(input: { establishmentId: string; cnpj: string; uf: string | null; cscId: string; csc: string }): Promise<void>;
  /**
   * F4-H2 (I5): apaga o A1 do cofre do emissor (o PFX e a senha só existem lá; o DZ23 guarda só metadados). `removed: true` só
   * quando o emissor confirmou que apagou. Sem o método, a remoção é recusada (o certificado continuaria valendo no emissor).
   */
  removeCertificate?(input: { establishmentId: string; cnpj: string; providerCertificateRef: string | null; sha256Fingerprint: string }): Promise<{ removed: boolean }>;
}

export type CertificateRemovalResult = { establishmentId: string; certificateId: string; removedAt: string; replayed: boolean };

export type CertificateProviderResolver = (scope: CertificateScope) => Promise<CertificateProviderGateway | null>;

export type CertificateAuditWriter = (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;

export type CertificateActorContext = { scope: CertificateScope; actorId: string; requestId?: string; audit: CertificateAuditWriter };

export interface FiscalCertificateServiceOptions<Tx = unknown> {
  store: CertificateStore<Tx>;
  providers: CertificateProviderResolver;
  crypto: IntegrationCredentialCrypto;
  now?: () => Date;
  /** Aceita certificado autoassinado (só teste e simulação; produção recusa). */
  allowSelfSigned: boolean;
  readPfx?: (pfx: Uint8Array, password: string) => Promise<PfxMetadata>;
}

export const cnpjRootOf = (cnpj: string) => cnpj.slice(0, 8);

function toMetadata(row: CertificateRow): CertificateMetadata {
  return {
    id: row.id, establishmentId: row.establishmentId, cnpj: row.cnpj, subject: row.subject, issuer: row.issuer, serialNumber: row.serialNumber,
    notBefore: row.notBefore, notAfter: row.notAfter, sha256Fingerprint: row.sha256Fingerprint, chainStatus: row.chainStatus,
    chainLength: row.chainLength, providerId: row.providerId, uploadedAt: row.createdAt, uploadedBy: row.createdBy,
  };
}

/** Trilha: só metadados públicos (nomes de campo fora da máscara da trilha, que esconde "certificate"/"secret"). */
function auditView(row: CertificateRow): Record<string, unknown> {
  return {
    establishmentId: row.establishmentId, cnpj: row.cnpj, notBefore: row.notBefore, notAfter: row.notAfter, fingerprintSha256: row.sha256Fingerprint,
    chainStatus: row.chainStatus, providerId: row.providerId,
  };
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** Erro do provedor sem a causa (pode carregar corpo ou credencial): só código e a mensagem fixa da porta. */
function sanitizedProviderError(error: unknown): ProviderError {
  if (isProviderError(error)) return new ProviderError(error.code, { message: error.message });
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && (FISCAL_PROVIDER_ERROR_CODES as readonly string[]).includes(code)) return new ProviderError(code as FiscalProviderErrorCode);
  return new ProviderError('FISCAL_PROVIDER_CONNECTION_LOST');
}

/** Chave única violada (23505), direto do driver ou embrulhada pelo ORM em `cause`. */
function isUniqueViolation(error: unknown): boolean {
  const value = error as { code?: unknown; cause?: { code?: unknown } } | null;
  return value?.code === '23505' || value?.cause?.code === '23505';
}

const daysUntil = (notAfter: string, now: Date) => Math.floor((Date.parse(notAfter) - now.getTime()) / DAY_MS);

export class FiscalCertificateService<Tx = unknown> {
  private readonly now: () => Date;
  private readonly readPfx: (pfx: Uint8Array, password: string) => Promise<PfxMetadata>;
  /** Envios em andamento por (empresa, estabelecimento, chave) neste processo. */
  private readonly inflight = new Map<string, Promise<CertificateUploadResult>>();

  constructor(private readonly options: FiscalCertificateServiceOptions<Tx>) {
    this.now = options.now ?? (() => new Date());
    this.readPfx = options.readPfx ?? ((pfx, password) => readPfxMetadata(pfx, password));
  }

  /* --------------------------------------- certificado ---------------------------------------- */

  /**
   * FIX-DS-B (B-05): dois envios com a mesma chave ao mesmo tempo chamam o emissor UMA vez — o segundo espera o primeiro
   * e devolve o gravado (`replayed: true`). Entre processos, a chave única do banco (23505) faz o perdedor reler e
   * devolver o do vencedor, sem erro.
   */
  async upload(
    ctx: CertificateActorContext,
    input: { establishmentId: string; pfx: Uint8Array; password: string; idempotencyKey: string },
  ): Promise<CertificateUploadResult> {
    const key = `${ctx.scope.tenantId}|${ctx.scope.companyId}|${String(input.establishmentId).toLowerCase()}|${input.idempotencyKey}`;
    const running = this.inflight.get(key);
    if (running) {
      await running.catch(() => undefined);
      return this.uploadOnce(ctx, input);
    }
    const run = this.uploadOnce(ctx, input);
    this.inflight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.inflight.get(key) === run) this.inflight.delete(key);
    }
  }

  private async uploadOnce(
    ctx: CertificateActorContext,
    input: { establishmentId: string; pfx: Uint8Array; password: string; idempotencyKey: string },
  ): Promise<CertificateUploadResult> {
    const { store } = this.options;
    const establishment = await this.establishment(ctx.scope, input.establishmentId);
    if (!establishment.active) throw new CertificateError('FISCAL_ESTABLISHMENT_INACTIVE');

    const meta = await this.readPfx(input.pfx, input.password);
    const id = deterministicUuid(CERTIFICATE_ID_INFO, [ctx.scope.tenantId, ctx.scope.companyId, establishment.id, input.idempotencyKey]);
    const requestSha256 = sha256(JSON.stringify({ establishmentId: establishment.id, sha256Fingerprint: meta.sha256Fingerprint }));
    const existing = await store.transaction(ctx.scope, (tx) => store.findCertificate(tx, ctx.scope, id));
    if (existing) {
      if (existing.requestSha256 !== requestSha256) throw new CertificateError('FISCAL_IDEMPOTENCY_CONFLICT');
      return { certificate: toMetadata(existing), replayed: true };
    }

    if (cnpjRootOf(meta.cnpj) !== cnpjRootOf(establishment.cnpj)) throw new CertificateError('CERTIFICATE_CNPJ_MISMATCH');
    const now = this.now();
    if (Date.parse(meta.notAfter) <= now.getTime()) throw new CertificateError('CERTIFICATE_EXPIRED');
    if (Date.parse(meta.notBefore) > now.getTime()) throw new CertificateError('CERTIFICATE_NOT_YET_VALID');
    if (meta.chainStatus === 'autoassinado' && !this.options.allowSelfSigned) throw new CertificateError('CERTIFICATE_CHAIN_UNTRUSTED');

    const gateway = await this.options.providers(ctx.scope);
    if (!gateway) throw new CertificateError('FISCAL_PROVIDER_NOT_CONNECTED');
    const reference = `certificate-${sha256(`${ctx.scope.companyId}:${establishment.id}`).slice(0, 32)}`;
    let sent: { providerCertificateRef: string | null; sha256Fingerprint: string | null };
    try {
      sent = await gateway.uploadCertificate({
        establishmentId: establishment.id, cnpj: meta.cnpj, alias: `DZ23 ${establishment.cnpj}`.slice(0, 100), pfx: input.pfx, password: input.password,
        sha256Fingerprint: meta.sha256Fingerprint,
      });
    } catch (error) {
      const safe = sanitizedProviderError(error);
      await this.recordFailure(ctx, gateway.providerId, reference, safe.code);
      throw safe;
    }
    if (sent.sha256Fingerprint !== null && sent.sha256Fingerprint.replace(/:/gu, '').toLowerCase() !== meta.sha256Fingerprint) {
      await this.recordFailure(ctx, gateway.providerId, reference, 'FISCAL_PROVIDER_CERTIFICATE_MISMATCH');
      throw new CertificateError('FISCAL_PROVIDER_CERTIFICATE_MISMATCH');
    }

    const providerRef = sent.providerCertificateRef !== null && /^[A-Za-z0-9._:-]{1,100}$/u.test(sent.providerCertificateRef) ? sent.providerCertificateRef : null;
    let saved: CertificateRow;
    try {
      saved = await this.saveUploaded(ctx, establishment, meta, { id, providerId: gateway.providerId, providerRef, reference, requestSha256, now });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // Outro processo gravou a mesma chave no meio-tempo: vale o dele.
      const winner = await store.transaction(ctx.scope, (tx) => store.findCertificate(tx, ctx.scope, id));
      if (!winner) throw error;
      if (winner.requestSha256 !== requestSha256) throw new CertificateError('FISCAL_IDEMPOTENCY_CONFLICT');
      return { certificate: toMetadata(winner), replayed: true };
    }
    return { certificate: toMetadata(saved), replayed: false };
  }

  private async saveUploaded(
    ctx: CertificateActorContext,
    establishment: { id: string; name: string },
    meta: PfxMetadata,
    sent: { id: string; providerId: CertificateProviderGateway['providerId']; providerRef: string | null; reference: string; requestSha256: string; now: Date },
  ): Promise<CertificateRow> {
    const { store } = this.options;
    const { id, providerRef, reference, requestSha256, now } = sent;
    const gateway = { providerId: sent.providerId };
    return store.transaction(ctx.scope, async (tx) => {
      const row = await store.insertCertificate(tx, ctx.scope, {
        id, establishmentId: establishment.id, providerId: gateway.providerId, providerCertificateRef: providerRef, cnpj: meta.cnpj,
        subject: meta.subject, issuer: meta.issuer, serialNumber: meta.serialNumber, notBefore: meta.notBefore, notAfter: meta.notAfter,
        sha256Fingerprint: meta.sha256Fingerprint, chainStatus: meta.chainStatus, chainLength: meta.chainLength, rootSubject: meta.rootSubject,
        requestSha256, createdAt: now.toISOString(), createdBy: ctx.actorId,
      });
      await store.recordProviderCall(tx, ctx.scope, {
        actorId: ctx.actorId, requestId: ctx.requestId ?? null, providerId: gateway.providerId, reference, operation: 'certificate_upload',
        outcome: 'success', errorCode: null, occurredAt: now.toISOString(),
      });
      await ctx.audit({
        action: 'fiscal_setup.certificate.upload', resource: 'fiscal_certificates', recordId: row.id, scope: ctx.scope,
        summary: `Certificado A1 enviado para ${establishment.name} (vence em ${row.notAfter.slice(0, 10)})`, after: auditView(row),
      }, store.auditTransaction(tx));
      return row;
    });
  }

  /**
   * F4-H2 (I5): remove o certificado A1 atual do estabelecimento. Ordem: estabelecimento (404) → certificado atual (404) →
   * nada que possa estar no emissor nem emissão automática ligada (409 com a próxima ação) → emissor sem o método: recusa,
   * nada registrado → F4-FIX-O8 (item 7): intenção PENDENTE gravada (só-inserção) ANTES de o emissor apagar o PFX (o que é
   * irreversível) → o emissor apaga → conclusão só-inserção da remoção + trilha na mesma transação.
   * Com a intenção pendente (emissor fora, sem confirmar, ou a conclusão não gravou) a emissão do estabelecimento falha
   * fechada (guarda da emissão, CERTIFICADO_REMOCAO_PENDENTE); remover de novo vai direto ao emissor (os bloqueios já foram
   * conferidos quando a intenção nasceu) e o 204/404 dele conclui. Concluída, o "atual" é nenhum e a emissão recusa com o
   * erro de certificado ausente.
   */
  async remove(ctx: CertificateActorContext, input: { establishmentId: string; reason: string }): Promise<CertificateRemovalResult> {
    const { store } = this.options;
    const establishment = await this.establishment(ctx.scope, input.establishmentId);
    const current = await store.transaction(ctx.scope, async (tx) => {
      const row = await store.currentCertificate(tx, ctx.scope, establishment.id);
      if (!row) return null;
      const intent = await store.findRemovalIntent(tx, ctx.scope, row.id);
      return { row, intent, blockers: intent ? null : await store.removalBlockers(tx, ctx.scope, establishment.id) };
    });
    if (!current) throw new CertificateError('CERTIFICATE_NOT_FOUND');
    if (current.blockers && current.blockers.pendingDocuments > 0) {
      throw new CertificateError('CERTIFICATE_REMOVAL_PENDING_DOCUMENTS', { pendingDocuments: current.blockers.pendingDocuments });
    }
    if (current.blockers?.autoIssueEnabled) throw new CertificateError('CERTIFICATE_REMOVAL_AUTO_ISSUE_ENABLED');
    const gateway = await this.options.providers(ctx.scope);
    if (!gateway?.removeCertificate) throw new CertificateError('CERTIFICATE_REMOVAL_UNAVAILABLE');
    const intent = current.intent ?? await store.transaction(ctx.scope, (tx) => store.insertRemovalIntent(tx, ctx.scope, {
      certificateId: current.row.id, establishmentId: establishment.id, reason: input.reason, requestedBy: ctx.actorId,
    }));
    // F4-PEND-SRV (item 2): a chamada ao emissor vai para fiscal_audit_events (`certificate_remove`), sem dado do arquivo.
    const reference = `certificate-remove-${sha256(`${ctx.scope.companyId}:${establishment.id}:${current.row.id}`).slice(0, 32)}`;
    let confirmed: { removed: boolean };
    try {
      confirmed = await gateway.removeCertificate({
        establishmentId: establishment.id, cnpj: current.row.cnpj, providerCertificateRef: current.row.providerCertificateRef,
        sha256Fingerprint: current.row.sha256Fingerprint,
      });
    } catch (error) {
      const safe = sanitizedProviderError(error);
      await this.recordFailure(ctx, gateway.providerId, reference, safe.code, 'certificate_remove');
      throw safe;
    }
    if (confirmed?.removed !== true) {
      await this.recordFailure(ctx, gateway.providerId, reference, 'CERTIFICATE_REMOVAL_NOT_CONFIRMED', 'certificate_remove');
      throw new CertificateError('CERTIFICATE_REMOVAL_NOT_CONFIRMED');
    }
    return store.transaction(ctx.scope, async (tx) => {
      // A conclusão leva o motivo da intenção (o pedido original; a nova chamada só conclui).
      const saved = await store.insertRemoval(tx, ctx.scope, {
        certificateId: current.row.id, establishmentId: establishment.id, reason: intent.reason, removedBy: ctx.actorId,
      });
      if (!saved) return { establishmentId: establishment.id, certificateId: current.row.id, removedAt: this.now().toISOString(), replayed: true };
      // Mesma transação da remoção: ou ficam os dois (remoção + evento fiscal + trilha), ou nenhum.
      await store.recordProviderCall(tx, ctx.scope, {
        actorId: ctx.actorId, requestId: ctx.requestId ?? null, providerId: gateway.providerId, reference, operation: 'certificate_remove',
        outcome: 'success', errorCode: null, occurredAt: this.now().toISOString(),
      });
      await ctx.audit({
        action: 'fiscal_setup.certificate.remove', resource: 'fiscal_certificates', recordId: current.row.id, scope: ctx.scope,
        summary: `Certificado A1 removido de ${establishment.name} (apagado do emissor fiscal; a emissão fica bloqueada até enviar outro).`,
        before: auditView(current.row), after: { removed: true, providerRemoved: true, reason: intent.reason, requestedBy: intent.requestedBy },
      }, store.auditTransaction(tx));
      return { establishmentId: establishment.id, certificateId: current.row.id, removedAt: saved.removedAt, replayed: false };
    });
  }

  async current(scope: CertificateScope, establishmentId: string): Promise<CertificateMetadata | null> {
    const row = await this.options.store.transaction(scope, (tx) => this.options.store.currentCertificate(tx, scope, establishmentId));
    return row ? toMetadata(row) : null;
  }

  /** Para a tela (fiscal_setup: ver): só metadados, dias até vencer, alertas e se o CSC está configurado. */
  async status(scope: CertificateScope, establishmentId: string): Promise<CertificateStatus> {
    const { store } = this.options;
    const establishment = await this.establishment(scope, establishmentId);
    return store.transaction(scope, async (tx) => {
      const row = await store.currentCertificate(tx, scope, establishment.id);
      const alerts: ExpiryAlertRow[] = row ? await store.listAlerts(tx, scope, row.id) : [];
      const secret = await store.findSecret(tx, scope, establishment.id, 'nfce_csc');
      const intent = row ? await store.findRemovalIntent(tx, scope, row.id) : null;
      const days = row ? daysUntil(row.notAfter, this.now()) : null;
      return {
        establishmentId: establishment.id,
        certificate: row ? toMetadata(row) : null,
        daysToExpire: days,
        expired: row ? Date.parse(row.notAfter) <= this.now().getTime() : false,
        expiryAlerts: alerts.map((alert) => ({ thresholdDays: alert.thresholdDays, notAfter: alert.notAfter, createdAt: alert.createdAt })),
        nfceCsc: secret ? { configured: true, cscId: secret.publicRef, updatedAt: secret.updatedAt, updatedBy: secret.updatedBy } : null,
        removal: intent ? { status: 'pendente', requestedAt: intent.requestedAt, requestedBy: intent.requestedBy } : null,
      };
    });
  }

  /* ----------------------------------------- CSC ---------------------------------------------- */

  async setNfceCsc(
    ctx: CertificateActorContext,
    input: { establishmentId: string; cscId: string; csc: string },
  ): Promise<{ configured: true; cscId: string; sentToProvider: boolean }> {
    if (typeof input.cscId !== 'string' || !CSC_ID.test(input.cscId.trim()) || typeof input.csc !== 'string' || !CSC_VALUE.test(input.csc.trim())) {
      throw new CertificateError('NFCE_CSC_INVALID');
    }
    const cscId = input.cscId.trim().padStart(6, '0');
    const csc = input.csc.trim();
    const { store } = this.options;
    const establishment = await this.establishment(ctx.scope, input.establishmentId);
    if (!establishment.active) throw new CertificateError('FISCAL_ESTABLISHMENT_INACTIVE');

    // Só escrita no emissor (ONB-073) antes de gravar: se o emissor recusar, nada muda no DZ23.
    const gateway = await this.options.providers(ctx.scope);
    let sentToProvider = false;
    if (gateway?.setNfceCsc) {
      try {
        await gateway.setNfceCsc({ establishmentId: establishment.id, cnpj: establishment.cnpj, uf: establishment.uf, cscId, csc });
      } catch (error) {
        throw sanitizedProviderError(error);
      }
      sentToProvider = true;
    }

    const id = deterministicUuid(SECRET_ID_INFO, [ctx.scope.tenantId, ctx.scope.companyId, establishment.id, 'nfce_csc']);
    const envelope = this.options.crypto.encryptCredentialSet({ cscId, csc }, { ...ctx.scope, providerId: NFCE_CSC_CRYPTO_PROVIDER, connectionId: id });
    const at = this.now().toISOString();
    await store.transaction(ctx.scope, async (tx) => {
      const before = await store.findSecret(tx, ctx.scope, establishment.id, 'nfce_csc');
      const saved = await store.upsertSecret(tx, ctx.scope, {
        id, establishmentId: establishment.id, kind: 'nfce_csc', publicRef: cscId, credentialEnvelope: envelope, keyId: envelope.keyId, at, actorId: ctx.actorId,
      });
      await ctx.audit({
        action: 'fiscal_setup.nfce_csc.set', resource: 'fiscal_establishment_secrets', recordId: saved.id, scope: ctx.scope,
        summary: `CSC da NFC-e ${before ? 'trocado' : 'configurado'} para ${establishment.name} (identificador ${cscId})`,
        ...(before ? { before: { establishmentId: establishment.id, cscId: before.publicRef } } : {}),
        after: { establishmentId: establishment.id, cscId, sentToProvider },
      }, store.auditTransaction(tx));
    });
    return { configured: true, cscId, sentToProvider };
  }

  /** Uso interno do backend (emissão de NFC-e): decifra o CSC. NUNCA exposto em rota. */
  async runtimeNfceCsc(scope: CertificateScope, establishmentId: string): Promise<{ cscId: string; csc: string } | null> {
    const row = await this.options.store.transaction(scope, (tx) => this.options.store.findSecret(tx, scope, establishmentId, 'nfce_csc'));
    if (!row) return null;
    const values = this.options.crypto.decryptCredentialSet(row.credentialEnvelope, { ...scope, providerId: NFCE_CSC_CRYPTO_PROVIDER, connectionId: row.id });
    if (typeof values.csc !== 'string' || typeof values.cscId !== 'string') return null;
    return { cscId: values.cscId, csc: values.csc };
  }

  /* ---------------------------------------- apoio --------------------------------------------- */

  private async establishment(scope: CertificateScope, id: string): Promise<CertificateEstablishmentRef> {
    const row = await this.options.store.transaction(scope, (tx) => this.options.store.findEstablishment(tx, scope, id));
    if (!row) throw new CertificateError('FISCAL_ESTABLISHMENT_NOT_FOUND');
    return row;
  }

  /** Falha do provedor em transação própria (só o código); se a gravação falhar, o erro original prevalece. */
  private async recordFailure(
    ctx: CertificateActorContext, providerId: FiscalProviderId, reference: string, errorCode: string,
    operation: 'certificate_upload' | 'certificate_remove' = 'certificate_upload',
  ): Promise<void> {
    const { store } = this.options;
    try {
      await store.transaction(ctx.scope, (tx) => store.recordProviderCall(tx, ctx.scope, {
        actorId: ctx.actorId, requestId: ctx.requestId ?? null, providerId, reference, operation, outcome: 'failure', errorCode,
        occurredAt: this.now().toISOString(),
      }));
    } catch {
      // Registro de falha é melhor esforço: não troca o erro que a pessoa precisa ver.
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * Vencimento (rotina certificados-vencendo)
 * ---------------------------------------------------------------------------------------------- */

export const CERTIFICATE_EXPIRY_ACTOR = 'system:certificados-vencendo';

/** O limiar mais urgente já alcançado (30, 15, 7 ou 1 dia); `null` longe do vencimento ou já vencido. */
export function expiryThresholdFor(notAfter: string, now: Date): CertificateExpiryThreshold | null {
  const remainingMs = Date.parse(notAfter) - now.getTime();
  if (remainingMs <= 0) return null;
  const days = Math.floor(remainingMs / DAY_MS);
  const reached = CERTIFICATE_EXPIRY_THRESHOLDS.filter((threshold) => days <= threshold);
  return reached.length > 0 ? reached[reached.length - 1]! : null;
}

/**
 * Uma rodada da empresa: para o certificado atual de cada estabelecimento, grava o alerta do limiar mais urgente já
 * alcançado se ele ainda não existe. Os limiares maiores que ficaram para trás (rotina parada) não são gravados.
 */
export async function scanCertificateExpiry<Tx>(store: CertificateStore<Tx>, scope: CertificateScope, now: Date): Promise<{ processed: number; created: number }> {
  return store.transaction(scope, async (tx) => {
    const certificates = await store.currentCertificates(tx, scope);
    let created = 0;
    for (const certificate of certificates) {
      const threshold = expiryThresholdFor(certificate.notAfter, now);
      if (threshold === null) continue;
      const alerts = await store.listAlerts(tx, scope, certificate.id);
      if (alerts.some((alert) => alert.thresholdDays <= threshold)) continue;
      if (await store.insertAlert(tx, scope, {
        certificateId: certificate.id, establishmentId: certificate.establishmentId, thresholdDays: threshold, notAfter: certificate.notAfter,
        createdAt: now.toISOString(), createdBy: CERTIFICATE_EXPIRY_ACTOR,
      })) created += 1;
    }
    return { processed: certificates.length, created };
  });
}
