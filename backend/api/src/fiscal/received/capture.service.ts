/**
 * F4-F1: captura das notas recebidas (distribuição DF-e pelo `open_notas_br`) com cursor por estabelecimento.
 *
 * `capture(ctx, establishmentId)`:
 *   1. lê o estabelecimento (RLS da empresa) e o cursor dele; se a fonte disse "não há mais documento" há menos de 1 hora
 *      (NT 2015.002 v1.03 §3.5), recusa com 429 FISCAL_RECEIVED_TOO_SOON e o tempo de espera — nada é consultado;
 *   2. resolve o emissor das recebidas (sempre o `open_notas_br`, DEC-69); desligado → 503 e o código fica no cursor, com
 *      a hora da consulta e a próxima permitida com recuo (5 min, dobrando a cada erro seguido, até 1 h);
 *   3. tenta de novo o XML completo que ficou para trás;
 *   4. pagina pelo cursor: cada página é UMA transação — grava os itens (sem duplicar: chave única por empresa) e SÓ
 *      DEPOIS avança o cursor (e só se ninguém andou antes), com a trilha `fiscal_received.captured` da página na mesma
 *      transação; falha ao gravar → o cursor fica onde estava;
 *   5. filial: só entra o item cujo DESTINATÁRIO é o CNPJ do estabelecimento (o `open_notas_br` ainda não filtra,
 *      ONB-220); sem destinatário, só quando a empresa tem um estabelecimento; os demais são contados e ignorados;
 *   6. XML completo já disponível → arquivo fiscal da G1 (`xml_recebido`, sha256); falha não perde a nota;
 *   7. fim da fila (sem próxima página) → próxima consulta em 1 hora; sobrou página → a próxima rodada continua já.
 * Nenhuma manifestação (PEND-34: ciência automática desligada; manifestar é a F2, com pessoa e confirmação).
 * Relógio injetado; nada de XML, nome ou valor em log (só ids, códigos e contagens).
 */

import { randomUUID } from 'node:crypto';

import { issuedMonthOfAccessKey } from '../../../../shared/src/acquisition-reform.js';
import { businessDateOf } from '../../../../shared/src/business-date.js';
import { buildContentDisposition } from '../../storage/index.js';
import { conclusiveDueDate } from './manifestation-rules.js';
import { toReceivedView } from './received.repository.js';
import { readNoteAmountDue, readReceivedReformTaxes } from './reform-xml.js';
import {
  FiscalReceivedError,
  RECEIVED_LIST_MAX_LIMIT,
  RECEIVED_MAX_PAGES_PER_RUN,
  RECEIVED_MIN_INTERVAL_MS,
  RECEIVED_PAGE_LIMIT,
  RECEIVED_XML_RETRY_LIMIT,
} from './received.types.js';

import type { FiscalAccountingPort } from '../../accounting-events/fiscal-accounting.recorder.js';
import type { FiscalArchiveContext, FiscalArchiveStorage, FiscalFileStoreInput, FiscalFileStoreResult } from '../archive/archive.types.js';
import type { FiscalReceivedBackend } from './received.repository.js';
import type {
  ReceivedActorContext,
  ReceivedCaptureReport,
  ReceivedCursor,
  ReceivedDistributionItem,
  ReceivedDocument,
  ReceivedEstablishment,
  ReceivedFileView,
  ReceivedListQuery,
  ReceivedListResult,
  ReceivedRow,
  ReceivedScope,
  ReceivedSource,
  ReceivedSupplierTotals,
  ReceivedSupplierTotalsQuery,
  ResolvedReceivedSource,
} from './received.types.js';
import { reformCharges } from '../tax-rules/index.js';

/** FIX-DS-B (B-07): recuo do primeiro erro da fonte; dobra a cada erro seguido até `RECEIVED_MIN_INTERVAL_MS`. */
export const RECEIVED_ERROR_BACKOFF_MS = 5 * 60_000;

export interface FiscalReceivedLogger {
  error(payload: Record<string, unknown>, message: string): void;
  warn?(payload: Record<string, unknown>, message: string): void;
}

/** O pedaço do arquivo fiscal (G1) que a captura usa. */
export interface ReceivedArchiveWriter {
  storeNow(ctx: FiscalArchiveContext, input: FiscalFileStoreInput): Promise<FiscalFileStoreResult>;
}

export interface FiscalReceivedServiceDeps<Tx = unknown> {
  backend: FiscalReceivedBackend<Tx>;
  source: ReceivedSource;
  archive: ReceivedArchiveWriter;
  clock: { now(): Date };
  /** F4-F2: armazenamento (S3/MinIO) para o link curto do XML guardado. Sem ele, o download responde 503. */
  storage?: Pick<FiscalArchiveStorage, 'createSignedDownloadUrl'>;
  logger?: FiscalReceivedLogger;
  /** F4-H3: AccountingEvent da recebida registrada (XML completo guardado), na MESMA transação. */
  accounting?: Pick<FiscalAccountingPort, 'onReceivedRegistered'>;
}

export type ReceivedSystemAudit = (scope: ReceivedScope, event: Parameters<ReceivedActorContext['audit']>[0], tx: unknown) => Promise<void>;

const SYSTEM_ACTOR = 'sistema:captura-recebidas';
const CNPJ = /^[0-9A-Z]{12}[0-9]{2}$/u;

const normalizeCnpj = (value: string | null) => {
  const normalized = value?.toUpperCase().replace(/[^0-9A-Z]/gu, '') ?? '';
  return CNPJ.test(normalized) ? normalized : null;
};

/**
 * F4-F2: prazo da manifestação conclusiva gravado na nota = o da REGRA com fonte (`manifestation-rules.ts`, data civil da
 * emissão no fuso do estabelecimento); se o emissor informar um prazo mais cedo, fica o mais cedo (alerta nunca atrasa).
 * Só NF-e tem manifestação (NT 2020.001); nos outros modelos fica o que o emissor informar.
 */
function manifestationDeadlineOf(item: ReceivedDistributionItem, establishment: ReceivedEstablishment): string | null {
  if (item.model !== 'nfe') return item.manifestationDeadline;
  const byRule = conclusiveDueDate(item.issuedAt, establishment.timeZone);
  if (byRule === null) return item.manifestationDeadline;
  if (item.manifestationDeadline === null) return byRule;
  return item.manifestationDeadline < byRule ? item.manifestationDeadline : byRule;
}

/** Link curto do XML guardado (o mesmo limite do arquivo fiscal da G1). */
export const RECEIVED_DOWNLOAD_TTL = { default: 300, max: 900 } as const;

export class FiscalReceivedService<Tx = unknown> {
  constructor(private readonly deps: FiscalReceivedServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  /**
   * FIX-O13 (item 4): os estabelecimentos ativos que "Buscar agora" consulta — para quem manifesta (`fiscal_received: editar`,
   * como o comprador) e não vê as configurações fiscais. Só o id, o CNPJ e se é a matriz (nada de configuração).
   */
  async captureTargets(ctx: ReceivedActorContext): Promise<Array<{ id: string; cnpj: string; isHeadOffice: boolean }>> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const rows = await this.deps.backend.transaction(scope, (tx) => this.repository.activeEstablishments(tx, scope));
    return rows.map((row) => ({ id: row.id, cnpj: row.cnpj, isHeadOffice: row.isHeadOffice }));
  }

  /** Captura agora (pessoa com `fiscal_received: editar` ou a rotina). */
  async capture(ctx: ReceivedActorContext, establishmentId: string, options: { maxPages?: number } = {}): Promise<ReceivedCaptureReport> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const { establishment, single } = await this.deps.backend.transaction(scope, async (tx) => {
      const found = await this.repository.establishment(tx, scope, establishmentId);
      if (!found || !found.active) throw new FiscalReceivedError('FISCAL_RECEIVED_ESTABLISHMENT_NOT_FOUND');
      const all = await this.repository.activeEstablishments(tx, scope);
      return { establishment: found, single: all.length === 1 };
    });

    // Intervalo mínimo pela última consulta (de qualquer emissor deste estabelecimento).
    const last = await this.deps.backend.transaction(scope, (tx) => this.repository.findCursor(tx, scope, establishment.id));
    this.assertNotTooSoon(last);

    let resolved: ResolvedReceivedSource;
    try {
      resolved = await this.deps.source.resolve(scope, establishment);
    } catch (error) {
      const code = (error as { code?: string }).code ?? 'FISCAL_RECEIVED_SOURCE_UNAVAILABLE';
      await this.recordError(scope, establishment.id, 'open_notas_br', code);
      throw new FiscalReceivedError('FISCAL_RECEIVED_SOURCE_UNAVAILABLE', { providerCode: code });
    }

    const report: ReceivedCaptureReport = {
      establishmentId: establishment.id, providerId: resolved.providerId, pages: 0, received: 0, inserted: 0, updated: 0,
      ignoredOtherEstablishment: 0, ignoredWithoutRecipient: 0, xmlStored: 0, xmlFailed: 0, gaps: 0, complete: false, nextAllowedAt: this.now().toISOString(),
    };

    // XML completo que ficou para trás em rodadas anteriores.
    const pending = await this.deps.backend.transaction(scope, (tx) => this.repository.pendingXml(tx, scope, establishment.id, RECEIVED_XML_RETRY_LIMIT));
    await this.downloadXmls(ctx, resolved, pending, report);

    // JUNCAO-R27-W1: o emissor só busca na SEFAZ quando alguém pede; sem isto a lista fica vazia para sempre.
    const sync = await resolved.client.synchronize?.(resolved.context) ?? { nextAllowedAt: null, failures: [] };

    const maxPages = Math.max(1, Math.min(options.maxPages ?? RECEIVED_MAX_PAGES_PER_RUN, RECEIVED_MAX_PAGES_PER_RUN));
    let reachedEnd = false;
    for (let page = 0; page < maxPages; page += 1) {
      const current = await this.deps.backend.transaction(scope, (tx) => this.repository.lockCursor(tx, scope, establishment.id, resolved.providerId));
      let result;
      try {
        result = await resolved.client.listReceivedPage(resolved.context, { cursor: current.cursor, limit: RECEIVED_PAGE_LIMIT });
      } catch (error) {
        const code = (error as { code?: string }).code ?? 'FISCAL_PROVIDER_UNREACHABLE';
        await this.recordError(scope, establishment.id, resolved.providerId, code);
        throw new FiscalReceivedError('FISCAL_RECEIVED_SOURCE_UNAVAILABLE', { providerCode: code });
      }
      report.pages += 1;
      report.received += result.items.length;
      report.gaps = result.gaps;
      const lastPage = result.nextCursor === null || result.items.length === 0;
      const at = this.now().toISOString();

      const toDownload = await this.deps.backend.transaction(scope, async (tx) => {
        const fresh = await this.repository.lockCursor(tx, scope, establishment.id, resolved.providerId);
        if (fresh.cursor !== current.cursor) return null; // outra rodada andou: para aqui sem gravar nada desta página
        const completes: ReceivedRow[] = [];
        const counted = { inserted: 0, updated: 0, ignoredOtherEstablishment: 0, ignoredWithoutRecipient: 0 };
        for (const item of result.items) {
          const decision = this.belongsTo(item, establishment, single);
          if (decision !== 'sim') {
            if (decision === 'outro') counted.ignoredOtherEstablishment += 1;
            else counted.ignoredWithoutRecipient += 1;
            continue;
          }
          const row = this.rowFrom(ctx, establishment, resolved, item, at);
          const outcome = await this.repository.upsert(tx, row);
          if (outcome === 'inserted') counted.inserted += 1;
          else if (outcome === 'updated') counted.updated += 1;
          else {
            counted.ignoredOtherEstablishment += 1;
            continue;
          }
          if (item.payloadKind === 'completo') {
            const stored = await this.repository.findByKey(tx, scope, item.accessKey);
            if (stored && !stored.xmlDownloaded) completes.push(stored);
          }
        }
        // Só DEPOIS de gravar a página: o cursor avança (no fim da fila fica no último ponto conhecido).
        const next: ReceivedCursor = {
          ...fresh,
          cursor: result.nextCursor ?? result.resumeCursor ?? fresh.cursor,
          lastCheckedAt: at,
          nextAllowedAt: lastPage ? new Date(Math.max(Date.parse(at) + RECEIVED_MIN_INTERVAL_MS, sync.nextAllowedAt ? Date.parse(sync.nextAllowedAt) : 0)).toISOString() : at,
          complete: lastPage && result.complete,
          gapCount: result.gaps,
          lastErrorCode: null,
        };
        if (!(await this.repository.saveCursor(tx, scope, next, fresh.cursor))) return null;
        // FIX-DS-B (B-06): a trilha da página vai na MESMA transação que grava as notas e avança o cursor.
        await ctx.audit({
          action: 'fiscal_received.captured', resource: 'fiscal_received', recordId: establishment.id,
          summary: `Notas recebidas capturadas (página ${report.pages}): ${counted.inserted} novas, ${counted.updated} atualizadas.`,
          after: {
            providerId: resolved.providerId, page: report.pages, received: result.items.length, ...counted, gaps: result.gaps, complete: next.complete,
            nextAllowedAt: next.nextAllowedAt,
          },
        }, tx);
        report.inserted += counted.inserted;
        report.updated += counted.updated;
        report.ignoredOtherEstablishment += counted.ignoredOtherEstablishment;
        report.ignoredWithoutRecipient += counted.ignoredWithoutRecipient;
        report.nextAllowedAt = next.nextAllowedAt!;
        report.complete = next.complete;
        return completes;
      });
      if (toDownload === null) break;
      await this.downloadXmls(ctx, resolved, toDownload, report);
      if (lastPage) {
        reachedEnd = true;
        break;
      }
    }
    if (!reachedEnd) report.complete = false;
    // O que o emissor já tinha foi gravado acima; a busca que falhou aparece como erro e volta com o recuo, nunca como "nada novo".
    if (sync.failures.length > 0) {
      await this.recordError(scope, establishment.id, resolved.providerId, sync.failures[0]!.code);
      throw new FiscalReceivedError('FISCAL_RECEIVED_SOURCE_UNAVAILABLE', { providerCode: sync.failures[0]!.code, models: sync.failures.map((item) => item.model) });
    }

    if (report.ignoredWithoutRecipient > 0) {
      this.deps.logger?.warn?.({ event: 'fiscal.received.without_recipient', establishmentId: establishment.id, count: report.ignoredWithoutRecipient },
        'notas recebidas sem destinatário informado numa empresa com mais de um estabelecimento ficaram de fora (ONB-220)');
    }
    return report;
  }

  /**
   * Rotina `captura-recebidas`: cada estabelecimento ativo da empresa cuja próxima consulta já é permitida. Nunca lança
   * por um estabelecimento (o erro vai para o cursor e o relatório).
   */
  async captureDue(scope: ReceivedScope, options: { audit: ReceivedSystemAudit }): Promise<{ processed: number; failed: number }> {
    const ctx: ReceivedActorContext = { ...scope, actorId: SYSTEM_ACTOR, actorKind: 'sistema', audit: (event, tx) => options.audit(scope, event, tx) };
    const establishments = await this.deps.backend.transaction(scope, (tx) => this.repository.activeEstablishments(tx, scope));
    const result = { processed: 0, failed: 0 };
    for (const establishment of establishments) {
      const cursor = await this.deps.backend.transaction(scope, (tx) => this.repository.findCursor(tx, scope, establishment.id));
      if (cursor?.nextAllowedAt && Date.parse(cursor.nextAllowedAt) > this.now().getTime()) continue;
      try {
        await this.capture(ctx, establishment.id);
        result.processed += 1;
      } catch (error) {
        result.failed += 1;
        this.deps.logger?.error({ event: 'fiscal.received.capture_failed', establishmentId: establishment.id, code: (error as { code?: string }).code ?? null },
          'captura das notas recebidas falhou nesta rodada');
      }
    }
    return result;
  }

  /** F4-SRV-TELAS (F): soma por fornecedor no período (só autorizadas com XML guardado); informativa. */
  async supplierTotals(ctx: ReceivedActorContext, query: ReceivedSupplierTotalsQuery): Promise<ReceivedSupplierTotals> {
    return this.deps.backend.transaction(ctx, (tx) => this.repository.supplierTotals(tx, ctx, query));
  }

  async list(ctx: ReceivedActorContext, query: ReceivedListQuery): Promise<ReceivedListResult> {
    const limit = Math.max(1, Math.min(query.limit ?? 50, RECEIVED_LIST_MAX_LIMIT));
    const offset = Math.max(0, query.offset ?? 0);
    return this.deps.backend.transaction(ctx, (tx) => this.repository.list(tx, ctx, { ...query, limit, offset }, this.now().toISOString()));
  }

  /**
   * F4-F2 (pendência da F1): link curto do XML guardado PELO DZ23 desta nota recebida (`xml_recebido` ou o `xml_evento`
   * da manifestação), pelo recurso `fiscal_received` (a rota decide antes). Trilha `fiscal_received.file.download_url` na
   * mesma transação; nunca o conteúdo nem o caminho do objeto.
   */
  async downloadUrl(ctx: ReceivedActorContext, receivedId: string, fileId: string, ttlSeconds: number = RECEIVED_DOWNLOAD_TTL.default)
    : Promise<{ url: string; expiresInSeconds: number; file: ReceivedFileView }> {
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > RECEIVED_DOWNLOAD_TTL.max) throw new FiscalReceivedError('FISCAL_RECEIVED_DOWNLOAD_TTL_INVALID');
    const storage = this.deps.storage;
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.repository.findById(tx, ctx, receivedId);
      if (!row) throw new FiscalReceivedError('FISCAL_RECEIVED_NOT_FOUND');
      const file = await this.repository.findFile(tx, ctx, row.id, fileId);
      if (!file) throw new FiscalReceivedError('FISCAL_RECEIVED_FILE_NOT_FOUND');
      if (!storage) throw new FiscalReceivedError('FISCAL_RECEIVED_STORAGE_UNAVAILABLE');
      const filename = `${row.accessKey}-${file.kind}${file.eventId ? `-${file.eventId}` : ''}.xml`;
      let url: string;
      try {
        url = await storage.createSignedDownloadUrl({ key: file.objectKey, ttlSeconds, contentType: 'application/xml', contentDisposition: buildContentDisposition(filename, 'attachment') });
      } catch {
        throw new FiscalReceivedError('FISCAL_RECEIVED_STORAGE_UNAVAILABLE');
      }
      await ctx.audit({
        action: 'fiscal_received.file.download_url', resource: 'fiscal_received', recordId: row.id,
        summary: `Link de download do arquivo da nota recebida (${file.kind}) por ${ttlSeconds} s.`, after: { fileId: file.id, kind: file.kind, ttlSeconds },
      }, tx);
      const { objectKey: _key, accessKey: _access, ...view } = file;
      return { url, expiresInSeconds: ttlSeconds, file: view };
    });
  }

  async get(ctx: ReceivedActorContext, id: string): Promise<ReceivedDocument & { files: ReceivedFileView[] }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.repository.findById(tx, ctx, id);
      if (!row) throw new FiscalReceivedError('FISCAL_RECEIVED_NOT_FOUND');
      return { ...toReceivedView(row), files: await this.repository.listFiles(tx, ctx, row.id) };
    });
  }

  async cursor(ctx: ReceivedScope, establishmentId: string): Promise<ReceivedCursor | null> {
    return this.deps.backend.transaction(ctx, (tx) => this.repository.findCursor(tx, ctx, establishmentId));
  }

  /* ------------------------------------------------ internos ------------------------------------------------ */

  private assertNotTooSoon(cursor: ReceivedCursor | null): void {
    if (!cursor?.nextAllowedAt) return;
    const wait = Date.parse(cursor.nextAllowedAt) - this.now().getTime();
    if (wait > 0) throw new FiscalReceivedError('FISCAL_RECEIVED_TOO_SOON', { retryAfterSeconds: Math.ceil(wait / 1000), nextAllowedAt: cursor.nextAllowedAt });
  }

  private async recordError(scope: ReceivedScope, establishmentId: string, providerId: ResolvedReceivedSource['providerId'], code: string): Promise<void> {
    try {
      await this.deps.backend.transaction(scope, async (tx) => {
        const cursor = await this.repository.lockCursor(tx, scope, establishmentId, providerId);
        // FIX-DS-B (B-07): o erro também conta como consulta (lastCheckedAt) e marca a próxima permitida com recuo:
        // 5 min no primeiro erro, dobrando a cada erro seguido, até o intervalo mínimo da fonte (1 h).
        const at = this.now();
        const previous = cursor.lastErrorCode !== null && cursor.lastCheckedAt && cursor.nextAllowedAt
          ? Date.parse(cursor.nextAllowedAt) - Date.parse(cursor.lastCheckedAt) : 0;
        const backoff = Math.min(previous > 0 ? previous * 2 : RECEIVED_ERROR_BACKOFF_MS, RECEIVED_MIN_INTERVAL_MS);
        await this.repository.saveCursor(tx, scope, {
          ...cursor, lastErrorCode: code.slice(0, 80), lastCheckedAt: at.toISOString(), nextAllowedAt: new Date(at.getTime() + backoff).toISOString(),
        }, cursor.cursor);
      });
    } catch (error) {
      this.deps.logger?.error({ event: 'fiscal.received.cursor_error_not_saved', establishmentId, code: (error as { code?: string }).code ?? null },
        'não foi possível registrar o erro no cursor das notas recebidas');
    }
  }

  /** O item é deste estabelecimento? Pelo CNPJ do destinatário; sem ele, só em empresa de um estabelecimento. */
  private belongsTo(item: ReceivedDistributionItem, establishment: ReceivedEstablishment, single: boolean): 'sim' | 'outro' | 'sem_destinatario' {
    const recipient = normalizeCnpj(item.recipientCnpj);
    if (recipient === null) return single ? 'sim' : 'sem_destinatario';
    return recipient === establishment.cnpj ? 'sim' : 'outro';
  }

  private rowFrom(ctx: ReceivedActorContext, establishment: ReceivedEstablishment, resolved: ResolvedReceivedSource, item: ReceivedDistributionItem, at: string): ReceivedRow {
    return {
      id: randomUUID(), tenantId: ctx.tenantId, companyId: ctx.companyId, establishmentId: establishment.id, providerId: resolved.providerId,
      environment: resolved.environment, model: item.model, accessKey: item.accessKey, nsu: item.nsu, issuerCnpj: item.issuerCnpj,
      issuerName: item.issuerName, recipientCnpj: normalizeCnpj(item.recipientCnpj), totalCents: item.totalCents, issuedAt: item.issuedAt,
      providerStatus: item.providerStatus, payloadKind: item.payloadKind, manifestationStatus: item.manifestation ?? 'sem_manifestacao',
      manifestationDeadline: manifestationDeadlineOf(item, establishment), xmlDownloaded: false, payableDocumentId: null, productImportId: null,
      firstSeenAt: at, lastSeenAt: at, createdBy: ctx.actorId,
    };
  }

  /**
   * FIX-CUSTO-2027: grava o valor devido da NF-e e devolve o valor que o evento contábil da nota usa — o da lista na nota de 2026, o
   * devido na de 2027 em diante. Nota de 2027 cujo XML não deixa somar: `null` (o evento não nasce com o vNF, que ficaria menor).
   */
  private async recordAmountDue(tx: Tx, scope: ReceivedScope, row: ReceivedRow, body: Uint8Array): Promise<number | null> {
    let due = readNoteAmountDue(body, null);
    let issuedOn = issuedMonthOfAccessKey(row.accessKey);
    if (due === null) {
      // Sem `dhEmi` legível: a data gravada, no fuso do estabelecimento; sem ela, o mês da chave de acesso.
      const establishment = row.issuedAt === null ? null : await this.repository.establishment(tx, scope, row.establishmentId);
      if (row.issuedAt !== null && establishment) issuedOn = businessDateOf(new Date(row.issuedAt), establishment.timeZone);
      due = readNoteAmountDue(body, issuedOn);
    }
    if (due !== null) {
      await this.repository.recordAmountDue(tx, scope, row.id, due);
      return due.source === 'vnf' ? row.totalCents : due.cents;
    }
    if (issuedOn === null || !reformCharges(issuedOn)) return row.totalCents;
    this.deps.logger?.error({ event: 'fiscal.received.amount_due_unread', receivedId: row.id }, 'valor devido da nota com CBS e IBS cobrados não lido do XML; a conta a pagar espera a conferência');
    return null;
  }

  /** Baixa e guarda o XML completo (G1). Falha de um não para os outros nem a captura. */
  private async downloadXmls(ctx: ReceivedActorContext, resolved: ResolvedReceivedSource, rows: readonly ReceivedRow[], report: ReceivedCaptureReport): Promise<void> {
    const scope: ReceivedScope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    for (const row of rows) {
      try {
        const body = await resolved.client.downloadReceivedXml(resolved.context, { accessKey: row.accessKey });
        const archiveCtx: FiscalArchiveContext = {
          ...scope, actorId: ctx.actorId, actorKind: ctx.actorKind, ownOnly: false,
          ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
          audit: (event, auditTx) => ctx.audit({ ...event, resource: 'fiscal_received' }, auditTx),
        };
        // O arquivo primeiro: se o resto não gravar, a nota continua sem XML baixado, e a próxima rodada acha o mesmo arquivo guardado.
        await this.deps.archive.storeNow(archiveCtx, { receivedId: row.id, kind: 'xml_recebido', body, source: resolved.providerId });
        await this.deps.backend.transaction(scope, async (tx) => {
          await this.repository.markXmlDownloaded(tx, scope, row.id, this.now().toISOString());
          // F4-SRV-TELAS (F): IBS/CBS destacados, lidos UMA vez do XML guardado (leiaute IBSCBSTot da NF-e).
          if (row.model === 'nfe') await this.repository.recordReformTaxes(tx, scope, row.id, readReceivedReformTaxes(body), this.now().toISOString());
          // FIX-CUSTO-2027: o valor devido (nota de 2027 em diante: com CBS, IBS e Imposto Seletivo), lido UMA vez do XML guardado.
          const totalCents = row.model === 'nfe' ? await this.recordAmountDue(tx, scope, row, body) : row.totalCents;
          // F4-H3: a recebida com o XML completo guardado vira AccountingEvent, na MESMA transação.
          await this.deps.accounting?.onReceivedRegistered(tx, scope, { ...row, totalCents, xmlDownloaded: true }, ctx);
        });
        report.xmlStored += 1;
      } catch (error) {
        report.xmlFailed += 1;
        this.deps.logger?.error({ event: 'fiscal.received.xml_failed', receivedId: row.id, code: (error as { code?: string }).code ?? null },
          'XML completo da nota recebida não guardado nesta rodada; a próxima tenta de novo');
      }
    }
  }
}
