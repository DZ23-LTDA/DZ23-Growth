import { normalizeHeader, templateColumns } from '../templates.js';
import { blingSource } from './bling.js';
import { contaAzulSource } from './conta-azul.js';
import { omieSource } from './omie.js';
import { tinySource } from './tiny.js';
import { isKnownHeader } from './source.js';

import type { ImportSource, ImportTarget } from '../import.types.js';
import type { ImportSourceDefinition } from './source.js';

/**
 * F2-E2: de que sistema veio a planilha, só pelo cabeçalho.
 *
 *   confiança = cabeçalhos preenchidos que o layout conhece ÷ cabeçalhos preenchidos.
 *
 *   - modelo do DZ23: só quando TODO cabeçalho é rótulo do modelo (regra da E1), confiança 1;
 *   - ERP: precisa de ao menos um cabeçalho da ASSINATURA do sistema, 2 cabeçalhos conhecidos e
 *     confiança ≥ 0,6. Empate entre dois ERPs (mesma confiança e mesma quantidade) → `null`: melhor
 *     pedir o mapeamento do que chutar. O modelo do DZ23 ganha o empate.
 *   - nada disso → `null` (a importação usa os apelidos genéricos e a tela pede o mapeamento).
 */
export interface SourceDetection {
  source: ImportSource;
  /** 0 a 1, com duas casas. */
  confidence: number;
}

/** Ordem fixa: é também a ordem da lista de origens na tela. */
export const IMPORT_SOURCE_DEFINITIONS: readonly ImportSourceDefinition[] = Object.freeze([contaAzulSource, blingSource, omieSource, tinySource]);

export const MIN_SOURCE_CONFIDENCE = 0.6;
const MIN_KNOWN_HEADERS = 2;

type Candidate = SourceDetection & { matched: number };

function filledHeaders(headers: readonly string[]): { keys: string[]; originals: string[] } {
  const seen = new Set<string>();
  const originals: string[] = [];
  for (const header of headers) {
    const key = normalizeHeader(header ?? '');
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    originals.push(header);
  }
  return { keys: [...seen], originals };
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Pontuação de uma origem ERP (sem exigir a assinatura quando `requireSignature` é falso). */
export function scoreSource(definition: ImportSourceDefinition, target: ImportTarget, headers: readonly string[], requireSignature = true): Candidate | null {
  const layout = definition.layouts[target];
  const { originals } = filledHeaders(headers);
  if (!layout || originals.length === 0) return null;
  if (requireSignature) {
    const signature = new Set(layout.signature.map(normalizeHeader));
    if (!originals.some((header) => signature.has(normalizeHeader(header)))) return null;
  }
  const matched = originals.filter((header) => isKnownHeader(layout, header)).length;
  const confidence = matched / originals.length;
  if (matched < MIN_KNOWN_HEADERS || confidence < MIN_SOURCE_CONFIDENCE) return null;
  return { source: definition.id, confidence: round(confidence), matched };
}

export function detectSource(headers: readonly string[], target: ImportTarget): SourceDetection | null {
  const { keys } = filledHeaders(headers);
  if (keys.length === 0) return null;

  const labels = new Set(templateColumns(target).map((column) => normalizeHeader(column.label)));
  if (keys.every((key) => labels.has(key))) return { source: 'dz23', confidence: 1 };

  const candidates = IMPORT_SOURCE_DEFINITIONS
    .map((definition) => scoreSource(definition, target, headers))
    .filter((candidate): candidate is Candidate => candidate !== null)
    .sort((a, b) => b.confidence - a.confidence || b.matched - a.matched);
  const [best, second] = candidates;
  if (!best) return null;
  if (second && second.confidence === best.confidence && second.matched === best.matched) return null;
  return { source: best.source, confidence: best.confidence };
}
