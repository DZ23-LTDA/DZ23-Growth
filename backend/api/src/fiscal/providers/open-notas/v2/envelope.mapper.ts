/**
 * F4-D3b (DEC-69, REQ-F4-102/103): documento do DZ23 → envelope do contrato v2 do `open_notas_br`
 * (`POST /v2/{modelo}/documentos`, ONB-010 a 015 e ONB-020/021).
 *
 * O que a D4 entrega (montado no servidor, nunca vindo do navegador) — `OpenNotasV2DocumentInput`:
 *   { calculo: { id }, dhEmi, emitente: {...tags}, documento: {...corpo do modelo em tags + _cents/_ppm/_dec},
 *     substitui_referencia?: string | null, conferencia_dz23?: { <tag>_cents: n } }
 * `conferencia_dz23` são os valores que a AUTORIDADE apura (NFS-e Nacional, ONB-014) segundo o cálculo do DZ23: ficam no
 * DZ23 para comparar com `apurado_pela_autoridade` e NUNCA vão ao provedor.
 *
 * Regras: o DZ23 calcula e o provedor transmite (ONB-010) — o envelope leva os inteiros como vieram, sem converter para
 * decimal (a conversão é do `open_notas_br`, ONB-011) e sem recalcular; antes de enviar, as mesmas conferências da
 * ONB-013 (unidades, totais = soma dos itens, base × alíquota pela NBR 5891). `referencia` = 32 posições [A-Za-z0-9]
 * (ONB-020); tentativa nova depois de rejeição leva `substitui_referencia` (ONB-021). `calculo` leva o id do snapshot do
 * motor, a versão dele e o arredondamento (ONB-015). Função pura: sem relógio, sem rede.
 */
import type { DocumentKind, FiscalEnvironment, ProviderDocument } from '../../fiscal-provider.port.js';
import { OPEN_NOTAS_V2_MODELS } from './models/index.js';
import { invalid, isRecord, unitProblems } from './models/spec.js';

export const OPEN_NOTAS_V2_ENGINE = 'fiscal-engine:v1' as const;
export const OPEN_NOTAS_V2_ROUNDING = 'nbr5891-half-even-v1' as const;

export interface OpenNotasV2Body {
  referencia: string;
  substitui_referencia: string | null;
  ambiente: FiscalEnvironment;
  calculo: { id: string; motor: string; arredondamento: typeof OPEN_NOTAS_V2_ROUNDING };
  dhEmi: string;
  emitente: Record<string, unknown>;
  /** Corpo do modelo (ONB-012). */
  documento: Record<string, unknown>;
}

/** O que a D4 monta para o adaptador v2 (formato de `ProviderDocument` neste provedor). */
export interface OpenNotasV2DocumentInput {
  /** `motor`: versão do motor quando não é a primeira (R27). */
  calculo: { id: string; motor?: string };
  dhEmi: string;
  emitente: Record<string, unknown>;
  documento: Record<string, unknown>;
  substitui_referencia?: string | null;
  conferencia_dz23?: Readonly<Record<string, number>>;
}

export const OPEN_NOTAS_V2_REFERENCE_PATTERN = /^[A-Za-z0-9]{32}$/u;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** ISO 8601 com fuso (ONB-011): `2026-12-10T14:30:00-03:00` (ou `Z`). */
const DATE_TIME_WITH_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u;
const ENGINE_PATTERN = /^fiscal-engine:v[1-9]\d{0,3}$/u;
const ENVELOPE_KEYS: ReadonlySet<string> = new Set(['calculo', 'dhEmi', 'emitente', 'documento', 'substitui_referencia', 'conferencia_dz23']);

export function isOpenNotasV2Reference(value: unknown): value is string {
  return typeof value === 'string' && OPEN_NOTAS_V2_REFERENCE_PATTERN.test(value);
}

/** CNPJ (14 alfanuméricos, NT Conjunta 2025.001) ou CPF do emitente no documento. */
export function emitterDocumentOf(doc: ProviderDocument): string | null {
  const emitente = (doc as Record<string, unknown>).emitente;
  if (!isRecord(emitente)) return null;
  const value = typeof emitente.CNPJ === 'string' ? emitente.CNPJ : typeof emitente.CPF === 'string' ? emitente.CPF : null;
  return value ? value.toUpperCase() : null;
}

/** Valores que a autoridade apura, segundo o DZ23 (só centavos inteiros); ausente → {}. */
export function conferenciaOf(doc: ProviderDocument): Record<string, number> {
  const raw = (doc as Record<string, unknown>).conferencia_dz23;
  if (!isRecord(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) if (key.endsWith('_cents') && typeof value === 'number' && Number.isSafeInteger(value)) out[key] = value;
  return out;
}

/** Referência substituída pedida no documento (`substitui_referencia`), conferida. */
export function replacesOf(doc: ProviderDocument): string | null {
  const value = (doc as Record<string, unknown>).substitui_referencia;
  if (value === undefined || value === null) return null;
  if (!isOpenNotasV2Reference(value)) throw invalid('substitui_referencia fora do formato (32 posições [A-Za-z0-9]).');
  return value;
}

export function toOpenNotasV2(
  doc: ProviderDocument,
  model: DocumentKind,
  ref: { reference: string; replaces: string | null; environment: FiscalEnvironment },
): OpenNotasV2Body {
  const builder = OPEN_NOTAS_V2_MODELS[model];
  if (!builder) throw invalid(`Modelo "${String(model)}" sem envelope no contrato v2.`);
  if (!isRecord(doc)) throw invalid('Documento ausente.');
  for (const key of Object.keys(doc)) if (!ENVELOPE_KEYS.has(key)) throw invalid(`Campo "${key}" fora do envelope do contrato v2.`);
  if (!isOpenNotasV2Reference(ref.reference)) throw invalid('Referência fora do formato do contrato (ONB-020: 32 posições [A-Za-z0-9]).');
  if (ref.replaces !== null && (!isOpenNotasV2Reference(ref.replaces) || ref.replaces === ref.reference)) {
    throw invalid('substitui_referencia tem de ser outra referência válida (ONB-021).');
  }
  const calculo = (doc as Record<string, unknown>).calculo;
  if (!isRecord(calculo) || typeof calculo.id !== 'string' || !UUID_PATTERN.test(calculo.id)) {
    throw invalid('Falta o id do cálculo do DZ23 (`calculo.id`, uuid do snapshot do motor — ONB-015).');
  }
  const engine = calculo.motor ?? OPEN_NOTAS_V2_ENGINE;
  if (typeof engine !== 'string' || !ENGINE_PATTERN.test(engine)) throw invalid('Versão do motor de impostos fora do formato (fiscal-engine:vN).');
  const dhEmi = (doc as Record<string, unknown>).dhEmi;
  if (typeof dhEmi !== 'string' || !DATE_TIME_WITH_OFFSET.test(dhEmi) || Number.isNaN(Date.parse(dhEmi))) {
    throw invalid('dhEmi tem de ser data e hora ISO 8601 com fuso (ONB-011).');
  }
  const emitente = (doc as Record<string, unknown>).emitente;
  if (!isRecord(emitente) || !emitterDocumentOf(doc)) throw invalid('Falta o emitente (CNPJ ou CPF).');
  const emitterUnits = unitProblems(emitente, 'emitente');
  if (emitterUnits.length > 0) throw invalid('Há campo do emitente fora das unidades do contrato.', emitterUnits);

  const documento = builder.build(doc);
  builder.assertTotals(doc);
  return {
    referencia: ref.reference,
    substitui_referencia: ref.replaces,
    ambiente: ref.environment,
    calculo: { id: calculo.id.toLowerCase(), motor: engine, arredondamento: OPEN_NOTAS_V2_ROUNDING },
    dhEmi,
    emitente: JSON.parse(JSON.stringify(emitente)) as Record<string, unknown>,
    documento,
  };
}
