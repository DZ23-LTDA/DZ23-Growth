import type { FiscalCodeType } from '../../../../shared/src/fiscal-codes.js';
import { MoneyError, toCents } from '../../../../shared/src/money.js';

import type { EffectiveAccess } from '../../../../shared/src/access-control.js';
import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { ImportScope, ImportTarget, RowError } from '../import.types.js';

/**
 * F2-E1: contrato de um destino da importação.
 *   - `ImportTargetDefinition`: regra PURA da linha (texto da planilha → registro normalizado, erros
 *     por coluna, chave de duplicidade). Nada de banco.
 *   - `ImportTargetWriter`: gravação no domínio (pessoas ou catálogo) na transação de quem chama,
 *     com o lote no registro (`importBatchId`). Implementado em `parties/parties.bulk.ts` e
 *     `catalog/catalog.bulk.ts`, sem editar os serviços desses domínios.
 */
export interface CellValue {
  value: string;
  /** Cabeçalho da coluna como está na planilha. */
  column: string;
}

export type RowValues = ReadonlyMap<string, CellValue>;

export interface NormalizeOutcome {
  normalized: Record<string, unknown> | null;
  errors: RowError[];
  /** Chave de duplicidade (documento ou SKU) quando deu para ler; `null` sem chave. */
  key: string | null;
  /** Rótulo da chave para a mensagem ("CPF", "CNPJ", "código (SKU)") e a coluna de onde veio. */
  keyLabel: string;
  keyColumn: string | null;
}

/** F2-FIX15: código fiscal da linha a conferir na tabela oficial (A5). */
export interface ImportFiscalCode {
  /** Campo da planilha (para achar a coluna do erro). */
  field: string;
  type: FiscalCodeType;
  label: string;
  code: string;
}

/** Gravador de cada destino. F3-C7: títulos do financeiro e saldos iniciais das contas. */
export type ImportWriterKind = 'parties' | 'catalog' | 'financeTitles' | 'bankBalances';

export interface ImportTargetDefinition {
  readonly target: ImportTarget;
  /** Gravador usado. */
  readonly writer: ImportWriterKind;
  /**
   * F3-C7: `context` é o que o gravador leu da empresa para a prévia (`ImportTargetWriter.context`):
   * pessoas, categorias, centros, contas, escopo do perfil. Destinos sem leitura ignoram.
   */
  normalize(values: RowValues, context?: unknown): NormalizeOutcome;
  /** F2-FIX15: códigos fiscais do registro normalizado que a tabela oficial confere (catálogo). */
  fiscalCodes?(normalized: Record<string, unknown>): ImportFiscalCode[];
}

/** F2-FIX15: a mesma consulta da tela do item (FiscalReferenceService da A5). */
export interface ImportFiscalChecker {
  hasTable(scope: { tenantId: string }, type: FiscalCodeType): Promise<boolean>;
  /** Código exato na data `on` (AAAA-MM-DD); lança (404 FISCAL_CODE_NOT_FOUND) quando não está na tabela. */
  lookup(scope: { tenantId: string }, input: { type: FiscalCodeType; code: string; on: string }): Promise<{ code: string; description: string; valid: boolean }>;
}

/** Registro que já existe na empresa com a mesma chave. */
export interface ExistingRecord {
  id: string;
  ownerId: string;
  /** Pessoas: papéis atuais (a permissão de editar depende deles). */
  roles?: readonly string[];
  /** Catálogo: a chave bate numa variação (não se atualiza pela importação). */
  variant?: boolean;
  /**
   * F3-C7: registro que a importação nunca atualiza (título do financeiro: valor e baixa só pela tela,
   * com trilha). Com "atualizar", a linha é pulada com esta mensagem.
   */
  immutable?: { message: string };
  /** F3-C7: título do financeiro — direção (recurso de acesso) e se a importação deu baixa nele. */
  finance?: { direction: 'receber' | 'pagar'; settled: boolean };
}

/**
 * F3-C7: o que a gravação passa ao gravador além da transação. `access`: perfil de quem importa (escopo
 * de conta e centro de custo, falha fechada); `audit`: grava o evento na MESMA transação do bloco;
 * `record`: o registro normalizado da linha (o desfazer dos saldos volta ao valor de antes).
 */
export interface ImportWriteOptions {
  access?: EffectiveAccess;
  audit?: (event: AuditEvent) => Promise<void>;
  record?: Record<string, unknown>;
}

/** F3-C7: o que a prévia passa ao gravador para ler a empresa (escopo do perfil e quem importa). */
export interface ImportContextRequest {
  actorId: string;
  access?: EffectiveAccess;
}

export interface ImportTargetWriter<Tx> {
  /** Mensagem do "ficou porque está em uso" no desfazer. */
  readonly inUseMessage: string;
  findExisting(scope: ImportScope, keys: readonly string[]): Promise<Map<string, ExistingRecord>>;
  /**
   * F3-C7: leitura da empresa para normalizar as linhas (uma vez por prévia/remapeamento), com as linhas
   * já mapeadas — o gravador lê só o que elas citam. Sem ele, `normalize` recebe `undefined`.
   */
  context?(scope: ImportScope, rows: readonly RowValues[], request: ImportContextRequest): Promise<unknown>;
  /** Cria na ordem recebida e devolve os ids na mesma ordem. */
  createMany(tx: Tx, scope: ImportScope, records: readonly Record<string, unknown>[], actorId: string, batchId: string, options?: ImportWriteOptions): Promise<string[]>;
  update(tx: Tx, scope: ImportScope, existing: ExistingRecord, record: Record<string, unknown>, actorId: string): Promise<void>;
  /** Registros vivos (não excluídos) entre os ids pedidos. */
  getMany(scope: ImportScope, ids: readonly string[]): Promise<Map<string, ExistingRecord>>;
  /**
   * Em uso (venda, contrato, kit...). F2-FIX17: no desfazer, chamado DENTRO da transação da remoção (`tx`),
   * com o registro travado — o que entrou em uso entre a listagem e a remoção fica.
   */
  isReferenced(scope: ImportScope, id: string, tx?: Tx, record?: Record<string, unknown>): Promise<boolean>;
  /** FIX-F6-RISCO: trava de uma vez, em ordem, tudo o que o bloco do desfazer vai conferir e remover (a ordem das linhas cruza com outras telas). */
  lockForRemoval?(tx: Tx, scope: ImportScope, ids: readonly string[]): Promise<void>;
  remove(tx: Tx, scope: ImportScope, id: string, actorId: string, options?: ImportWriteOptions): Promise<void>;
}

export interface ImportBackendWriters<Tx> {
  parties: ImportTargetWriter<Tx>;
  catalog: ImportTargetWriter<Tx>;
  /** F3-C7: ausentes → 503 IMPORT_TARGET_UNAVAILABLE (ambiente sem o financeiro). */
  financeTitles?: ImportTargetWriter<Tx>;
  bankBalances?: ImportTargetWriter<Tx>;
}

export type ImportAuditTransaction = DatabaseTransaction | undefined;

/* ------------------------------------------------------------------------------------------------
 * Ajudantes da leitura de célula (comuns aos destinos)
 * ---------------------------------------------------------------------------------------------- */

export class RowErrors {
  readonly list: RowError[] = [];

  add(cell: CellValue | undefined, field: string, message: string, code?: RowError['code']): void {
    this.list.push({ column: cell?.column ?? null, field, message, ...(code ? { code } : {}) });
  }
}

export function text(values: RowValues, field: string): string | undefined {
  const value = values.get(field)?.value.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Valor em reais → centavos (A3, estrito). Vazio → undefined; erro vai para a linha. */
export function money(values: RowValues, field: string, errors: RowErrors, options: { allowNegative?: boolean } = {}): number | undefined {
  const raw = text(values, field);
  if (raw === undefined) return undefined;
  const cell = values.get(field);
  try {
    const cents = toCents(raw);
    if (cents < 0 && !options.allowNegative) {
      errors.add(cell, field, 'valor negativo não é aceito. Informe um valor zero ou positivo.');
      return undefined;
    }
    return cents;
  } catch (error) {
    if (error instanceof MoneyError && error.code === 'MONEY_PRECISION') {
      errors.add(cell, field, `valor ambíguo ("${raw}"): use vírgula para os centavos, como 1230,00 ou 1.230,00.`);
    } else if (error instanceof MoneyError && error.code === 'MONEY_OUT_OF_RANGE') {
      errors.add(cell, field, 'valor alto demais. Confira o número.');
    } else {
      errors.add(cell, field, `valor inválido ("${raw}"). Use números, como 39,90.`);
    }
    return undefined;
  }
}

export function integer(values: RowValues, field: string, errors: RowErrors, min: number, max: number, label: string): number | undefined {
  const raw = text(values, field);
  if (raw === undefined) return undefined;
  if (!/^\d{1,6}$/u.test(raw) || Number(raw) < min || Number(raw) > max) {
    errors.add(values.get(field), field, `${label}: use um número inteiro de ${min} a ${max}.`);
    return undefined;
  }
  return Number(raw);
}

export function maxLength(values: RowValues, field: string, errors: RowErrors, limit: number, label: string): string | undefined {
  const value = text(values, field);
  if (value !== undefined && value.length > limit) {
    errors.add(values.get(field), field, `${label} com mais de ${limit} caracteres. Encurte o texto.`);
    return undefined;
  }
  return value;
}

/** Linha com erro de coluna ausente/fórmula/valor → "Linha N, coluna X: mensagem". */
export function rowErrorMessage(rowNumber: number, error: RowError): string {
  return error.column === null ? `Linha ${rowNumber}: ${error.message}` : `Linha ${rowNumber}, coluna ${error.column}: ${error.message}`;
}
