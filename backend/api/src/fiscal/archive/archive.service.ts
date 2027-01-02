/**
 * F4-G1: arquivo fiscal imutável guardado pelo DZ23 (REQ-F4-015, REQ-F4-080).
 *
 * `store` (dentro da transação da empresa): confere o arquivo contra a nota ANTES de gravar qualquer coisa —
 *   - XML autorizado: modelo, chave (ou número + código de verificação na NFS-e municipal), CNPJ do emitente = o do
 *     estabelecimento, protocolo = o da nota e cStat de autorização do modelo (catálogo D1b), tpAmb coerente com o
 *     ambiente da nota, marca do simulador SÓ em nota de simulação (e obrigatória nela), emissor = o que emitiu;
 *   - XML de evento: o evento é desta nota (o banco confere de novo pela FK composta), chave, ambiente e simulador;
 *   - PDF: cabeçalho `%PDF-`, até 10 MiB, só de nota autorizada; o tipo (DANFE…DANFGas) vem do modelo;
 *   divergência → 422 FISCAL_XML_MISMATCH com os campos (nunca o conteúdo) e nada é gravado. Depois grava o objeto em
 *   `fiscal/<inquilino>/<empresa>/<AAAA-MM>/<chave-ou-id>-<tipo>[-<evento>]-<sha256[0..16]>.<ext>` (`putObject`) e a
 *   linha só-inserção; idempotente por (nota, tipo, evento, sha256): replay devolve a mesma linha sem regravar.
 *
 * Download pelo DZ23 (não pelo provedor): URL assinada curta (300 s padrão, até 900 s), recurso `fiscal` ver e
 * "só os seus" pelo dono da operação de origem; trilha `fiscal.file.*` na mesma transação.
 *
 * Guarda: classe `nota_fiscal` da matriz (versão gravada em cada linha). `fiscalFileRetention` lê o prazo da política
 * vigente; "a validar" (PEND-07/PEND-32) ou destino "a definir" → nunca expira. `documentRetentionGuard` é a porta que o
 * `DocumentService.deleteDocument` usa para recusar (409 DOCUMENT_UNDER_LEGAL_RETENTION) documento com o conteúdo de um
 * arquivo fiscal sob guarda. O expurgo da F3 não lê esta tabela, e o banco recusa apagar dela.
 *
 * Rotina `arquivo-fiscal-pendente` (`archivePending`): nota autorizada/cancelada sem XML guardado (e evento de
 * cancelamento registrado sem XML) → baixa do provedor que emitiu e guarda; tenta de novo a cada rodada e alerta no log
 * depois de 24 h. Nunca emite nem cancela (regra 6). Relógio injetado; nada de XML em log.
 */

import { createHash, randomUUID } from 'node:crypto';

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';
import { buildContentDisposition } from '../../storage/index.js';
import { FISCAL_PROVIDER_IDS } from '../providers/index.js';
import {
  DEFAULT_DOWNLOAD_TTL_SECONDS,
  FISCAL_FILE_KINDS,
  FiscalArchiveError,
  MAX_DOWNLOAD_TTL_SECONDS,
  MAX_FISCAL_PDF_BYTES,
  PDF_KIND_BY_TYPE,
} from './archive.types.js';
import { inspectFiscalXml, inspectVoidXml } from './xml-inspector.js';

import type { FiscalProviderResolver, FiscalScope, ResolvedFiscalProvider } from '../issuance/fiscal-document.types.js';
import type { DocumentKind } from '../providers/fiscal-provider.port.js';
import type { FiscalArchiveAttempt, FiscalArchiveBackend, FiscalPendingArchive } from './archive.repository.js';
import type {
  FiscalArchiveAuditEvent,
  FiscalArchiveContext,
  FiscalArchiveDocument,
  FiscalArchiveNumberVoid,
  FiscalArchiveStorage,
  FiscalFile,
  FiscalFileRow,
  FiscalFileStoreInput,
  FiscalFileStoreResult,
  FiscalReceivedArchivePort,
  FiscalRetentionPolicy,
} from './archive.types.js';
import type { FiscalXmlInspection, FiscalXmlKind } from './xml-inspector.js';

export interface FiscalArchiveLogger {
  error(payload: Record<string, unknown>, message: string): void;
  warn?(payload: Record<string, unknown>, message: string): void;
}

export interface FiscalArchiveServiceDeps<Tx = unknown> {
  backend: FiscalArchiveBackend<Tx>;
  storage: FiscalArchiveStorage;
  clock: { now(): Date };
  /** Roteador de provedores (D5): o provedor e o ambiente que EMITIRAM a nota. Sem ele, a rotina não tem com quem falar. */
  providers?: FiscalProviderResolver;
  /** F4-F1: documentos recebidos. Sem a porta, `xml_recebido` responde 409 FISCAL_RECEIVED_ARCHIVE_NOT_READY. */
  received?: FiscalReceivedArchivePort<Tx>;
  logger?: FiscalArchiveLogger;
}

export type FiscalArchiveSystemAudit = (scope: FiscalScope, event: FiscalArchiveAuditEvent, tx: unknown) => Promise<void>;
export type FiscalArchiveReport = { processed: number; failed: number; alerted: number };

/** Porta do `DocumentService.deleteDocument` (F4-G1). */
export interface DocumentRetentionGuardPort {
  isUnderLegalRetention(scope: FiscalScope, target: { objectKey: string; sha256: string }): Promise<boolean>;
}

const SYSTEM_ACTOR = 'sistema:arquivo-fiscal';
const AUTHORIZED_FAMILY: readonly string[] = ['autorizada', 'cancelamento_pendente', 'cancelada'];
const ALERT_AFTER_MS = 24 * 60 * 60 * 1000;
/**
 * FIX-DS-B (B-01): recuo entre tentativas do PDF e do XML da inutilização — 5 min, dobrando a cada falha, até 24 h; depois de
 * `ARCHIVE_MAX_ATTEMPTS` falhas a rotina desiste (`unavailable`) e alerta no log. Emissor que não oferece o arquivo: desiste na hora.
 */
const ARCHIVE_RETRY_BASE_MS = 5 * 60_000;
const ARCHIVE_RETRY_MAX_MS = 24 * 60 * 60 * 1000;
export const ARCHIVE_MAX_ATTEMPTS = 12;
/** cStat da inutilização homologada (MOC 7.0, item 5.3.5). */
const VOID_HOMOLOGATED_STATUS = '102';
const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;

/** Tipo que o inspetor deve achar para cada modelo da nota. */
const XML_KIND_BY_TYPE: Readonly<Record<DocumentKind, FiscalXmlKind>> = {
  nfe: 'nfe', nfce: 'nfce', nfse: 'nfse', nfse_nacional: 'nfse', cte: 'cte', cte_simplificado: 'cte', cteos: 'cteos', mdfe: 'mdfe', dce: 'dce',
  nfcom: 'nfcom', nfgas: 'nfgas',
};

const sha256Hex = (body: Uint8Array) => createHash('sha256').update(body).digest('hex');

/* ------------------------------------------------------------------------------------------------
 * Guarda legal (prazo da matriz; PEND-32 aberta → nunca expira)
 * ---------------------------------------------------------------------------------------------- */

export type FiscalRetentionReason = 'politica_a_validar' | 'destino_a_definir' | 'sem_regra' | 'prazo';

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/**
 * Primeiro dia em que o arquivo PODERIA sair da guarda pela política (nunca antes). `null` = não expira: política a
 * validar (PEND-07/PEND-32), destino "a definir"/"não apagar" ou regra que depende de vínculo.
 */
export function fiscalFileRetention(policy: FiscalRetentionPolicy, factDate: string): { purgeableFrom: string | null; reason: FiscalRetentionReason } {
  if (policy.aValidar) return { purgeableFrom: null, reason: 'politica_a_validar' };
  if (policy.afterPeriod === 'a_definir' || policy.afterPeriod === 'nao_apagar') return { purgeableFrom: null, reason: 'destino_a_definir' };
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(factDate) || policy.amount === null || policy.amount < 1) return { purgeableFrom: null, reason: 'sem_regra' };
  switch (policy.rule) {
    case 'fim_do_ano':
      return { purgeableFrom: `${Number(factDate.slice(0, 4)) + policy.amount + 1}-01-01`, reason: 'prazo' };
    case 'dias':
      return { purgeableFrom: addDays(factDate, policy.amount + 1), reason: 'prazo' };
    case 'meses': {
      const value = new Date(`${factDate}T00:00:00.000Z`);
      const day = value.getUTCDate();
      value.setUTCDate(1);
      value.setUTCMonth(value.getUTCMonth() + policy.amount);
      const last = new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth() + 1, 0)).getUTCDate();
      value.setUTCDate(Math.min(day, last));
      return { purgeableFrom: addDays(value.toISOString().slice(0, 10), 1), reason: 'prazo' };
    }
    default:
      return { purgeableFrom: null, reason: 'sem_regra' };
  }
}

/** Data de hoje em São Paulo (o prazo da matriz é por dia civil). */
function businessDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Código estável do erro (para a tentativa e o log; nunca a mensagem). */
function errorCodeOf(error: unknown): string | null {
  const code = (error as { code?: unknown })?.code;
  return typeof code === 'string' ? code : null;
}

/** Mês (AAAA-MM) do instante no fuso do estabelecimento (como o gatilho do banco carimba a competência). */
function monthIn(instant: string, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit' }).format(new Date(instant)).slice(0, 7);
}

/** FIX-DS-B (item 3): porta OPCIONAL do emissor (fora da porta v2): XML da inutilização homologada (a Focus tem). */
interface FiscalVoidXmlClient {
  downloadVoidXml?(ctx: ResolvedFiscalProvider['context'], req: { model: '55' | '65'; series: string; from: number; to: number }): Promise<Uint8Array>;
}
/* ------------------------------------------------------------------------------------------------
 * Conferência do arquivo contra a nota
 * ---------------------------------------------------------------------------------------------- */

type MismatchField = 'origem' | 'modelo' | 'chave' | 'emitente' | 'protocolo' | 'status' | 'ambiente' | 'simulador' | 'faixa';

function environmentFields(document: FiscalArchiveDocument, inspection: FiscalXmlInspection): MismatchField[] {
  const fields: MismatchField[] = [];
  const expectedTpAmb = document.environment === 'producao' ? '1' : '2';
  if (inspection.environment !== expectedTpAmb) fields.push('ambiente');
  if (inspection.simulated !== (document.environment === 'simulacao')) fields.push('simulador');
  return fields;
}

function authorizedXmlFields(document: FiscalArchiveDocument, cnpj: string | null, inspection: FiscalXmlInspection): MismatchField[] {
  const fields: MismatchField[] = [];
  const info = FISCAL_MODEL_INFO[document.type];
  if (inspection.kind !== XML_KIND_BY_TYPE[document.type]) fields.push('modelo');
  if (document.accessKey !== null) {
    if (inspection.accessKey !== document.accessKey) fields.push('chave');
  } else if (inspection.number === null || inspection.number !== document.number
    || (document.verificationCode !== null && inspection.verificationCode !== null && inspection.verificationCode !== document.verificationCode)) {
    fields.push('chave');
  }
  if (cnpj === null || inspection.emitterCnpj !== cnpj) fields.push('emitente');
  if (info.proof === 'chave44_protocolo15' || info.proof === 'chave44_protocolo16') {
    if (inspection.protocol === null || inspection.protocol !== document.protocol) fields.push('protocolo');
    if (inspection.statusCode === null || !info.authorizedStatusCodes.includes(inspection.statusCode)) fields.push('status');
  }
  return [...fields, ...environmentFields(document, inspection)];
}

function eventXmlFields(document: FiscalArchiveDocument, cnpj: string | null, inspection: FiscalXmlInspection): MismatchField[] {
  const fields: MismatchField[] = [];
  if (inspection.kind !== 'evento') fields.push('modelo');
  if (document.accessKey !== null && inspection.accessKey !== document.accessKey) fields.push('chave');
  if (inspection.emitterCnpj !== null && inspection.emitterCnpj !== cnpj) fields.push('emitente');
  if (inspection.protocol === null) fields.push('protocolo');
  return [...fields, ...environmentFields(document, inspection)];
}

function assertPdf(body: Uint8Array): void {
  if (body.byteLength < 8 || body.byteLength > MAX_FISCAL_PDF_BYTES || Buffer.from(body.subarray(0, 5)).toString('latin1') !== '%PDF-') {
    throw new FiscalArchiveError('FISCAL_PDF_INVALID');
  }
}

/* ------------------------------------------------------------------------------------------------
 * Serviço
 * ---------------------------------------------------------------------------------------------- */

export function toFiscalFileView(row: FiscalFileRow): FiscalFile {
  const { tenantId: _tenant, companyId: _company, objectKey: _key, originOwnerId: _owner, numberVoidId: _void, ...view } = row;
  return view;
}

type PendingObject = { key: string; contentType: string; log: Record<string, string> };

/** O arquivo passou na conferência e falta subir: a transação é desfeita (nada foi gravado) e `storeNow` continua. */
class UploadFirst extends Error {
  constructor(readonly object: PendingObject) { super('FISCAL_ARCHIVE_UPLOAD_FIRST'); }
}

export class FiscalArchiveService<Tx = unknown> {
  constructor(private readonly deps: FiscalArchiveServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  /** Confere e registra um arquivo da nota (a trilha vai junto). `uploaded`: o objeto que já está no armazenamento. */
  private async store(tx: Tx, ctx: FiscalArchiveContext, input: FiscalFileStoreInput, uploaded: string | null): Promise<FiscalFileStoreResult> {
    if (!(FISCAL_FILE_KINDS as readonly string[]).includes(input.kind)) throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'tipo' });
    if (input.kind === 'xml_recebido') return this.storeReceived(tx, ctx, input, uploaded);
    if (input.kind === 'xml_inutilizacao') return this.storeVoid(tx, ctx, input, uploaded);
    if (input.numberVoidId !== undefined) throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'alvo' });
    if (!(input.body instanceof Uint8Array)) throw new FiscalArchiveError('FISCAL_XML_INVALID', { reason: 'corpo' });
    if (typeof input.documentId !== 'string') throw new FiscalArchiveError('FISCAL_DOCUMENT_NOT_FOUND');
    const document = await this.repository.findDocument(tx, ctx, input.documentId, ctx.ownOnly ? ctx.actorId : undefined);
    if (!document) throw new FiscalArchiveError('FISCAL_DOCUMENT_NOT_FOUND');

    let eventId: string | null = null;
    if (input.kind === 'xml_evento') {
      const event = typeof input.eventId === 'string' ? await this.repository.findEvent(tx, ctx, document.id, input.eventId) : null;
      if (!event) throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'evento' });
      eventId = event.id;
    } else if (input.eventId !== undefined) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'evento' });
    }
    if (input.kind !== 'xml_evento' && !AUTHORIZED_FAMILY.includes(document.status)) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'nota_nao_autorizada', status: document.status });
    }

    const fields: MismatchField[] = [];
    if (!(FISCAL_PROVIDER_IDS as readonly string[]).includes(input.source) ||input.source !== document.providerId) fields.push('origem');
    if (input.kind === 'pdf') {
      assertPdf(input.body);
    } else {
      const inspection = inspectFiscalXml(input.body);
      const cnpj = await this.repository.establishmentCnpj(tx, ctx, document.establishmentId);
      fields.push(...(input.kind === 'xml_evento' ? eventXmlFields(document, cnpj, inspection) : authorizedXmlFields(document, cnpj, inspection)));
    }
    if (fields.length > 0) throw new FiscalArchiveError('FISCAL_XML_MISMATCH', { fields });

    const sha256 = sha256Hex(input.body);
    const key = { documentId: document.id, kind: input.kind, eventId, sha256 };
    const existing = await this.repository.findStored(tx, ctx, key);
    if (existing) return { fileId: existing.id, sha256, replay: true };

    const xml = input.kind !== 'pdf';
    const competence = document.factDate.slice(0, 7);
    if (!SEGMENT.test(ctx.tenantId) || !SEGMENT.test(ctx.companyId) || !/^\d{4}-\d{2}$/u.test(competence)) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'escopo' });
    }
    const base = document.accessKey ?? document.id;
    const objectKey = `fiscal/${ctx.tenantId}/${ctx.companyId}/${competence}/${base}-${input.kind}${eventId ? `-${eventId}` : ''}-${sha256.slice(0, 16)}.${xml ? 'xml' : 'pdf'}`;
    if (uploaded !== objectKey) throw new UploadFirst({ key: objectKey, contentType: xml ? 'application/xml' : 'application/pdf', log: { documentId: document.id, kind: input.kind } });

    const policy = await this.repository.currentPolicy(tx);
    const row: FiscalFileRow = {
      id: randomUUID(), tenantId: ctx.tenantId, companyId: ctx.companyId, documentId: document.id, receivedId: null, eventId, kind: input.kind,
      pdfKind: input.kind === 'pdf' ? PDF_KIND_BY_TYPE[document.type] : null, sha256, sizeBytes: input.body.byteLength,
      contentType: xml ? 'application/xml' : 'application/pdf', source: document.providerId, environment: document.environment,
      establishmentId: document.establishmentId, competence, accessKey: document.accessKey, origin: { ...document.origin },
      retentionClass: 'nota_fiscal', retentionPolicyVersion: policy.version, objectKey, createdBy: ctx.actorId,
      createdAt: this.deps.clock.now().toISOString(), originOwnerId: document.originOwnerId,
    };
    if (!(await this.repository.insertFile(tx, row))) {
      const concurrent = await this.repository.findStored(tx, ctx, key);
      if (concurrent) return { fileId: concurrent.id, sha256, replay: true };
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'conflito' });
    }
    await ctx.audit({
      action: 'fiscal.file.stored', resource: 'fiscal_document', recordId: document.id,
      summary: `Arquivo fiscal guardado (${input.kind}${row.pdfKind ? `, ${row.pdfKind}` : ''}).`,
      after: { fileId: row.id, kind: row.kind, pdfKind: row.pdfKind, eventId, sha256, sizeBytes: row.sizeBytes, source: row.source },
    }, tx);
    return { fileId: row.id, sha256, replay: false };
  }

  /**
   * Confere, guarda no armazenamento e registra. O armazenamento é um terceiro: a conferência termina a transação dela, o objeto sobe fora de
   * qualquer uma, e o registro confere tudo de novo antes de gravar. O caminho do objeto sai do conteúdo: subir duas vezes dá no mesmo.
   */
  async storeNow(ctx: FiscalArchiveContext, input: FiscalFileStoreInput): Promise<FiscalFileStoreResult> {
    let uploaded: string | null = null;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.deps.backend.transaction(ctx, (tx) => this.store(tx, ctx, input, uploaded));
      } catch (error) {
        // Uma segunda volta só se a nota mudou de competência no meio; mais do que isso não é normal.
        if (!(error instanceof UploadFirst) || attempt >= 2) throw error;
        await this.upload(error.object, input.body);
        uploaded = error.object.key;
      }
    }
  }

  private async upload(object: PendingObject, body: Uint8Array): Promise<void> {
    try {
      await this.deps.storage.putObject({ key: object.key, body: Buffer.from(body), contentType: object.contentType });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.archive.storage_failed', ...object.log, code: (error as { code?: string }).code ?? null },
        'o armazenamento não gravou o arquivo fiscal');
      throw new FiscalArchiveError('FISCAL_ARCHIVE_STORAGE_UNAVAILABLE');
    }
  }

  /**
   * F4-F1: XML completo de nota RECEBIDA (distribuição DF-e). Confere antes de gravar: emissor = o da captura, modelo,
   * chave = a do recebido, CNPJ do emitente = o informado na distribuição (quando o XML traz), tpAmb coerente com o
   * ambiente da captura e marca do simulador SÓ (e sempre) em simulação. Divergência → 422 FISCAL_XML_MISMATCH e nada
   * é gravado. Idempotente por (recebido, tipo, sha256). O banco carimba de novo pelo recebido.
   */
  private async storeReceived(tx: Tx, ctx: FiscalArchiveContext, input: FiscalFileStoreInput, uploaded: string | null): Promise<FiscalFileStoreResult> {
    const port = this.deps.received;
    if (!port) throw new FiscalArchiveError('FISCAL_RECEIVED_ARCHIVE_NOT_READY');
    if (input.documentId !== undefined || input.eventId !== undefined) throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'alvo' });
    if (!(input.body instanceof Uint8Array)) throw new FiscalArchiveError('FISCAL_XML_INVALID', { reason: 'corpo' });
    const received = typeof input.receivedId === 'string' ? await port.findReceived(tx, ctx, input.receivedId) : null;
    if (!received) throw new FiscalArchiveError('FISCAL_DOCUMENT_NOT_FOUND', { reason: 'recebido' });

    const inspection = inspectFiscalXml(input.body);
    const fields: MismatchField[] = [];
    if (input.source !== received.providerId) fields.push('origem');
    const expectedKind: FiscalXmlKind = received.model === 'nfse_nacional' ? 'nfse' : received.model;
    if (inspection.kind !== expectedKind) fields.push('modelo');
    if (inspection.accessKey !== received.accessKey) fields.push('chave');
    if (inspection.emitterCnpj !== null && inspection.emitterCnpj !== received.issuerCnpj) fields.push('emitente');
    const expectedTpAmb = received.environment === 'producao' ? '1' : '2';
    if (inspection.environment !== expectedTpAmb) fields.push('ambiente');
    if (inspection.simulated !== (received.environment === 'simulacao')) fields.push('simulador');
    if (fields.length > 0) throw new FiscalArchiveError('FISCAL_XML_MISMATCH', { fields });

    const sha256 = sha256Hex(input.body);
    const existing = await port.findStoredReceived(tx, ctx, { receivedId: received.id, sha256 });
    if (existing) return { fileId: existing.id, sha256, replay: true };
    if (!SEGMENT.test(ctx.tenantId) || !SEGMENT.test(ctx.companyId) || !/^\d{4}-\d{2}$/u.test(received.competence)) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'escopo' });
    }
    const objectKey = `fiscal/${ctx.tenantId}/${ctx.companyId}/${received.competence}/${received.accessKey}-xml_recebido-${sha256.slice(0, 16)}.xml`;
    if (uploaded !== objectKey) throw new UploadFirst({ key: objectKey, contentType: 'application/xml', log: { receivedId: received.id, kind: input.kind } });
    const policy = await this.repository.currentPolicy(tx);
    const row: FiscalFileRow = {
      id: randomUUID(), tenantId: ctx.tenantId, companyId: ctx.companyId, documentId: null, receivedId: received.id, eventId: null, kind: 'xml_recebido',
      pdfKind: null, sha256, sizeBytes: input.body.byteLength, contentType: 'application/xml', source: received.providerId, environment: received.environment,
      establishmentId: received.establishmentId, competence: received.competence, accessKey: received.accessKey, origin: null,
      retentionClass: 'nota_fiscal', retentionPolicyVersion: policy.version, objectKey, createdBy: ctx.actorId,
      createdAt: this.deps.clock.now().toISOString(), originOwnerId: null,
    };
    if (!(await this.repository.insertFile(tx, row))) {
      const concurrent = await port.findStoredReceived(tx, ctx, { receivedId: received.id, sha256 });
      if (concurrent) return { fileId: concurrent.id, sha256, replay: true };
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'conflito' });
    }
    await ctx.audit({
      action: 'fiscal.file.stored', resource: 'fiscal_received', recordId: received.id,
      summary: 'XML completo de nota recebida guardado.',
      after: { fileId: row.id, kind: row.kind, receivedId: received.id, sha256, sizeBytes: row.sizeBytes, source: row.source },
    }, tx);
    return { fileId: row.id, sha256, replay: false };
  }

  /**
   * FIX-DS-B (item 3): XML da inutilização HOMOLOGADA (retInutNFe/procInutNFe), no mesmo padrão dos XML de evento. Confere antes
   * de gravar: emissor = o que recebeu a inutilização, raiz de retorno da inutilização, cStat 102, protocolo = o da inutilização,
   * modelo, série e faixa (quando o XML traz), CNPJ do estabelecimento (quando traz), tpAmb coerente com o ambiente e a marca do
   * simulador SÓ (e sempre) em simulação. Divergência → 422 FISCAL_XML_MISMATCH e nada é gravado. Idempotente por
   * (inutilização, sha256). Competência = mês do registro no fuso do estabelecimento (o banco carimba de novo).
   */
  private async storeVoid(tx: Tx, ctx: FiscalArchiveContext, input: FiscalFileStoreInput, uploaded: string | null): Promise<FiscalFileStoreResult> {
    if (input.documentId !== undefined || input.receivedId !== undefined || input.eventId !== undefined) throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'alvo' });
    if (!(input.body instanceof Uint8Array)) throw new FiscalArchiveError('FISCAL_XML_INVALID', { reason: 'corpo' });
    const numberVoid = typeof input.numberVoidId === 'string' ? await this.repository.findNumberVoid(tx, ctx, input.numberVoidId) : null;
    if (!numberVoid) throw new FiscalArchiveError('FISCAL_DOCUMENT_NOT_FOUND', { reason: 'inutilizacao' });
    if (numberVoid.state !== 'homologada' || numberVoid.registeredAt === null) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'inutilizacao_nao_homologada', status: numberVoid.state });
    }
    const inspection = inspectVoidXml(input.body);
    const fields: MismatchField[] = [];
    if (input.source !== numberVoid.providerId) fields.push('origem');
    if (!inspection.isVoid || (inspection.model !== null && inspection.model !== numberVoid.model)) fields.push('modelo');
    if (inspection.protocol === null || inspection.protocol !== numberVoid.protocol) fields.push('protocolo');
    if (inspection.statusCode !== VOID_HOMOLOGATED_STATUS) fields.push('status');
    if ((inspection.series !== null && inspection.series !== numberVoid.series) || (inspection.from !== null && inspection.from !== numberVoid.from)
      || (inspection.to !== null && inspection.to !== numberVoid.to)) fields.push('faixa');
    if (inspection.emitterCnpj !== null && inspection.emitterCnpj !== await this.repository.establishmentCnpj(tx, ctx, numberVoid.establishmentId)) fields.push('emitente');
    if (inspection.environment !== (numberVoid.environment === 'producao' ? '1' : '2')) fields.push('ambiente');
    if (inspection.simulated !== (numberVoid.environment === 'simulacao')) fields.push('simulador');
    if (fields.length > 0) throw new FiscalArchiveError('FISCAL_XML_MISMATCH', { fields });

    const sha256 = sha256Hex(input.body);
    const existing = await this.repository.findStoredVoid(tx, ctx, { numberVoidId: numberVoid.id, sha256 });
    if (existing) return { fileId: existing.id, sha256, replay: true };
    const competence = monthIn(numberVoid.registeredAt, numberVoid.timeZone);
    if (!SEGMENT.test(ctx.tenantId) || !SEGMENT.test(ctx.companyId) || !/^\d{4}-\d{2}$/u.test(competence)) {
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'escopo' });
    }
    const name = `inut-${numberVoid.model}-${numberVoid.series}-${numberVoid.from}-${numberVoid.to}`;
    const objectKey = `fiscal/${ctx.tenantId}/${ctx.companyId}/${competence}/${name}-xml_inutilizacao-${sha256.slice(0, 16)}.xml`;
    if (uploaded !== objectKey) throw new UploadFirst({ key: objectKey, contentType: 'application/xml', log: { numberVoidId: numberVoid.id, kind: input.kind } });
    const policy = await this.repository.currentPolicy(tx);
    const row: FiscalFileRow = {
      id: randomUUID(), tenantId: ctx.tenantId, companyId: ctx.companyId, documentId: null, receivedId: null, numberVoidId: numberVoid.id, eventId: null,
      kind: 'xml_inutilizacao', pdfKind: null, sha256, sizeBytes: input.body.byteLength, contentType: 'application/xml', source: numberVoid.providerId,
      environment: numberVoid.environment, establishmentId: numberVoid.establishmentId, competence, accessKey: null, origin: null, retentionClass: 'nota_fiscal',
      retentionPolicyVersion: policy.version, objectKey, createdBy: ctx.actorId, createdAt: this.deps.clock.now().toISOString(), originOwnerId: null,
    };
    if (!(await this.repository.insertFile(tx, row))) {
      const concurrent = await this.repository.findStoredVoid(tx, ctx, { numberVoidId: numberVoid.id, sha256 });
      if (concurrent) return { fileId: concurrent.id, sha256, replay: true };
      throw new FiscalArchiveError('FISCAL_FILE_NOT_ALLOWED', { reason: 'conflito' });
    }
    await ctx.audit({
      action: 'fiscal.file.stored', resource: 'fiscal_number_void', recordId: numberVoid.id,
      summary: `XML da inutilização da série ${numberVoid.series}, números ${numberVoid.from} a ${numberVoid.to}, guardado.`,
      after: { fileId: row.id, kind: row.kind, numberVoidId: numberVoid.id, sha256, sizeBytes: row.sizeBytes, source: row.source },
    }, tx);
    return { fileId: row.id, sha256, replay: false };
  }

  /** Arquivos guardados da nota (metadados; nunca o conteúdo nem o caminho do objeto). */
  async listFiles(ctx: FiscalArchiveContext, documentId: string): Promise<FiscalFile[]> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const document = await this.repository.findDocument(tx, ctx, documentId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!document) throw new FiscalArchiveError('FISCAL_DOCUMENT_NOT_FOUND');
      return (await this.repository.listFiles(tx, ctx, document.id)).map(toFiscalFileView);
    });
  }

  /** URL assinada curta do arquivo guardado pelo DZ23 (`fiscal` ver; 300 s padrão, até 900 s). */
  async downloadUrl(ctx: FiscalArchiveContext, input: { fileId: string; ttlSeconds?: number }): Promise<{ url: string; expiresInSeconds: number; file: FiscalFile }> {
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_DOWNLOAD_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_DOWNLOAD_TTL_SECONDS) throw new FiscalArchiveError('FISCAL_DOWNLOAD_TTL_INVALID');
    return this.deps.backend.transaction(ctx, async (tx) => {
      const file = await this.repository.getFile(tx, ctx, input.fileId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!file) throw new FiscalArchiveError('FISCAL_FILE_NOT_FOUND');
      const extension = file.contentType === 'application/pdf' ? 'pdf' : 'xml';
      const filename = `${file.accessKey ?? file.documentId ?? file.id}-${file.kind}${file.eventId ? `-${file.eventId}` : ''}.${extension}`;
      let url: string;
      try {
        url = await this.deps.storage.createSignedDownloadUrl({
          key: file.objectKey, ttlSeconds, contentType: file.contentType, contentDisposition: buildContentDisposition(filename, 'attachment'),
        });
      } catch {
        throw new FiscalArchiveError('FISCAL_ARCHIVE_STORAGE_UNAVAILABLE');
      }
      await ctx.audit({
        action: 'fiscal.file.download_url', resource: 'fiscal_document', recordId: file.documentId ?? file.id,
        summary: `Link de download do arquivo fiscal (${file.kind}) por ${ttlSeconds} s.`, after: { fileId: file.id, kind: file.kind, ttlSeconds },
      }, tx);
      return { url, expiresInSeconds: ttlSeconds, file: toFiscalFileView(file) };
    });
  }

  /* ------------------------------------------------ provedor ------------------------------------------------ */

  /**
   * Baixa do provedor que emitiu (ou que recebeu a inutilização) e guarda o que falta: XML autorizado (+ PDF), XML do evento,
   * PDF (FIX-DS-B, B-01) ou XML da inutilização (FIX-DS-B, item 3). Lança se o arquivo falhar; o PDF e o XML da inutilização
   * gravam a tentativa (recuo e desistência) antes de lançar.
   */
  private async archiveItem(ctx: FiscalArchiveContext, item: FiscalPendingArchive): Promise<void> {
    const providers = this.deps.providers;
    if (!providers) throw new FiscalArchiveError('FISCAL_ARCHIVE_PROVIDER_UNAVAILABLE');
    if (item.missing === 'xml_inutilizacao') return this.archiveVoidItem(ctx, item.numberVoid, item.attempts);
    const { document } = item;
    const resolved = await providers.forDocument(ctx, { providerId: document.providerId, environment: document.environment, establishmentId: document.establishmentId, type: document.type });
    if (item.missing === 'xml_evento') {
      const body = await resolved.client.downloadXml(resolved.context, { type: document.type, reference: document.reference, event: { kind: item.event.kind, sequence: item.event.sequence } });
      await this.storeNow(ctx, { documentId: document.id, kind: 'xml_evento', eventId: item.event.id, body, source: resolved.providerId });
      return;
    }
    if (item.missing === 'pdf') {
      await this.archivePdf(ctx, resolved, document, item.attempts, true);
      return;
    }
    const body = await resolved.client.downloadXml(resolved.context, { type: document.type, reference: document.reference });
    await this.storeNow(ctx, { documentId: document.id, kind: 'xml_autorizado', body, source: resolved.providerId });
    // O XML autorizado é a prova; o PDF é a representação: falha dele não desfaz a guarda do XML (a rotina repesca com recuo).
    await this.archivePdf(ctx, resolved, document, 0, false);
  }

  /**
   * FIX-DS-B (B-01): PDF da nota. Modelo em que o emissor não oferece PDF (`capabilities().byModel[tipo].pdf`, ou a recusa
   * FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE, como o DANFSE e o DANFCE em HTML da Focus) → desiste na hora, sem erro. Outra falha →
   * próxima tentativa com recuo; depois de ARCHIVE_MAX_ATTEMPTS, desiste e alerta. `rethrow` = a falha conta na rodada.
   */
  private async archivePdf(ctx: FiscalArchiveContext, resolved: ResolvedFiscalProvider, document: FiscalArchiveDocument, attempts: number, rethrow: boolean): Promise<void> {
    const target = { documentId: document.id };
    if (resolved.client.capabilities().byModel[document.type]?.pdf !== true) {
      await this.recordAttempt(ctx, target, 'pdf', attempts, 'FISCAL_PDF_NOT_OFFERED', true);
      return;
    }
    try {
      const pdf = await resolved.client.downloadPdf(resolved.context, { type: document.type, reference: document.reference });
      await this.storeNow(ctx, { documentId: document.id, kind: 'pdf', body: pdf, source: resolved.providerId });
    } catch (error) {
      const code = errorCodeOf(error);
      const unavailable = code === 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE';
      await this.recordAttempt(ctx, target, 'pdf', attempts + 1, code, unavailable);
      this.deps.logger?.error({ event: 'fiscal.archive.pdf_failed', documentId: document.id, attempts: attempts + 1, code }, 'a representação em PDF não foi guardada');
      if (rethrow && !unavailable) throw error;
    }
  }

  /** FIX-DS-B (item 3): XML da inutilização homologada, do emissor que a recebeu (só onde ele oferece o XML). */
  private async archiveVoidItem(ctx: FiscalArchiveContext, numberVoid: FiscalArchiveNumberVoid, attempts: number): Promise<void> {
    const providers = this.deps.providers;
    if (!providers) throw new FiscalArchiveError('FISCAL_ARCHIVE_PROVIDER_UNAVAILABLE');
    const target = { numberVoidId: numberVoid.id };
    const resolved = await providers.forDocument(ctx, {
      providerId: numberVoid.providerId, environment: numberVoid.environment, establishmentId: numberVoid.establishmentId, type: numberVoid.model === '65' ? 'nfce' : 'nfe',
    });
    const client = resolved.client as unknown as FiscalVoidXmlClient;
    if (typeof client.downloadVoidXml !== 'function') {
      await this.recordAttempt(ctx, target, 'xml_inutilizacao', attempts, 'FISCAL_VOID_XML_NOT_OFFERED', true);
      return;
    }
    try {
      const body = await client.downloadVoidXml(resolved.context, { model: numberVoid.model, series: numberVoid.series, from: numberVoid.from, to: numberVoid.to });
      await this.storeNow(ctx, { numberVoidId: numberVoid.id, kind: 'xml_inutilizacao', body, source: resolved.providerId });
    } catch (error) {
      const code = errorCodeOf(error);
      await this.recordAttempt(ctx, target, 'xml_inutilizacao', attempts + 1, code, code === 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
      throw error;
    }
  }

  /** Grava a tentativa (recuo de 5 min dobrando até 24 h; desiste depois de ARCHIVE_MAX_ATTEMPTS). */
  private async recordAttempt(ctx: FiscalArchiveContext, target: FiscalArchiveAttempt['target'], fileKind: FiscalArchiveAttempt['fileKind'], attempts: number,
    code: string | null, unavailable: boolean): Promise<void> {
    const now = this.deps.clock.now();
    const givenUp = unavailable || attempts >= ARCHIVE_MAX_ATTEMPTS;
    const delay = Math.min(ARCHIVE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), ARCHIVE_RETRY_MAX_MS);
    const errorCode = code !== null && /^[A-Z0-9_]{1,80}$/u.test(code) ? code : 'FISCAL_ARCHIVE_FAILED';
    await this.deps.backend.transaction(ctx, (tx) => this.repository.recordAttempt(tx, ctx, {
      target, fileKind, attempts, nextAttemptAt: new Date(now.getTime() + delay).toISOString(), unavailable: givenUp, errorCode, at: now.toISOString(),
    }));
    if (givenUp && !unavailable) {
      this.deps.logger?.warn?.({ event: 'fiscal.archive.gave_up', ...target, fileKind, attempts, code: errorCode },
        'o arquivo fiscal não foi obtido do emissor depois de várias tentativas; a rotina desistiu (confira a conexão com o emissor)');
    }
  }

  /**
   * Gancho "depois de autorizar, arquivar" (junção com a D4/E1): guarda o que faltar desta nota. Nunca lança — a rotina
   * `arquivo-fiscal-pendente` tenta de novo se falhar.
   */
  async archiveAfterTransition(scope: FiscalScope, documentId: string, options: { audit: FiscalArchiveSystemAudit }): Promise<boolean> {
    const ctx = this.systemContext(scope, options.audit);
    try {
      const now = this.deps.clock.now().toISOString();
      const items = (await this.deps.backend.transaction(scope, (tx) => this.repository.pending(tx, scope, 200, now)))
        .filter((item) => 'document' in item && item.document.id === documentId);
      for (const item of items) await this.archiveItem(ctx, item);
      return true;
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.archive.after_transition_failed', documentId, code: (error as { code?: string }).code ?? null },
        'arquivo fiscal não guardado agora; a rotina tenta de novo');
      return false;
    }
  }

  /**
   * FIX-DS-B (item 3): gancho "depois de homologar a inutilização, arquivar" (porta `NumberVoidArchivePort` da E3). Nunca lança —
   * a rotina `arquivo-fiscal-pendente` tenta de novo se falhar.
   */
  async archiveVoid(scope: FiscalScope, numberVoidId: string, options: { audit: FiscalArchiveSystemAudit }): Promise<boolean> {
    const ctx = this.systemContext(scope, options.audit);
    try {
      const numberVoid = await this.deps.backend.transaction(scope, (tx) => this.repository.findNumberVoid(tx, scope, numberVoidId));
      if (!numberVoid || numberVoid.state !== 'homologada') return false;
      await this.archiveVoidItem(ctx, numberVoid, 0);
      return true;
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.archive.void_failed', numberVoidId, code: (error as { code?: string }).code ?? null },
        'XML da inutilização não guardado agora; a rotina tenta de novo');
      return false;
    }
  }

  /** Rotina `arquivo-fiscal-pendente`: uma tentativa por item; alerta no log depois de 24 h sem o arquivo. */
  async archivePending(scope: FiscalScope, options: { audit: FiscalArchiveSystemAudit; limit?: number }): Promise<FiscalArchiveReport> {
    const report: FiscalArchiveReport = { processed: 0, failed: 0, alerted: 0 };
    if (!this.deps.providers) return report;
    const ctx = this.systemContext(scope, options.audit);
    const nowDate = this.deps.clock.now();
    const pending = await this.deps.backend.transaction(scope, (tx) => this.repository.pending(tx, scope, options.limit ?? 25, nowDate.toISOString()));
    const now = nowDate.getTime();
    for (const item of pending) {
      try {
        await this.archiveItem(ctx, item);
        report.processed += 1;
      } catch (error) {
        report.failed += 1;
        const code = (error as { code?: string }).code ?? null;
        const ids = 'document' in item ? { documentId: item.document.id } : { numberVoidId: item.numberVoid.id };
        this.deps.logger?.error({ event: 'fiscal.archive.failed', ...ids, missing: item.missing, code }, 'arquivo fiscal não guardado nesta rodada');
        const since = Date.parse('document' in item ? item.document.authorizedAt ?? item.document.updatedAt : item.numberVoid.registeredAt ?? '');
        if (Number.isFinite(since) && now - since >= ALERT_AFTER_MS) {
          report.alerted += 1;
          this.deps.logger?.warn?.({ event: 'fiscal.archive.missing_after_24h', ...ids, missing: item.missing, code },
            'arquivo fiscal sem guardar há mais de 24 h; confira a conexão com o emissor');
        }
      }
    }
    return report;
  }
  private systemContext(scope: FiscalScope, audit: FiscalArchiveSystemAudit): FiscalArchiveContext {
    return { ...scope, actorId: SYSTEM_ACTOR, actorKind: 'sistema', ownOnly: false, audit: (event, tx) => audit(scope, event, tx) };
  }

  /* ------------------------------------------------ guarda ------------------------------------------------ */

  /** Porta do `DocumentService.deleteDocument`: o objeto ou o conteúdo é de um arquivo fiscal ainda sob guarda? */
  documentRetentionGuard(): DocumentRetentionGuardPort {
    return {
      isUnderLegalRetention: async (scope, target) => this.deps.backend.transaction(scope, async (tx) => {
        const facts = await this.repository.retentionFacts(tx, scope, target);
        if (facts.length === 0) return false;
        const policy = await this.repository.currentPolicy(tx);
        const today = businessDate(this.deps.clock.now());
        return facts.some((fact) => {
          const { purgeableFrom } = fiscalFileRetention(policy, fact);
          return purgeableFrom === null || today < purgeableFrom;
        });
      }),
    };
  }
}
