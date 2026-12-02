import type { FiscalCodeType } from '../../../../shared/src/fiscal-codes.js';
import { MoneyError, toCents } from '../../../../shared/src/money.js';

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

export interface ImportTargetDefinition {
  readonly target: ImportTarget;
  /** Gravador usado: pessoas ou catálogo. */
  readonly writer: 'parties' | 'catalog';
  normalize(values: RowValues): NormalizeOutcome;
  /** F2-FIX15: códigos fiscais do registro normalizado que a tabela oficial confere (catálogo). */
  fiscalCodes?(normalized: Record<string, unknown>): ImportFiscalCode[];
}

/** F2-FIX15: a mesma consulta da tela do item (FiscalReferenceService da A5). */
export interface ImportFiscalChecker {
  hasTable(scope: { tenantId: string }, type: FiscalCodeType): Promise<boolean>;
  /** Código exato; lança (404 FISCAL_CODE_NOT_FOUND) quando não está na tabela. */
  lookup(scope: { tenantId: string }, input: { type: FiscalCodeType; code: string }): Promise<{ code: string; description: string; valid: boolean }>;
}

/** Registro que já existe na empresa com a mesma chave. */
export interface ExistingRecord {
  id: string;
  ownerId: string;
  /** Pessoas: papéis atuais (a permissão de editar depende deles). */
  roles?: readonly string[];
  /** Catálogo: a chave bate numa variação (não se atualiza pela importação). */
  variant?: boolean;
}

export interface ImportTargetWriter<Tx> {
  /** Mensagem do "ficou porque está em uso" no desfazer. */
  readonly inUseMessage: string;
  findExisting(scope: ImportScope, keys: readonly string[]): Promise<Map<string, ExistingRecord>>;
  /** Cria na ordem recebida e devolve os ids na mesma ordem. */
  createMany(tx: Tx, scope: ImportScope, records: readonly Record<string, unknown>[], actorId: string, batchId: string): Promise<string[]>;
  update(tx: Tx, scope: ImportScope, existing: ExistingRecord, record: Record<string, unknown>, actorId: string): Promise<void>;
  /** Registros vivos (não excluídos) entre os ids pedidos. */
  getMany(scope: ImportScope, ids: readonly string[]): Promise<Map<string, ExistingRecord>>;
  /**
   * Em uso (venda, contrato, kit...). F2-FIX17: no desfazer, chamado DENTRO da transação da remoção (`tx`),
   * com o registro travado — o que entrou em uso entre a listagem e a remoção fica.
   */
  isReferenced(scope: ImportScope, id: string, tx?: Tx): Promise<boolean>;
  remove(tx: Tx, scope: ImportScope, id: string, actorId: string): Promise<void>;
}

export interface ImportBackendWriters<Tx> {
  parties: ImportTargetWriter<Tx>;
  catalog: ImportTargetWriter<Tx>;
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
