import { IMPORT_TARGETS } from '../import.types.js';
import { normalizeHeader } from '../templates.js';

import type { ImportSource, ImportTarget, RowError } from '../import.types.js';
import type { CellValue } from '../targets/target.js';

/**
 * F2-E2: contrato de uma origem (outro ERP) da importação.
 *
 * Cada origem descreve, por destino, o LAYOUT da planilha que o sistema exporta ou usa de modelo:
 * qual cabeçalho vira qual campo do DZ23, quais cabeçalhos o DZ23 não importa (estoque, peso, código
 * interno...) e a ASSINATURA — cabeçalhos que só aquele sistema usa. Sem a assinatura a origem não é
 * detectada (evita chamar de "Bling" uma planilha qualquer com Nome e CEP).
 *
 * `transform` roda na linha já mapeada (campo → célula), antes da regra do destino da E1: junta
 * colunas que o DZ23 tem como uma só (CPF e CNPJ da Conta Azul), traduz códigos ("S"/"N" → tipo de
 * pessoa) e devolve erro na coluna certa quando a linha não pode entrar como está. Nunca descarta
 * dado em silêncio. A regra do destino (E1) continua decidindo o que vale.
 */
export type ErpImportSource = Extract<ImportSource, 'conta_azul' | 'bling' | 'omie' | 'tiny'>;

/** Linha mapeada: campo (do DZ23 ou auxiliar da origem) → valor e cabeçalho de onde veio. */
export type SourceRow = Record<string, CellValue>;

export interface SourceTransformResult {
  row: SourceRow;
  errors: RowError[];
}

/** Campo que só existe na origem (ex.: o CNPJ separado do CPF) e que o `transform` consome. */
export interface AuxiliaryField {
  field: string;
  label: string;
}

export interface SourceLayout {
  /** Campo do DZ23 ou auxiliar → cabeçalhos aceitos, como aparecem no arquivo do sistema. */
  fields: Readonly<Record<string, readonly string[]>>;
  /** Cabeçalhos do layout que o DZ23 não importa: contam na detecção e nunca são mapeados. */
  ignored?: readonly string[];
  /** Padrões de cabeçalho ignorado (ex.: "Imagem 1" … "Imagem 10"). */
  ignoredPatterns?: readonly RegExp[];
  /** Cabeçalhos que só este sistema usa: sem pelo menos um deles, a origem não é detectada. */
  signature: readonly string[];
  auxiliary?: readonly AuxiliaryField[];
}

export interface ImportSourceDefinition {
  id: ErpImportSource;
  label: string;
  /** Destinos com layout (calculado de `layouts` por `defineSource`). */
  targets: readonly ImportTarget[];
  /** Páginas públicas de ajuda do sistema de onde saiu o layout. */
  documentation: readonly string[];
  layouts: Readonly<Partial<Record<ImportTarget, SourceLayout>>>;
  transform?(row: SourceRow, target: ImportTarget): SourceTransformResult;
}

/** Monta a origem com a lista de destinos tirada dos layouts (na ordem de IMPORT_TARGETS). */
export function defineSource(definition: Omit<ImportSourceDefinition, 'targets'>): ImportSourceDefinition {
  const targets = IMPORT_TARGETS.filter((target) => definition.layouts[target] !== undefined);
  return Object.freeze({ ...definition, targets });
}

/** Cabeçalho (normalizado) → campo, na ordem do layout. */
export function headerIndex(layout: SourceLayout): Map<string, string> {
  const index = new Map<string, string>();
  for (const [field, headers] of Object.entries(layout.fields)) {
    for (const header of headers) {
      const key = normalizeHeader(header);
      if (key !== '' && !index.has(key)) index.set(key, field);
    }
  }
  return index;
}

export function isIgnoredHeader(layout: SourceLayout, header: string): boolean {
  const key = normalizeHeader(header);
  if (key === '') return false;
  if ((layout.ignored ?? []).some((ignored) => normalizeHeader(ignored) === key)) return true;
  return (layout.ignoredPatterns ?? []).some((pattern) => pattern.test(key));
}

/** O cabeçalho pertence ao layout (mapeado ou ignorado)? */
export function isKnownHeader(layout: SourceLayout, header: string): boolean {
  return headerIndex(layout).has(normalizeHeader(header)) || isIgnoredHeader(layout, header);
}

/* ------------------------------------------------------------------------------------------------
 * Ajudantes dos `transform`
 * ---------------------------------------------------------------------------------------------- */

export function cellText(row: SourceRow, field: string): string | undefined {
  const value = row[field]?.value.trim();
  return value === undefined || value === '' ? undefined : value;
}

/** Sem acento, minúsculo, sem espaço sobrando. */
export function plain(value: string): string {
  return value.normalize('NFD').replace(/[̀-ͯ]/gu, '').toLowerCase().trim();
}

/** "0 - Nacional, exceto…" → "0" (a origem da mercadoria vem com a descrição em alguns sistemas). */
export function originCode(row: SourceRow): void {
  const raw = cellText(row, 'origin');
  const match = raw === undefined ? null : /^([0-8])\s*(?:[-–—:.]|$)/u.exec(raw);
  if (raw !== undefined && match && match[1] !== raw) row.origin = { ...row.origin!, value: match[1]! };
}

/** Tira os campos auxiliares da linha (a regra do destino não os conhece). */
export function dropAuxiliary(row: SourceRow, fields: readonly string[]): void {
  for (const field of fields) delete row[field];
}
