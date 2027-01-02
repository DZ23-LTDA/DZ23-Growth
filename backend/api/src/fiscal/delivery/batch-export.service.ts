/**
 * F4-G2: exportação de um mês (competência) em pacote ZIP (REQ-F4-016).
 *
 * `requestExport` (`fiscal` ver): entra na fila (`fiscal_batch_exports`) — um pedido ativo por (estabelecimento, competência,
 * ambiente, escopo); repetir enquanto não terminou devolve o mesmo. Perfil "só os seus": o pacote só leva as notas da operação
 * do próprio pedinte e nenhum XML recebido.
 *
 * `runPending` (rotina `exportacao-fiscal-lote` do worker): pega o pedido, lê os XML JÁ guardados pela G1 (emitidos, de eventos e
 * recebidos do estabelecimento, competência e ambiente pedidos — nunca de outra empresa), confere o sha256 de cada um contra o
 * registro (divergência = a exportação PARA com FISCAL_EXPORT_INTEGRITY e nada é publicado), monta o ZIP com `manifesto.csv`
 * (chave, tipo, situação, valor, sha256, arquivo) e, se houver, `vendas-marcadas-sem-nota.csv` (`marked-sales.ts`), guarda em `fiscal-exports/<empresa>/<id>.zip` e libera o link curto por 7 dias.
 * Falha de armazenamento tenta de novo (até 3); depois, "falhou". Simulação/homologação saem com `SEM-VALOR-FISCAL.txt`.
 *
 * Nada de XML, chave ou valor em log; só ids, códigos e contagens.
 */

import { createHash, randomUUID } from 'node:crypto';

import { businessDateOf } from '../../../../shared/src/business-date.js';
import { buildContentDisposition } from '../../storage/index.js';
import {
  DEFAULT_EXPORT_DOWNLOAD_TTL_SECONDS,
  EXPORT_LEASE_MS,
  EXPORT_LINK_TTL_DAYS,
  FiscalDeliveryError,
  MAX_EXPORT_ATTEMPTS,
  MAX_EXPORT_BYTES,
  MAX_EXPORT_DOWNLOAD_TTL_SECONDS,
  MAX_EXPORT_FILES,
} from './delivery.types.js';
import { manifestCsv } from './manifest.js';
import { MARKED_SALES_FILE, markedSalesCsv } from './marked-sales.js';
import { buildZip } from './zip.js';

import type { FiscalScope } from '../issuance/fiscal-document.types.js';
import type { FiscalEnvironment } from '../providers/fiscal-provider.port.js';
import type { FiscalDeliveryBackend } from './delivery.repository.js';
import type { ManifestRow } from './manifest.js';
import type { MarkedSalesReader } from './marked-sales.js';
import type {
  FiscalBatchExport,
  FiscalBatchExportRow,
  FiscalDeliveryContext,
  FiscalDeliveryStorage,
  FiscalDeliverySystemAudit,
  FiscalExportFile,
} from './delivery.types.js';
import type { FiscalDeliveryLogger } from './delivery.service.js';

export interface FiscalBatchExportServiceDeps<Tx = unknown> {
  backend: FiscalDeliveryBackend<Tx>;
  storage: FiscalDeliveryStorage;
  clock: { now(): Date };
  logger?: FiscalDeliveryLogger;
  /** As vendas marcadas sem nota do mês. Quem gera o pacote (a rotina) informa; ausente = o pacote sai sem o arquivo. */
  markedSales?: MarkedSalesReader;
}

export type FiscalExportReport = { processed: number; failed: number; purged: number };

const SEGMENT = /^[A-Za-z0-9_-]{1,64}$/u;
const COMPETENCE = /^\d{4}-(0[1-9]|1[0-2])$/u;
const ENVIRONMENTS: readonly FiscalEnvironment[] = ['simulacao', 'homologacao', 'producao'];
const SYSTEM_ACTOR = 'sistema:exportacao-fiscal';
const DIRECTORY = { xml_autorizado: 'emitidas', xml_evento: 'eventos', xml_recebido: 'recebidas', xml_inutilizacao: 'inutilizacoes' } as const;
const NOTICE = 'Este pacote reúne arquivos de um ambiente de simulação ou homologação: sem valor fiscal. Não entregue à contabilidade como nota válida.\r\n';

const sha256Hex = (body: Uint8Array | Buffer) => createHash('sha256').update(body).digest('hex');

export function toExportView(row: FiscalBatchExportRow): FiscalBatchExport {
  const { tenantId: _tenant, companyId: _company, ownerScope: _owner, objectKey: _key, ...view } = row;
  return view;
}

export class FiscalBatchExportService<Tx = unknown> {
  constructor(private readonly deps: FiscalBatchExportServiceDeps<Tx>) {}

  private get repository() {
    return this.deps.backend.repository;
  }

  async requestExport(
    ctx: FiscalDeliveryContext, input: { establishmentId: string; competence: string; environment?: FiscalEnvironment },
  ): Promise<{ export: FiscalBatchExport; replay: boolean }> {
    const environment = input.environment ?? 'producao';
    if (!COMPETENCE.test(input.competence)) throw new FiscalDeliveryError('FISCAL_EXPORT_COMPETENCE_INVALID');
    if (!ENVIRONMENTS.includes(environment)) throw new FiscalDeliveryError('FISCAL_EXPORT_COMPETENCE_INVALID');
    const scope = { tenantId: ctx.tenantId, companyId: ctx.companyId };
    const ownerScope = ctx.ownOnly ? ctx.actorId : null;
    return this.deps.backend.transaction(scope, async (tx) => {
      const establishment = await this.repository.establishment(tx, scope, input.establishmentId);
      if (!establishment) throw new FiscalDeliveryError('FISCAL_EXPORT_ESTABLISHMENT_NOT_FOUND');
      // PEND-214: o mês começa no fuso do estabelecimento, o mesmo do dia gravado nas notas dele.
      const currentMonth = businessDateOf(this.deps.clock.now(), establishment.timeZone).slice(0, 7);
      if (input.competence > currentMonth) throw new FiscalDeliveryError('FISCAL_EXPORT_COMPETENCE_INVALID');
      const key = { establishmentId: input.establishmentId, competence: input.competence, environment, ownerScope };
      const active = await this.repository.findActiveExport(tx, scope, key);
      if (active) return { export: toExportView(active), replay: true };
      const row: FiscalBatchExportRow = {
        id: randomUUID(), tenantId: scope.tenantId, companyId: scope.companyId, establishmentId: input.establishmentId, competence: input.competence, environment,
        ownerScoped: ownerScope !== null, ownerScope, status: 'pendente', fileCount: null, sizeBytes: null, sha256: null, errorCode: null, attempts: 0,
        requestedBy: ctx.actorId, requestedAt: this.deps.clock.now().toISOString(), startedAt: null, finishedAt: null, expiresAt: null, objectKey: null, objectPurgedAt: null,
      };
      if (!(await this.repository.insertExport(tx, row))) {
        const concurrent = await this.repository.findActiveExport(tx, scope, key);
        if (!concurrent) throw new FiscalDeliveryError('FISCAL_EXPORT_NOT_FOUND');
        return { export: toExportView(concurrent), replay: true };
      }
      await ctx.audit({
        action: 'fiscal.export.requested', resource: 'fiscal_batch_export', recordId: row.id,
        summary: `Exportação fiscal da competência ${row.competence} pedida (${environment}).`,
        after: { exportId: row.id, establishmentId: row.establishmentId, competence: row.competence, environment, ownerScoped: row.ownerScoped },
      }, tx);
      return { export: toExportView(row), replay: false };
    });
  }

  async getExport(ctx: FiscalDeliveryContext, exportId: string): Promise<{ export: FiscalBatchExport }> {
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.repository.getExport(tx, ctx, exportId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new FiscalDeliveryError('FISCAL_EXPORT_NOT_FOUND');
      return { export: toExportView(row) };
    });
  }

  async listExports(ctx: FiscalDeliveryContext, options: { limit?: number } = {}): Promise<{ items: FiscalBatchExport[] }> {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    return this.deps.backend.transaction(ctx, async (tx) => {
      const rows = await this.repository.listExports(tx, ctx, { limit, ...(ctx.ownOnly ? { ownerScope: ctx.actorId } : {}) });
      return { items: rows.map(toExportView) };
    });
  }

  /** URL assinada curta do pacote pronto (300 s padrão, até 900 s) enquanto a exportação estiver no prazo (7 dias). */
  async downloadUrl(ctx: FiscalDeliveryContext, exportId: string, options: { ttlSeconds?: number } = {}): Promise<{ url: string; expiresInSeconds: number; export: FiscalBatchExport }> {
    const ttlSeconds = options.ttlSeconds ?? DEFAULT_EXPORT_DOWNLOAD_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > MAX_EXPORT_DOWNLOAD_TTL_SECONDS) throw new FiscalDeliveryError('FISCAL_DOWNLOAD_TTL_INVALID');
    return this.deps.backend.transaction(ctx, async (tx) => {
      const row = await this.repository.getExport(tx, ctx, exportId, ctx.ownOnly ? ctx.actorId : undefined);
      if (!row) throw new FiscalDeliveryError('FISCAL_EXPORT_NOT_FOUND');
      if (row.status !== 'pronta' || !row.objectKey || !row.expiresAt) throw new FiscalDeliveryError('FISCAL_EXPORT_NOT_READY');
      if (Date.parse(row.expiresAt) < this.deps.clock.now().getTime()) throw new FiscalDeliveryError('FISCAL_EXPORT_EXPIRED');
      let url: string;
      try {
        url = await this.deps.storage.createSignedDownloadUrl({
          key: row.objectKey, ttlSeconds, contentType: 'application/zip', contentDisposition: buildContentDisposition(`exportacao-fiscal-${row.competence}.zip`, 'attachment'),
        });
      } catch {
        throw new FiscalDeliveryError('FISCAL_EXPORT_STORAGE_UNAVAILABLE');
      }
      await ctx.audit({
        action: 'fiscal.export.download_url', resource: 'fiscal_batch_export', recordId: row.id,
        summary: `Link de download da exportação fiscal por ${ttlSeconds} s.`, after: { exportId: row.id, ttlSeconds },
      }, tx);
      return { url, expiresInSeconds: ttlSeconds, export: toExportView(row) };
    });
  }

  /* ------------------------------------------------ worker ------------------------------------------------ */

  /** Rotina `exportacao-fiscal-lote`: gera os pedidos pendentes da empresa da rodada (até `limit`, 3 por padrão). */
  async runPending(scope: FiscalScope, options: { audit: FiscalDeliverySystemAudit; limit?: number }): Promise<FiscalExportReport> {
    const report: FiscalExportReport = { processed: 0, failed: 0, purged: 0 };
    const ctx: FiscalDeliveryContext = {
      tenantId: scope.tenantId, companyId: scope.companyId, actorId: SYSTEM_ACTOR, actorKind: 'sistema', ownOnly: false,
      audit: (event, tx) => options.audit({ tenantId: scope.tenantId, companyId: scope.companyId }, event, tx),
    };
    const tried: string[] = [];
    for (let round = 0; round < (options.limit ?? 3); round += 1) {
      const row = await this.deps.backend.transaction(scope, (tx) => this.repository.claimExport(tx, scope, this.deps.clock.now(), EXPORT_LEASE_MS, tried));
      if (!row) break;
      tried.push(row.id);
      try {
        const built = await this.build(scope, row);
        const finishedAt = this.deps.clock.now();
        const expiresAt = new Date(finishedAt.getTime() + EXPORT_LINK_TTL_DAYS * 86_400_000);
        await this.deps.backend.transaction(scope, async (tx) => {
          const ok = await this.repository.finishExport(tx, scope, row.id, {
            objectKey: built.objectKey, sha256: built.sha256, sizeBytes: built.sizeBytes, fileCount: built.fileCount, finishedAt: finishedAt.toISOString(), expiresAt: expiresAt.toISOString(),
          });
          if (!ok) return;
          await ctx.audit({
            action: 'fiscal.export.ready', resource: 'fiscal_batch_export', recordId: row.id, summary: `Exportação fiscal da competência ${row.competence} pronta.`,
            after: { exportId: row.id, fileCount: built.fileCount, sizeBytes: built.sizeBytes, sha256: built.sha256 },
          }, tx);
        });
        report.processed += 1;
      } catch (error) {
        report.failed += 1;
        const code = error instanceof FiscalDeliveryError ? error.code : 'FISCAL_EXPORT_FAILED';
        const retry = code === 'FISCAL_EXPORT_STORAGE_UNAVAILABLE' && row.attempts < MAX_EXPORT_ATTEMPTS;
        this.deps.logger?.error({ event: 'fiscal.export.failed', exportId: row.id, code, attempts: row.attempts, willRetry: retry }, 'exportação fiscal não gerada nesta rodada');
        await this.deps.backend.transaction(scope, async (tx) => {
          const ok = await this.repository.failExport(tx, scope, row.id, { status: retry ? 'pendente' : 'falhou', errorCode: code, finishedAt: this.deps.clock.now().toISOString() });
          if (ok && !retry) {
            await ctx.audit({
              action: 'fiscal.export.failed', resource: 'fiscal_batch_export', recordId: row.id, summary: `Exportação fiscal da competência ${row.competence} falhou.`,
              after: { exportId: row.id, errorCode: code },
            }, tx);
          }
        });
      }
    }
    report.purged = await this.purgeExpired(scope, ctx);
    return report;
  }

  /** Apaga do armazenamento o ZIP vencido (é derivado dos XML guardados, que ficam) e marca a linha; erro de um não para os outros. */
  private async purgeExpired(scope: FiscalScope, ctx: FiscalDeliveryContext): Promise<number> {
    const expired = await this.deps.backend.transaction(scope, (tx) => this.repository.expiredExports(tx, scope, this.deps.clock.now(), 20));
    let purged = 0;
    for (const row of expired) {
      try {
        await this.deps.storage.deleteObject(row.objectKey!);
        await this.deps.backend.transaction(scope, async (tx) => {
          if (!(await this.repository.markExportPurged(tx, scope, row.id, this.deps.clock.now().toISOString()))) return;
          await ctx.audit({ action: 'fiscal.export.purged', resource: 'fiscal_batch_export', recordId: row.id, summary: 'Pacote de exportação fiscal vencido apagado do armazenamento.', after: { exportId: row.id } }, tx);
        });
        purged += 1;
      } catch (error) {
        this.deps.logger?.error({ event: 'fiscal.export.purge_failed', exportId: row.id, code: (error as { code?: string }).code ?? null }, 'pacote de exportação vencido não foi apagado nesta rodada');
      }
    }
    return purged;
  }

  private async build(scope: FiscalScope, row: FiscalBatchExportRow): Promise<{ objectKey: string; sha256: string; sizeBytes: number; fileCount: number }> {
    if (!SEGMENT.test(scope.tenantId) || !SEGMENT.test(scope.companyId)) throw new FiscalDeliveryError('FISCAL_EXPORT_NOT_FOUND');
    const files = await this.deps.backend.transaction(scope, (tx) => this.repository.exportFiles(tx, scope, {
      establishmentId: row.establishmentId, competence: row.competence, environment: row.environment, ownerScope: row.ownerScope, limit: MAX_EXPORT_FILES + 1,
    }));
    if (files.length > MAX_EXPORT_FILES) throw new FiscalDeliveryError('FISCAL_EXPORT_TOO_LARGE');

    const entries: Array<{ name: string; data: Buffer }> = [];
    const manifest: ManifestRow[] = [];
    let total = 0;
    for (const file of files) {
      let body: Buffer;
      try {
        body = Buffer.from((await this.deps.storage.getObject(file.objectKey)).body);
      } catch {
        throw new FiscalDeliveryError('FISCAL_EXPORT_STORAGE_UNAVAILABLE');
      }
      if (sha256Hex(body) !== file.sha256) {
        this.deps.logger?.error({ event: 'fiscal.export.integrity_failed', exportId: row.id, fileId: file.fileId, kind: file.kind }, 'arquivo fiscal guardado não confere com o sha256 registrado');
        throw new FiscalDeliveryError('FISCAL_EXPORT_INTEGRITY');
      }
      total += body.length;
      if (total > MAX_EXPORT_BYTES) throw new FiscalDeliveryError('FISCAL_EXPORT_TOO_LARGE');
      const name = entryName(file);
      entries.push({ name, data: body });
      manifest.push({ key: file.accessKey, kind: file.kind, status: file.status, valueCents: file.valueCents, sha256: file.sha256, file: name });
    }
    const pack: Array<{ name: string; data: Buffer }> = [{ name: 'manifesto.csv', data: Buffer.from(manifestCsv(manifest), 'utf8') }, ...entries];
    const marked = row.ownerScope === null ? await this.deps.markedSales?.(scope, row.competence) ?? [] : [];
    if (marked.length > 0) pack.push({ name: MARKED_SALES_FILE, data: Buffer.from(markedSalesCsv(marked), 'utf8') });
    if (row.environment !== 'producao') pack.push({ name: 'SEM-VALOR-FISCAL.txt', data: Buffer.from(NOTICE, 'utf8') });
    const zip = buildZip(pack, this.deps.clock.now());
    const objectKey = `fiscal-exports/${scope.tenantId}/${scope.companyId}/${row.id}.zip`;
    try {
      await this.deps.storage.putObject({ key: objectKey, body: zip, contentType: 'application/zip' });
    } catch {
      throw new FiscalDeliveryError('FISCAL_EXPORT_STORAGE_UNAVAILABLE');
    }
    return { objectKey, sha256: sha256Hex(zip), sizeBytes: zip.length, fileCount: entries.length };
  }
}

function entryName(file: FiscalExportFile): string {
  const base = [file.accessKey, file.documentId, file.receivedId, file.fileId].find((value) => value !== null && /^[A-Za-z0-9_-]{1,80}$/u.test(value)) ?? file.fileId;
  const event = file.eventId && /^[A-Za-z0-9_-]{1,80}$/u.test(file.eventId) ? `-${file.eventId}` : '';
  return `${DIRECTORY[file.kind]}/${base}${event}-${file.kind}-${file.sha256.slice(0, 16)}.xml`;
}
