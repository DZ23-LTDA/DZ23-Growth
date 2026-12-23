import { createHash, randomUUID } from 'node:crypto';

import { businessToday } from '../../../shared/src/business-date.js';
import { businessTimeZoneOf } from '../companies/business-time-zone.js';
import { formatFiscalCode } from '../../../shared/src/fiscal-codes.js';
import { IMPORT_LIMITS, IMPORT_SOURCES, ImportError, isFormulaLike } from './import.types.js';
import { parseSpreadsheet } from './parsers/index.js';
import { bankOpeningBalancesTarget } from './targets/bank-opening-balances.target.js';
import { catalogTarget } from './targets/catalog.target.js';
import { financeTitlesTarget } from './targets/finance-titles.target.js';
import { partiesTarget } from './targets/parties.target.js';
import { rowErrorMessage } from './targets/target.js';
import { detectSource, getSourceDefinition, locateHeader, sourceAuxiliaryFields, sourceColumnMap } from './sources/index.js';
import { UTF8_BOM, fieldLabel, templateColumns } from './templates.js';

import type { EffectiveAccess } from '../../../shared/src/access-control.js';
import type { AuditEvent } from '../audit-trail/index.js';
import type { DatabaseTransaction } from '../database/index.js';
import type { ImportBackend } from './import.backend.js';
import type {
  ColumnMapEntry,
  ImportBatch,
  ImportCommitResult,
  ImportCounts,
  ImportDuplicateMode,
  ImportKeptReason,
  ImportRow,
  ImportRowStatus,
  ImportRowUpdate,
  ImportScope,
  ImportSource,
  ImportTarget,
  ImportUndoResult,
  RowError,
} from './import.types.js';
import type { CellValue, ExistingRecord, ImportContextRequest, ImportTargetDefinition, ImportTargetWriter, ImportWriteOptions } from './targets/target.js';

/**
 * F2-E1: motor da importação.
 *
 *   prévia  → lê a planilha (teto de tamanho/linhas/descompressão), mapeia as colunas, normaliza e
 *             valida cada linha, marca duplicado (na planilha e no cadastro) e grava lote + linhas
 *             + evento `import.preview` numa transação. Nada do destino é gravado.
 *   mapear  → só na prévia: revalida tudo com o novo mapeamento (`import.mapping`).
 *   gravar  → idempotente pela chave: trava o lote (`processando`), grava em blocos de 500, cada
 *             bloco numa transação (registros com `importBatchId` + estado das linhas); no fim, o
 *             resultado sai das LINHAS (não de contador em memória) e o evento `import.commit` vai
 *             na transação que fecha o lote. Mesma chave → mesmo resultado; outra chave depois de
 *             concluída → 409. Bloco que falhar para a gravação: o lote fica `parcial` ou `falhou`
 *             e uma nova chave grava o que faltou.
 *   desfazer→ remove (exclusão lógica) o que o lote CRIOU e ainda não foi usado (venda, contrato,
 *             kit...) e que quem pede pode excluir; o resto fica, com o motivo. Atualização não se
 *             desfaz. Repetir devolve o mesmo resultado (`import.undo` uma vez só).
 * Quem pode o quê (data_imports + recurso de destino, dono do registro) é decidido na rota; o
 * serviço recebe `canUpdate`/`canRemove` para a decisão por registro.
 */
export type ImportAuditWriter<Tx> = (event: AuditEvent, transaction: DatabaseTransaction | undefined, tx: Tx) => Promise<void>;

export interface ImportContext<Tx = unknown> {
  scope: ImportScope;
  actorId: string;
  audit: ImportAuditWriter<Tx>;
  /**
   * F3-C7: perfil de quem importa. Os destinos do financeiro conferem por linha o direito na direção do
   * título e o escopo de conta e centro de custo (A1) e passam o perfil ao serviço do razão (falha fechada:
   * sem ele, o financeiro não grava).
   */
  access?: EffectiveAccess;
}

export interface ImportPreviewInput {
  target: ImportTarget;
  source?: ImportSource;
  fileName: string;
  content: Buffer;
}

export interface ImportPreviewResult {
  batchId: string;
  status: ImportBatch['status'];
  detectedSource: ImportSource;
  columnMap: ColumnMapEntry[];
  counts: ImportCounts;
  sampleErrors: string[];
}

export interface ImportRecordDecisions {
  /** Pode atualizar o registro que já existe (permissão de editar, "só os seus")? */
  canUpdate: (existing: ExistingRecord) => boolean;
  /** Pode excluir o registro que o lote criou? */
  canRemove: (existing: ExistingRecord) => boolean;
}

export type ImportCommitResponse = ImportCommitResult & { batchId: string; replayed: boolean };

/** Lote parado em `processando` há mais que isto (processo caiu no meio) pode ser retomado. */
const STALE_PROCESSING_MS = 2 * 60 * 1000;

const TARGETS: Readonly<Record<ImportTarget, ImportTargetDefinition>> = {
  clientes: partiesTarget('clientes'),
  fornecedores: partiesTarget('fornecedores'),
  produtos: catalogTarget('produtos'),
  servicos: catalogTarget('servicos'),
  'finance-titles': financeTitlesTarget,
  'bank-opening-balances': bankOpeningBalancesTarget,
};

const FORMULA_MESSAGE = 'fórmula não é aceita. Digite o valor no lugar da fórmula e envie de novo.';

type Evaluated = { rows: ImportRow[]; counts: ImportCounts };

function countsOf(rows: readonly ImportRow[]): ImportCounts {
  return {
    total: rows.length,
    valid: rows.filter((row) => row.status === 'valida').length,
    invalid: rows.filter((row) => row.status === 'invalida').length,
    duplicates: rows.filter((row) => row.status === 'duplicada').length,
  };
}

function sampleErrors(rows: readonly ImportRow[]): string[] {
  const messages: string[] = [];
  for (const row of rows) {
    for (const error of row.errors) {
      if (messages.length >= IMPORT_LIMITS.sampleErrors) return messages;
      messages.push(rowErrorMessage(row.rowNumber, error));
    }
  }
  return messages;
}

function safeFileName(value: string): string {
  // Sem pasta e sem caractere de controle (o nome vai para a tela, para a trilha e para o cabeçalho).
  const base = [...value.replace(/^.*[\\/]/u, '')].filter((char) => char.charCodeAt(0) > 0x1f && char.charCodeAt(0) !== 0x7f && char !== '"').join('').trim();
  return (base === '' ? 'planilha' : base).slice(0, 255);
}

function isSheetDuplicate(row: ImportRow): boolean {
  return row.errors.some((error) => error.code === 'duplicate_sheet');
}

export class ImportService<Tx = unknown> {
  private readonly now: () => number;

  private readonly onAnnounceFailure: (error: unknown) => void;

  constructor(private readonly backend: ImportBackend<Tx>, options: { now?: () => number; onAnnounceFailure?: (error: unknown) => void } = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onAnnounceFailure = options.onAnnounceFailure ?? (() => undefined);
  }

  private writer(target: ImportTarget): ImportTargetWriter<Tx> {
    const writer = this.backend.writers[TARGETS[target].writer];
    // F3-C7: ambiente sem o financeiro (app de teste antigo) não oferece os destinos novos.
    if (!writer) throw new ImportError('IMPORT_TARGET_UNAVAILABLE');
    return writer;
  }

  /** F3-C7: trilha e perfil que a gravação passa ao gravador (evento na MESMA transação do bloco). */
  private writeOptions(ctx: ImportContext<Tx>, tx: Tx, record?: Record<string, unknown>): ImportWriteOptions {
    return {
      ...(ctx.access ? { access: ctx.access } : {}),
      audit: (event) => ctx.audit(event, this.backend.auditTransaction(tx), tx),
      ...(record ? { record } : {}),
    };
  }

  /* ---------------------------------------------------------------------------------------------- */

  async preview(ctx: ImportContext<Tx>, input: ImportPreviewInput): Promise<ImportPreviewResult> {
    if (input.source !== undefined && !IMPORT_SOURCES.includes(input.source)) throw new ImportError('IMPORT_MAPPING_INVALID');
    const sheet = parseSpreadsheet(input.content);
    // E2: modelo de outro ERP pode ter título/instrução acima do cabeçalho (procura nas 5 primeiras linhas).
    const headerAt = locateHeader(sheet.rows, input.target, input.source);
    const headerRow = sheet.rows[headerAt];
    const data = sheet.rows.slice(headerAt + 1);
    const header = headerRow!.cells;
    // E2: origem escolhida > origem detectada pelo cabeçalho > planilha qualquer (mapeamento manual).
    const detectedSource = input.source ?? detectSource(header, input.target)?.source ?? 'planilha';
    const columnMap = sourceColumnMap(detectedSource, input.target, header);
    const rows = data.map((row) => ({ rowNumber: row.rowNumber, raw: header.map((_, index) => row.cells[index] ?? ''), formulaColumns: row.formulaColumns, extra: row }));
    for (const row of rows) {
      // Célula além do cabeçalho: guardada também (sai no CSV de erros), sem campo.
      if (row.extra.cells.length > header.length) row.raw = [...row.extra.cells];
    }
    const evaluated = await this.evaluate(ctx.scope, input.target, detectedSource, columnMap, rows, contextRequest(ctx));
    const fileSha256 = createHash('sha256').update(input.content).digest('hex');
    const fileName = safeFileName(input.fileName);
    const batchId = randomUUID();

    await this.backend.transaction(ctx.scope, async (tx) => {
      await this.backend.repository.insertBatch(tx, ctx.scope, {
        id: batchId, target: input.target, source: detectedSource, fileName, fileSha256, counts: evaluated.counts, columnMap,
      }, ctx.actorId);
      await this.backend.repository.insertRows(tx, ctx.scope, batchId, evaluated.rows, ctx.actorId);
      await ctx.audit({
        action: 'import.preview',
        resource: 'data_imports',
        recordId: batchId,
        summary: `Planilha enviada para importar ${input.target}: ${evaluated.counts.total} linhas (${evaluated.counts.valid} válidas, ${evaluated.counts.invalid} com erro, ${evaluated.counts.duplicates} duplicadas).`,
        after: { target: input.target, source: detectedSource, fileName, fileSha256, ...evaluated.counts },
        scope: ctx.scope,
      }, this.backend.auditTransaction(tx), tx);
    });
    return { batchId, status: 'previa', detectedSource, columnMap, counts: evaluated.counts, sampleErrors: sampleErrors(evaluated.rows) };
  }

  async get(scope: ImportScope, id: string): Promise<ImportBatch> {
    const batch = await this.backend.repository.getBatch(scope, id);
    if (!batch) throw new ImportError('IMPORT_BATCH_NOT_FOUND');
    return batch;
  }

  async rows(scope: ImportScope, id: string, query: { status?: ImportRowStatus; page: number; pageSize: number }): Promise<{ items: ImportRow[]; total: number }> {
    await this.get(scope, id);
    return this.backend.repository.listRows(scope, id, { ...(query.status ? { statuses: [query.status] } : {}), page: query.page, pageSize: query.pageSize });
  }

  /** CSV (`;`, UTF-8 com BOM) com as linhas que têm problema e os valores originais, para corrigir e reenviar. */
  async errorsCsv(scope: ImportScope, id: string): Promise<string> {
    const batch = await this.get(scope, id);
    const header = batch.columnMap.map((entry) => entry.header);
    const lines = [['Linha', 'Situação', 'Erros', ...header]];
    for await (const row of this.allRows(scope, id, ['invalida', 'duplicada', 'pulada'])) {
      if (row.errors.length === 0) continue;
      const messages = row.errors.map((error) => (error.column === null ? error.message : `${error.column}: ${error.message}`)).join(' | ');
      lines.push([String(row.rowNumber), row.status, messages, ...row.raw]);
    }
    return `${UTF8_BOM}${lines.map((cells) => cells.map(csvCell).join(';')).join('\r\n')}\r\n`;
  }

  async updateMapping(ctx: ImportContext<Tx>, id: string, entries: ReadonlyArray<{ column: number; field: string | null }>): Promise<ImportPreviewResult> {
    const batch = await this.get(ctx.scope, id);
    if (batch.status !== 'previa') throw new ImportError('IMPORT_MAPPING_LOCKED');
    const columnMap = this.mergeMapping(batch, entries);
    const rows: Array<{ rowNumber: number; raw: string[]; formulaColumns: number[] }> = [];
    for await (const row of this.allRows(ctx.scope, id)) rows.push({ rowNumber: row.rowNumber, raw: row.raw, formulaColumns: row.formulaColumns });
    const evaluated = await this.evaluate(ctx.scope, batch.target, batch.source, columnMap, rows, contextRequest(ctx));

    await this.backend.transaction(ctx.scope, async (tx) => {
      const locked = await this.backend.repository.lockBatch(tx, ctx.scope, id);
      if (!locked) throw new ImportError('IMPORT_BATCH_NOT_FOUND');
      if (locked.status !== 'previa') throw new ImportError('IMPORT_MAPPING_LOCKED');
      await this.backend.repository.updateRows(tx, ctx.scope, id, evaluated.rows.map(rowUpdate), ctx.actorId);
      await this.backend.repository.updateBatch(tx, ctx.scope, id, { columnMap, counts: evaluated.counts }, ctx.actorId);
      await ctx.audit({
        action: 'import.mapping',
        resource: 'data_imports',
        recordId: id,
        summary: `Mapeamento das colunas alterado: ${evaluated.counts.valid} válidas, ${evaluated.counts.invalid} com erro, ${evaluated.counts.duplicates} duplicadas.`,
        before: { columnMap: batch.columnMap.map(({ column, field }) => ({ column, field })), ...batch.counts },
        after: { columnMap: columnMap.map(({ column, field }) => ({ column, field })), ...evaluated.counts },
        scope: ctx.scope,
      }, this.backend.auditTransaction(tx), tx);
    });
    return { batchId: id, status: 'previa', detectedSource: batch.source, columnMap, counts: evaluated.counts, sampleErrors: sampleErrors(evaluated.rows) };
  }

  async commit(ctx: ImportContext<Tx>, id: string, options: { duplicateMode: ImportDuplicateMode; idempotencyKey: string } & Pick<ImportRecordDecisions, 'canUpdate'>): Promise<ImportCommitResponse> {
    const claimed = await this.claimCommit(ctx, id, options.idempotencyKey, options.duplicateMode);
    if ('replayed' in claimed) return claimed.replayed;
    const batch = claimed.batch;
    const writer = this.writer(batch.target);
    let failure: { code: string; message: string } | undefined;

    for (;;) {
      const page = await this.backend.repository.listRows(ctx.scope, id, { statuses: ['valida', 'duplicada'], page: 1, pageSize: IMPORT_LIMITS.blockSize });
      if (page.items.length === 0) break;
      try {
        await this.commitBlock(ctx, batch, writer, page.items, options);
      } catch (error) {
        failure = {
          code: error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'IMPORT_BLOCK_FAILED',
          message: 'Um bloco de linhas não foi gravado (nada dele ficou pela metade). Grave de novo para tentar o que faltou.',
        };
        break;
      }
    }
    const result = await this.finishCommit(ctx, batch, options.duplicateMode, failure);
    if (result.created + result.updated > 0) await this.announceCommit(ctx.scope, batch.target);
    return result;
  }

  /** FECHO-W7: a importação já está gravada e fechada; o aviso da estatística falhar só vai para o registro da API. */
  private async announceCommit(scope: ImportScope, target: ImportTarget): Promise<void> {
    try {
      await this.backend.announceCommit?.(scope, target);
    } catch (error) {
      this.onAnnounceFailure(error);
    }
  }

  async undo(ctx: ImportContext<Tx>, id: string, options: Pick<ImportRecordDecisions, 'canRemove'>): Promise<ImportUndoResult> {
    const claimed = await this.backend.transaction(ctx.scope, async (tx) => {
      const batch = await this.backend.repository.lockBatch(tx, ctx.scope, id);
      if (!batch) throw new ImportError('IMPORT_BATCH_NOT_FOUND');
      if (batch.status === 'desfeita') return { done: batch.undoResult ?? { removed: 0, kept: 0, keptReasons: [], updatedNotReverted: 0 } };
      if (batch.status === 'processando' && !this.isStale(batch)) throw new ImportError('IMPORT_IN_PROGRESS');
      if (batch.status === 'previa') {
        const result: ImportUndoResult = { removed: 0, kept: 0, keptReasons: [], updatedNotReverted: 0 };
        await this.backend.repository.updateBatch(tx, ctx.scope, id, { status: 'desfeita', undoResult: result }, ctx.actorId);
        await ctx.audit(undoEvent(ctx, batch, result), this.backend.auditTransaction(tx), tx);
        return { done: result };
      }
      await this.backend.repository.updateBatch(tx, ctx.scope, id, { status: 'processando' }, ctx.actorId);
      return { batch };
    });
    if ('done' in claimed) return claimed.done;

    const batch = claimed.batch;
    const writer = this.writer(batch.target);
    let removed = 0;
    const keptReasons: ImportKeptReason[] = [];
    for (let page = 1; ; page += 1) {
      const created = await this.backend.repository.listRows(ctx.scope, id, { statuses: ['criada'], page, pageSize: IMPORT_LIMITS.blockSize });
      if (created.items.length === 0) break;
      const ids = created.items.map((row) => row.recordId).filter((value): value is string => value !== null);
      const alive = await writer.getMany(ctx.scope, ids);
      const candidates: Array<{ rowNumber: number; recordId: string; record: Record<string, unknown> }> = [];
      for (const row of created.items) {
        const existing = row.recordId ? alive.get(row.recordId) : undefined;
        if (!existing) continue;
        if (!options.canRemove(existing)) {
          keptReasons.push({ rowNumber: row.rowNumber, recordId: existing.id, reason: 'SEM_PERMISSAO', message: 'Você não pode excluir este cadastro: ficou como está. Peça a quem pode excluir.' });
        } else {
          candidates.push({ rowNumber: row.rowNumber, recordId: existing.id, record: recordOf(row) });
        }
      }
      if (candidates.length > 0) {
        // F2-FIX17 (M-2): "em uso" é conferido DENTRO da transação que remove, com o registro travado pelo
        // repositório. Antes a conferência rodava fora: uma venda gravada no meio derrubava o bloco inteiro
        // (guarda do banco) ou deixava cadastro em uso excluído. O que entrou em uso fica, com o motivo.
        const outcome = await this.backend.transaction(ctx.scope, async (tx) => {
          const inUse: Array<{ rowNumber: number; recordId: string }> = [];
          let count = 0;
          await writer.lockForRemoval?.(tx, ctx.scope, candidates.map((candidate) => candidate.recordId));
          for (const candidate of candidates) {
            if (await writer.isReferenced(ctx.scope, candidate.recordId, tx, candidate.record)) {
              inUse.push({ rowNumber: candidate.rowNumber, recordId: candidate.recordId });
              continue;
            }
            // F3-C7: o financeiro estorna/cancela pelo serviço do razão, com perfil e trilha na mesma transação.
            await writer.remove(tx, ctx.scope, candidate.recordId, ctx.actorId, this.writeOptions(ctx, tx, candidate.record));
            count += 1;
          }
          if (count > 0) await this.backend.repository.updateBatch(tx, ctx.scope, id, {}, ctx.actorId);
          return { count, inUse };
        });
        for (const kept of outcome.inUse) keptReasons.push({ ...kept, reason: 'EM_USO', message: writer.inUseMessage });
        removed += outcome.count;
      }
      if (created.items.length < IMPORT_LIMITS.blockSize) break;
    }
    const counts = await this.backend.repository.countRows(ctx.scope, id);
    keptReasons.sort((left, right) => left.rowNumber - right.rowNumber);
    const result: ImportUndoResult = { removed, kept: keptReasons.length, keptReasons, updatedNotReverted: counts.atualizada };
    await this.backend.transaction(ctx.scope, async (tx) => {
      await this.backend.repository.updateBatch(tx, ctx.scope, id, { status: 'desfeita', undoResult: result }, ctx.actorId);
      await ctx.audit(undoEvent(ctx, batch, result), this.backend.auditTransaction(tx), tx);
    });
    return result;
  }

  /* ---------------------------------------------------------------------------------------------- */

  private isStale(batch: ImportBatch): boolean {
    return this.now() - Date.parse(batch.updatedAt) > STALE_PROCESSING_MS;
  }

  private async claimCommit(ctx: ImportContext<Tx>, id: string, key: string, duplicateMode: ImportDuplicateMode)
    : Promise<{ batch: ImportBatch } | { replayed: ImportCommitResponse }> {
    const counts = await this.backend.repository.countRows(ctx.scope, id);
    return this.backend.transaction(ctx.scope, async (tx) => {
      const batch = await this.backend.repository.lockBatch(tx, ctx.scope, id);
      if (!batch) throw new ImportError('IMPORT_BATCH_NOT_FOUND');
      if (batch.status === 'desfeita') throw new ImportError('IMPORT_UNDONE');
      // F2-FIX9: a mesma chave só devolve o resultado guardado quando não há o que tentar de novo
      // (concluída, ou parcial/falha sem linha pendente). Com linha pendente, "grave de novo" retoma.
      const pending = counts.valida + counts.duplicada > 0;
      if (batch.commitKey === key && batch.commitResult && batch.status !== 'processando' && (batch.status === 'concluida' || !pending)) {
        return { replayed: { ...batch.commitResult, batchId: id, replayed: true } };
      }
      if (batch.status === 'processando' && !this.isStale(batch)) throw new ImportError('IMPORT_IN_PROGRESS');
      if (batch.status === 'concluida') throw new ImportError('IMPORT_ALREADY_COMMITTED');
      // F2-FIX9: lote parado em `processando` (o processo caiu depois do último bloco, antes do fecho)
      // e sem linha pendente é retomado só para fechar com o que já foi gravado.
      if (!pending && batch.status !== 'processando') throw new ImportError('IMPORT_NOTHING_TO_COMMIT');
      const claimed = await this.backend.repository.updateBatch(tx, ctx.scope, id, { status: 'processando', commitKey: key, duplicateMode }, ctx.actorId);
      return { batch: claimed };
    });
  }

  private async commitBlock(
    ctx: ImportContext<Tx>,
    batch: ImportBatch,
    writer: ImportTargetWriter<Tx>,
    rows: readonly ImportRow[],
    options: { duplicateMode: ImportDuplicateMode } & Pick<ImportRecordDecisions, 'canUpdate'>,
  ): Promise<void> {
    const keys = rows.filter((row) => !isSheetDuplicate(row)).map((row) => rowKey(row)).filter((key): key is string => key !== null);
    const existing = keys.length > 0 ? await writer.findExisting(ctx.scope, keys) : new Map<string, ExistingRecord>();
    await this.backend.transaction(ctx.scope, async (tx) => {
      const updates: ImportRowUpdate[] = [];
      const toCreate: ImportRow[] = [];
      for (const row of rows) {
        const key = rowKey(row);
        const match = key === null ? undefined : existing.get(key);
        if (isSheetDuplicate(row) || row.normalized === null) {
          updates.push({ ...rowUpdate(row), status: 'pulada' });
        } else if (match) {
          const errors = row.errors.filter((error) => error.code !== 'duplicate_database');
          const duplicate: RowError = { column: duplicateColumn(row), field: null, code: 'duplicate_database', message: 'Já existe na empresa com a mesma chave.' };
          if (options.duplicateMode === 'pular') {
            updates.push({ ...rowUpdate(row), status: 'pulada', errors: [...errors, duplicate] });
          } else if (match.immutable) {
            // F3-C7: título do financeiro não se atualiza por planilha.
            updates.push({ ...rowUpdate(row), status: 'pulada', errors: [...errors, { ...duplicate, message: match.immutable.message }] });
          } else if (match.variant) {
            updates.push({ ...rowUpdate(row), status: 'pulada', errors: [...errors, { ...duplicate, message: 'O código é de uma variação: atualize pela tela do item.' }] });
          } else if (!options.canUpdate(match)) {
            updates.push({ ...rowUpdate(row), status: 'pulada', errors: [...errors, { ...duplicate, message: 'Você não pode alterar o cadastro que já existe: a linha foi pulada.' }] });
          } else {
            await writer.update(tx, ctx.scope, match, recordOf(row), ctx.actorId);
            updates.push({ ...rowUpdate(row), status: 'atualizada', recordId: match.id });
          }
        } else {
          toCreate.push(row);
        }
      }
      if (toCreate.length > 0) {
        const ids = await writer.createMany(tx, ctx.scope, toCreate.map(recordOf), ctx.actorId, batch.id, this.writeOptions(ctx, tx));
        toCreate.forEach((row, index) => updates.push({ ...rowUpdate(row), status: 'criada', errors: [], recordId: ids[index]! }));
      }
      await this.backend.repository.updateRows(tx, ctx.scope, batch.id, updates, ctx.actorId);
      // Sinal de vida do lote em `processando` (o lote parado há muito tempo pode ser retomado).
      await this.backend.repository.updateBatch(tx, ctx.scope, batch.id, {}, ctx.actorId);
    });
  }

  private async finishCommit(ctx: ImportContext<Tx>, batch: ImportBatch, duplicateMode: ImportDuplicateMode, failure: { code: string; message: string } | undefined): Promise<ImportCommitResponse> {
    const counts = await this.backend.repository.countRows(ctx.scope, batch.id);
    const failed = counts.valida + counts.duplicada;
    const done = counts.criada + counts.atualizada;
    const status = failure ? (done > 0 ? 'parcial' : 'falhou') : 'concluida';
    const result: ImportCommitResult = {
      status,
      created: counts.criada,
      updated: counts.atualizada,
      skipped: counts.pulada,
      failed: failure ? failed : 0,
      duplicateMode,
      ...(failure ? { failure } : {}),
    };
    await this.backend.transaction(ctx.scope, async (tx) => {
      await this.backend.repository.updateBatch(tx, ctx.scope, batch.id, {
        status, createdCount: counts.criada, updatedCount: counts.atualizada, commitResult: result,
      }, ctx.actorId);
      await ctx.audit({
        action: 'import.commit',
        resource: 'data_imports',
        recordId: batch.id,
        summary: `Importação de ${batch.target} gravada: ${result.created} criados, ${result.updated} atualizados, ${result.skipped} pulados${failure ? `, ${result.failed} não gravados` : ''}.`,
        after: { target: batch.target, status, created: result.created, updated: result.updated, skipped: result.skipped, failed: result.failed, duplicateMode },
        scope: ctx.scope,
      }, this.backend.auditTransaction(tx), tx);
    });
    return { ...result, batchId: batch.id, replayed: false };
  }

  private mergeMapping(batch: ImportBatch, entries: ReadonlyArray<{ column: number; field: string | null }>): ColumnMapEntry[] {
    // E2: além dos campos do modelo, os campos auxiliares da origem (ex.: CNPJ separado na Conta Azul).
    const auxiliary = sourceAuxiliaryFields(batch.source, batch.target);
    const fields = new Set([...templateColumns(batch.target).map((column) => column.field), ...auxiliary.map((column) => column.field)]);
    const map = batch.columnMap.map((entry) => ({ ...entry }));
    for (const entry of entries) {
      const current = map.find((item) => item.column === entry.column);
      if (!current) throw new ImportError('IMPORT_MAPPING_INVALID', `A coluna ${entry.column + 1} não existe nesta planilha. Revise o mapeamento.`);
      if (entry.field !== null && !fields.has(entry.field)) throw new ImportError('IMPORT_MAPPING_INVALID', `Campo desconhecido: ${entry.field}. Escolha um campo da lista.`);
      current.field = entry.field;
    }
    const seen = new Set<string>();
    for (const entry of map) {
      if (entry.field === null) continue;
      if (seen.has(entry.field)) {
        const label = auxiliary.find((column) => column.field === entry.field)?.label ?? fieldLabel(batch.target, entry.field);
        throw new ImportError('IMPORT_MAPPING_INVALID', `O campo ${label} está em mais de uma coluna. Deixe só uma.`);
      }
      seen.add(entry.field);
    }
    return map;
  }

  /** Normaliza cada linha, marca fórmula, coluna obrigatória ausente e duplicado (planilha e cadastro). */
  private async evaluate(
    scope: ImportScope,
    target: ImportTarget,
    source: ImportSource,
    columnMap: readonly ColumnMapEntry[],
    rows: ReadonlyArray<{ rowNumber: number; raw: string[]; formulaColumns: number[] }>,
    request: ImportContextRequest,
  ): Promise<Evaluated> {
    const definition = TARGETS[target];
    const writer = this.writer(target);
    const transform = getSourceDefinition(source)?.transform;
    const mapped = columnMap.filter((entry) => entry.field !== null);
    const missing = templateColumns(target).filter((column) => column.required && !mapped.some((entry) => entry.field === column.field));
    const seen = new Map<string, number>();
    const evaluated: Array<ImportRow & { key: string | null; keyLabel: string; keyColumn: string | null }> = [];

    // 1ª passada: mapeia e traduz; (F3-C7) o gravador lê a empresa uma vez com as linhas mapeadas; 2ª:
    // normaliza (puro, com o que foi lido); 3ª: confere os códigos fiscais de uma vez; 4ª: estado e duplicados.
    const mappedRows: Array<{ row: (typeof rows)[number]; errors: RowError[]; values: ReadonlyMap<string, CellValue> }> = [];
    for (const row of rows) {
      const values = new Map<string, CellValue>();
      const errors: RowError[] = missing.map((column) => ({
        column: null, field: column.field, code: 'required', message: `falta a coluna ${column.label}. Ajuste o mapeamento das colunas ou use o modelo do DZ23.`,
      }));
      for (const entry of mapped) {
        const value = row.raw[entry.column] ?? '';
        if (row.formulaColumns.includes(entry.column)) {
          errors.push({ column: entry.header, field: entry.field, code: 'formula', message: FORMULA_MESSAGE });
          continue;
        }
        values.set(entry.field!, { value, column: entry.header });
      }
      let rowValues: ReadonlyMap<string, CellValue> = values;
      if (transform) {
        // E2: tradução da linha pela origem (junta colunas, traduz códigos), antes da regra do destino.
        const translated = transform(Object.fromEntries(values), target);
        errors.push(...translated.errors);
        rowValues = new Map(Object.entries(translated.row));
      }
      mappedRows.push({ row, errors, values: rowValues });
    }
    const context = writer.context ? await writer.context(scope, mappedRows.map((entry) => entry.values), request) : undefined;
    const prepared: Array<{ row: (typeof rows)[number]; errors: RowError[]; values: ReadonlyMap<string, CellValue>; outcome: ReturnType<ImportTargetDefinition['normalize']> }> = [];
    for (const { row, errors, values: rowValues } of mappedRows) {
      const outcome = definition.normalize(rowValues, context);
      errors.push(...outcome.errors);
      prepared.push({ row, errors, values: rowValues, outcome });
    }

    await this.checkFiscalCodes(scope, definition, prepared);

    for (const { row, errors, outcome } of prepared) {
      let status: ImportRowStatus = errors.length > 0 ? 'invalida' : 'valida';
      // FIX9: só linha válida reserva a chave. Uma linha inválida com o mesmo documento/SKU não pode
      // fazer a primeira válida virar "duplicada na planilha" (e ser pulada na gravação).
      if (outcome.key !== null && status === 'valida') {
        const first = seen.get(outcome.key);
        if (first === undefined) {
          seen.set(outcome.key, row.rowNumber);
        } else {
          status = 'duplicada';
          errors.push({ column: outcome.keyColumn, field: null, code: 'duplicate_sheet', message: `repete o ${outcome.keyLabel} da linha ${first}. A linha será pulada.` });
        }
      }
      evaluated.push({
        rowNumber: row.rowNumber, status, errors, raw: row.raw, formulaColumns: row.formulaColumns,
        normalized: status === 'valida' || status === 'duplicada' ? outcome.normalized : null, recordId: null,
        key: outcome.key, keyLabel: outcome.keyLabel, keyColumn: outcome.keyColumn,
      });
    }

    const candidates = evaluated.filter((row) => row.status === 'valida' && row.key !== null);
    if (candidates.length > 0) {
      const existing = await writer.findExisting(scope, [...new Set(candidates.map((row) => row.key!))]);
      for (const row of candidates) {
        if (!existing.has(row.key!)) continue;
        row.status = 'duplicada';
        row.errors.push({
          column: row.keyColumn, field: null, code: 'duplicate_database',
          message: `Já existe um cadastro com este ${row.keyLabel}. Na gravação, escolha pular ou atualizar.`,
        });
      }
    }
    const rowsOut: ImportRow[] = evaluated.map(({ key, keyLabel: _label, keyColumn: _column, ...row }) => ({
      ...row,
      normalized: row.normalized === null ? null : { ...row.normalized, ...(key ? { _key: key } : {}) },
    }));
    return { rows: rowsOut, counts: countsOf(rowsOut) };
  }

  /**
   * F2-FIX15 (item 37): NCM e CEST das linhas ainda sem erro conferidos na tabela oficial (A5), cada
   * código distinto uma vez. Fora da tabela ou de vigência hoje: erro da linha, na coluna do código.
   * Tabela do tipo ainda não carregada: só o formato (como a tela do item). Sem `fiscal` no backend:
   * nada a conferir. Falha da consulta sobe (a prévia não sai com conferência pela metade).
   */
  private async checkFiscalCodes(
    scope: ImportScope,
    definition: ImportTargetDefinition,
    prepared: ReadonlyArray<{ errors: RowError[]; values: ReadonlyMap<string, CellValue>; outcome: ReturnType<ImportTargetDefinition['normalize']> }>,
  ): Promise<void> {
    const fiscal = this.backend.fiscal;
    if (!fiscal || !definition.fiscalCodes) return;
    const tables = new Map<string, boolean>();
    const verdicts = new Map<string, 'ok' | 'unknown' | 'expired'>();
    // F4-B6: a consulta fiscal é pela data (o serviço não assume "hoje"); a importação confere no dia de hoje de
    // Brasília (mesma convenção dos alvos de importação do financeiro), com o relógio injetado do serviço.
    // F4-H5 (F3 B1): o dia de hoje da EMPRESA (fuso dela), não o de Brasília.
    const timeZone = await this.backend.transaction(scope, (tx) => businessTimeZoneOf(this.backend.repository, tx, scope));
    const on = businessToday(new Date(this.now()), timeZone);
    for (const entry of prepared) {
      if (entry.errors.length > 0 || entry.outcome.normalized === null) continue;
      for (const item of definition.fiscalCodes(entry.outcome.normalized)) {
        if (!tables.has(item.type)) tables.set(item.type, await fiscal.hasTable({ tenantId: scope.tenantId }, item.type));
        if (!tables.get(item.type)) continue;
        const cacheKey = `${item.type}:${item.code}`;
        let verdict = verdicts.get(cacheKey);
        if (verdict === undefined) {
          try {
            verdict = (await fiscal.lookup({ tenantId: scope.tenantId }, { type: item.type, code: item.code, on })).valid ? 'ok' : 'expired';
          } catch (error) {
            if ((error as { code?: unknown } | null)?.code !== 'FISCAL_CODE_NOT_FOUND') throw error;
            verdict = 'unknown';
          }
          verdicts.set(cacheKey, verdict);
        }
        if (verdict === 'ok') continue;
        const shown = formatFiscalCode(item.type, item.code);
        entry.errors.push(verdict === 'unknown'
          ? { column: entry.values.get(item.field)?.column ?? null, field: item.field, code: 'fiscal_unknown', message: `${item.label} ${shown} não existe na tabela oficial. Confira os dígitos ou busque o código pela descrição.` }
          : { column: entry.values.get(item.field)?.column ?? null, field: item.field, code: 'fiscal_expired', message: `${item.label} ${shown} não vale mais na tabela oficial. Use o código atual (busque pela descrição).` });
      }
    }
  }

  private async *allRows(scope: ImportScope, id: string, statuses?: ImportRowStatus[]): AsyncGenerator<ImportRow> {
    for (let page = 1; ; page += 1) {
      const result = await this.backend.repository.listRows(scope, id, { ...(statuses ? { statuses } : {}), page, pageSize: IMPORT_LIMITS.blockSize });
      for (const row of result.items) yield row;
      if (result.items.length < IMPORT_LIMITS.blockSize) return;
    }
  }
}

function contextRequest<Tx>(ctx: ImportContext<Tx>): ImportContextRequest {
  return { actorId: ctx.actorId, ...(ctx.access ? { access: ctx.access } : {}) };
}

function rowKey(row: ImportRow): string | null {
  const key = row.normalized?._key;
  return typeof key === 'string' ? key : null;
}

function duplicateColumn(row: ImportRow): string | null {
  return row.errors.find((error) => error.code === 'duplicate_database')?.column ?? null;
}

function rowUpdate(row: ImportRow): ImportRowUpdate {
  return { rowNumber: row.rowNumber, status: row.status, errors: row.errors, normalized: row.normalized, recordId: row.recordId };
}

function undoEvent<Tx>(ctx: ImportContext<Tx>, batch: ImportBatch, result: ImportUndoResult): AuditEvent {
  return {
    action: 'import.undo',
    resource: 'data_imports',
    recordId: batch.id,
    summary: `Importação de ${batch.target} desfeita: ${result.removed} removidos, ${result.kept} mantidos${result.updatedNotReverted > 0 ? `, ${result.updatedNotReverted} atualizados (não se desfaz)` : ''}.`,
    after: { target: batch.target, removed: result.removed, kept: result.kept, updatedNotReverted: result.updatedNotReverted },
    scope: ctx.scope,
  };
}

/** Célula do CSV: aspas quando precisa; valor que uma planilha executaria (= + - @) sai com apóstrofo. */
function csvCell(value: string): string {
  const safe = isFormulaLike(value) ? `'${value}` : value;
  return /[";\r\n]/u.test(safe) ? `"${safe.replace(/"/gu, '""')}"` : safe;
}

/** O registro normalizado sem a chave interna de duplicidade. */
function recordOf(row: ImportRow): Record<string, unknown> {
  const { _key: _ignored, ...record } = row.normalized ?? {};
  return record;
}
