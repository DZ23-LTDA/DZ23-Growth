import { autoColumnMap, normalizeHeader } from '../templates.js';
import { IMPORT_SOURCE_DEFINITIONS, detectSource, scoreSource } from './detect-source.js';
import { headerIndex, isIgnoredHeader } from './source.js';

import type { ColumnMapEntry, ImportSource, ImportTarget } from '../import.types.js';
import type { AuxiliaryField, ImportSourceDefinition, SourceLayout } from './source.js';

/**
 * F2-E2: origens da importação além do modelo do DZ23 — Conta Azul, Bling, Omie e Tiny (este só
 * para produtos). O motor da E1 (`ImportService`) usa daqui:
 *   - `locateHeader`: o cabeçalho nas 5 primeiras linhas (modelos com título em cima);
 *   - `detectSource`: a origem pelo cabeçalho (ou `null` → mapeamento manual);
 *   - `sourceColumnMap`: o mapeamento automático (layout da origem primeiro, apelidos do DZ23 depois);
 *   - `sourceFields`/`transformRow`: campos auxiliares da origem e a tradução da linha.
 * Fontes e o que não foi conferido: nos arquivos de cada origem e em evidencias/F02/E2.
 */
export { IMPORT_SOURCE_DEFINITIONS, MIN_SOURCE_CONFIDENCE, detectSource } from './detect-source.js';
export type { SourceDetection } from './detect-source.js';
export type { AuxiliaryField, ErpImportSource, ImportSourceDefinition, SourceLayout, SourceRow, SourceTransformResult } from './source.js';

/** Linhas do topo onde o cabeçalho pode estar (título e instruções do modelo em cima). */
export const HEADER_SEARCH_ROWS = 5;

export function getSourceDefinition(id: ImportSource): ImportSourceDefinition | undefined {
  return IMPORT_SOURCE_DEFINITIONS.find((definition) => definition.id === id);
}

/** F3-C7: destinos que a origem conhece (layout publicado); vazio para `dz23`/`planilha`. */
export function getImportSourceTargets(id: ImportSource): readonly ImportTarget[] {
  return getSourceDefinition(id)?.targets ?? [];
}

export function sourceLayout(id: ImportSource, target: ImportTarget): SourceLayout | undefined {
  return getSourceDefinition(id)?.layouts[target];
}

/** Campos auxiliares que a origem aceita no mapeamento deste destino. */
export function sourceAuxiliaryFields(id: ImportSource, target: ImportTarget): readonly AuxiliaryField[] {
  return sourceLayout(id, target)?.auxiliary ?? [];
}

/**
 * Mapeamento automático: o layout da origem decide primeiro; coluna sem campo e que a origem não
 * manda ignorar ganha o apelido genérico do DZ23 (E1); um campo vem de uma coluna só.
 */
export function sourceColumnMap(id: ImportSource, target: ImportTarget, header: readonly string[]): ColumnMapEntry[] {
  const layout = sourceLayout(id, target);
  if (!layout) return autoColumnMap(target, header);
  const index = headerIndex(layout);
  const used = new Set<string>();
  const entries: ColumnMapEntry[] = header.map((text, column) => {
    const candidate = index.get(normalizeHeader(text));
    const field = candidate !== undefined && !used.has(candidate) ? candidate : null;
    if (field) used.add(field);
    return { column, header: text, field };
  });
  for (const entry of entries) {
    if (entry.field !== null || isIgnoredHeader(layout, entry.header)) continue;
    const generic = autoColumnMap(target, [entry.header])[0]?.field ?? null;
    if (generic !== null && !used.has(generic)) {
      entry.field = generic;
      used.add(generic);
    }
  }
  return entries;
}

/**
 * Índice (0 = primeira linha) do cabeçalho. Sem origem escolhida: a primeira das 5 linhas do topo
 * que for reconhecida (DZ23 ou ERP). Com ERP escolhido: a primeira que o layout dele reconhece.
 * Nada reconhecido (ou planilha DZ23/qualquer escolhida) → a primeira linha, como na E1.
 */
export function locateHeader(rows: ReadonlyArray<{ cells: readonly string[] }>, target: ImportTarget, source?: ImportSource): number {
  const definition = source === undefined ? undefined : getSourceDefinition(source);
  if (source !== undefined && !definition) return 0;
  const limit = Math.min(HEADER_SEARCH_ROWS, rows.length);
  for (let index = 0; index < limit; index += 1) {
    const cells = rows[index]!.cells;
    const found = definition ? scoreSource(definition, target, cells, false) !== null : detectSource(cells, target) !== null;
    if (found) return index;
  }
  return 0;
}
