/**
 * F4-E3: regras da inutilização de numeração (REQ-F4-008; adendo DEC-69: REQ-F4-118). Funções puras: sem relógio próprio,
 * banco ou rede. A numeração é do emissor (`open_notas_br`, ONB-023): o DZ23 NÃO reserva número; a inutilização nasce de uma
 * lacuna informada pelo emissor ou de um pedido explícito da pessoa, com faixa, série, modelo e justificativa.
 *
 * Fontes conferidas no texto original (evidencias/F04/K1/fontes e evidencias/F04/E3):
 * - Justificativa 15–255 caracteres (`xJust` do serviço de inutilização, MOC 7.0 item 5.3; a mesma regra já vale nos
 *   adaptadores da D1/D1b). Série 0–999 (1–3 dígitos), números 1–999.999.999 (`nNFIni`/`nNFFin`, 1–9 dígitos, Anexo I).
 * - NF-e (55) e NFC-e (65): o serviço existe até o cronograma da NT 2023.002 v1.02 ("Eliminação dos serviços de inutilização",
 *   Ajustes SINIEF 38/2026 e 40/2026): nos estados AC, BA e SP o webservice deixa de existir (produção em 11/11/2026; a SEFAZ
 *   responde 404 ou a rejeição 998 "Serviço Desativado" — regra I01a do item 5.3.4 do MOC). A data por UF NÃO é fixada aqui:
 *   quem diz se a inutilização ainda existe é o emissor, pela capacidade `voidNumbers` (`/v2/capacidades`, ONB-114).
 * - CT-e 4.00: serviço eliminado (MOC CT-e 4.00, "Eliminação do serviço de Inutilização"; ONB-042).
 * - MDF-e: o MOC 3.00b não lista inutilização entre os serviços [A CONFIRMAR] (adendo DEC-69, decisão 14).
 * - Protocolo de inutilização homologada: 15 dígitos (`nProt`), cStat 102 (MOC 7.0 item 5.3).
 */

import { FISCAL_MODEL_INFO } from '../../../../shared/src/fiscal-document-models.js';

import type { DocumentKind, ModelCapabilities, ProviderCapabilities, ProviderEventOutcome } from '../providers/fiscal-provider.port.js';

export const VOID_JUSTIFICATION_MIN = 15;
export const VOID_JUSTIFICATION_MAX = 255;
export const VOID_NUMBER_MAX = 999_999_999;
export const VOID_SERIES_PATTERN = /^\d{1,3}$/u;
export const VOID_PROTOCOL_PATTERN = /^\d{15}$/u;
export const VOID_HOMOLOGATED_CSTAT = '102';
// eslint-disable-next-line no-control-regex -- recusa caracteres de controle na justificativa (xJust do leiaute).
export const VOID_CONTROL_CHARS = /[\u0000-\u001f\u007f]/u;

export const VOID_ORIGINS = ['pedido_dono', 'lacuna_emissor'] as const;
export type VoidOrigin = (typeof VOID_ORIGINS)[number];

export const VOID_STATES = ['pendente', 'homologada', 'rejeitada', 'nao_enviada'] as const;
export type VoidState = (typeof VOID_STATES)[number];

/** Modelo do leiaute (`mod`) dos documentos com inutilização no DZ23. */
export type VoidModel = '55' | '65';

/** Estados do documento v2 que CONSUMIRAM o número na autoridade (a rejeitada e o rascunho não consumem). */
export const NUMBER_CONSUMING_STATUSES: readonly string[] = Object.freeze([
  'enviando', 'processando', 'autorizada', 'denegada', 'cancelamento_pendente', 'cancelada', 'erro_envio', 'situacao_incerta', 'em_contingencia',
]);

export const VOID_NT_SOURCE = 'NT 2023.002 v1.02, item 2.5 e regra I01a do item 5.3.4 do MOC (Ajustes SINIEF 38/2026 e 40/2026)';
export const VOID_NT_NOTICE = 'A NT 2023.002 v1.02 elimina o serviço de inutilização da NF-e e da NFC-e nos estados do Acre, da Bahia e de São Paulo '
  + '(produção em 11/11/2026; a SEFAZ responde 404 ou a rejeição 998 "Serviço Desativado"). O DZ23 só envia onde o emissor informa que o serviço existe.';

const NOT_LISTED = 'REQ-F4-118 (adendo DEC-69): o DZ23 só inutiliza numeração de NF-e e NFC-e; o emissor não declara inutilização para este modelo';

interface ModelRule {
  model: VoidModel | null;
  reason: string;
  source: string;
}

const CTE_RULE: ModelRule = {
  model: null,
  reason: 'O serviço de inutilização do CT-e foi eliminado. Número não usado não precisa ser inutilizado; se emitiu o CT-e errado, cancele (até 7 dias) ou use o CT-e de anulação/substituição, conforme o contador.',
  source: 'MOC CT-e 4.00, "Eliminação do serviço de Inutilização" (ONB-042; REQ-F4-118)',
};

export const VOID_MODEL_RULES: Readonly<Record<DocumentKind, ModelRule>> = Object.freeze({
  nfe: { model: '55', reason: '', source: 'MOC 7.0 item 5.3 (serviço de inutilização da NF-e)' },
  nfce: { model: '65', reason: '', source: 'MOC 7.0 item 5.3 (serviço de inutilização da NFC-e)' },
  cte: CTE_RULE,
  cteos: CTE_RULE,
  cte_simplificado: CTE_RULE,
  mdfe: {
    model: null,
    reason: 'O MDF-e não tem serviço de inutilização (o MOC MDF-e 3.00b não o lista). Manifesto emitido errado se cancela (até 24 horas) ou se encerra.',
    source: 'MOC MDF-e 3.00b, Visão Geral (serviço não listado) [A CONFIRMAR]; REQ-F4-118',
  },
  nfse: { model: null, reason: 'A NFS-e não tem inutilização de numeração no DZ23; a numeração é da prefeitura. Cancele ou substitua a nota.', source: NOT_LISTED },
  nfse_nacional: { model: null, reason: 'A NFS-e Nacional não tem inutilização de numeração no DZ23. Cancele ou substitua a nota.', source: NOT_LISTED },
  dce: { model: null, reason: 'A DC-e não tem inutilização de numeração no DZ23. Cancele a declaração, se ainda estiver no prazo.', source: NOT_LISTED },
  nfcom: { model: null, reason: 'A NFCom não tem inutilização de numeração no DZ23.', source: NOT_LISTED },
  nfgas: { model: null, reason: 'A NFGas não tem inutilização de numeração no DZ23.', source: NOT_LISTED },
});

export function voidModelOf(type: DocumentKind): VoidModel | null {
  return VOID_MODEL_RULES[type].model;
}

export interface VoidAvailability {
  available: boolean;
  /** Último dia (AAAA-MM-DD) que o emissor informou; `null` = o emissor não informou data. */
  until: string | null;
  reason: string | null;
  source: string;
}

/** Data (AAAA-MM-DD) no fuso de São Paulo, o do cronograma da SEFAZ. */
export function saoPauloDate(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * A inutilização só vale onde o modelo tem o serviço E o emissor diz que ele existe (`voidNumbers.available`) E a data final
 * informada pelo emissor (`until`, quando houver) ainda não passou. Nunca chuta data: sem `until`, vale o `available`.
 */
export function voidAvailability(type: DocumentKind, capabilities: Pick<ProviderCapabilities, 'voidNumbers' | 'byModel'>, today: string): VoidAvailability {
  const rule = VOID_MODEL_RULES[type];
  if (rule.model === null) return { available: false, until: null, reason: rule.reason, source: rule.source };
  const model: ModelCapabilities | undefined = capabilities.byModel[type];
  const declared = model ? model.voidNumbers : { available: capabilities.voidNumbers, until: null };
  const label = FISCAL_MODEL_INFO[type].label;
  if (!declared.available) {
    return {
      available: false, until: declared.until,
      reason: `O emissor informa que a inutilização de numeração da ${label} não está mais disponível. Nada é enviado. ${VOID_NT_NOTICE}`,
      source: VOID_NT_SOURCE,
    };
  }
  if (declared.until !== null && today > declared.until) {
    return {
      available: false, until: declared.until,
      reason: `O serviço de inutilização da ${label} terminou em ${declared.until}, pelo cronograma que o emissor informou. Nada é enviado. ${VOID_NT_NOTICE}`,
      source: VOID_NT_SOURCE,
    };
  }
  return { available: true, until: declared.until, reason: null, source: rule.source };
}

/** Prova da inutilização homologada: protocolo de 15 dígitos (e cStat 102, quando o emissor o informa). */
export interface VoidProof {
  protocol: string;
  registeredAt: string | null;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function short(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= 64 ? trimmed : undefined;
}

function isoOrNull(value: unknown): string | null {
  const raw = short(value);
  if (raw === undefined) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

export function voidProofFromEvent(event: Pick<ProviderEventOutcome, 'status' | 'protocol' | 'registeredAt' | 'raw'>): VoidProof | null {
  if (event.status !== 'registrado') return null;
  const protocol = short(event.protocol);
  if (protocol === undefined || !VOID_PROTOCOL_PATTERN.test(protocol)) return null;
  const raw = record(event.raw) ?? {};
  const proof = record(raw.prova);
  const cStat = short(proof?.cStat) ?? short(raw.status_sefaz);
  if (cStat !== undefined && cStat !== VOID_HOMOLOGATED_CSTAT) return null;
  return { protocol, registeredAt: isoOrNull(event.registeredAt) ?? isoOrNull(proof?.dhRecbto) };
}

/** Só o que prova (nunca o corpo inteiro do emissor): cStat, motivo, protocolo, instante e ambiente da autoridade. */
export function voidProofSnapshot(event: Pick<ProviderEventOutcome, 'raw'>): Record<string, string> | null {
  const raw = record(event.raw) ?? {};
  const proof = record(raw.prova);
  if (!proof) return null;
  const out: Record<string, string> = {};
  for (const key of ['cStat', 'xMotivo', 'nProt', 'dhRecbto', 'tpAmb']) {
    const value = short(proof[key]);
    if (value !== undefined) out[key] = value.slice(0, 64);
  }
  return Object.keys(out).length > 0 ? out : null;
}

export interface VoidRangeInput {
  series: unknown;
  from: unknown;
  to: unknown;
}

export interface VoidRange {
  /** Série sem zeros à esquerda ("001" → "1"). */
  series: string;
  from: number;
  to: number;
}

/** Série e faixa do leiaute; `null` = inválida. */
export function parseVoidRange(input: VoidRangeInput): VoidRange | null {
  if (typeof input.series !== 'string' || !VOID_SERIES_PATTERN.test(input.series)) return null;
  const { from, to } = input;
  if (typeof from !== 'number' || typeof to !== 'number' || !Number.isSafeInteger(from) || !Number.isSafeInteger(to)) return null;
  if (from < 1 || to < from || to > VOID_NUMBER_MAX) return null;
  return { series: String(Number(input.series)), from, to };
}

export function checkJustification(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < VOID_JUSTIFICATION_MIN || trimmed.length > VOID_JUSTIFICATION_MAX || VOID_CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

/** Números soltos e ordenados → faixas contínuas. */
export function collapseToRanges(numbers: readonly number[]): Array<{ from: number; to: number; count: number }> {
  const sorted = [...new Set(numbers.filter((value) => Number.isSafeInteger(value) && value >= 1 && value <= VOID_NUMBER_MAX))].sort((a, b) => a - b);
  const ranges: Array<{ from: number; to: number; count: number }> = [];
  for (const value of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && value === last.to + 1) {
      last.to = value;
      last.count += 1;
    } else {
      ranges.push({ from: value, to: value, count: 1 });
    }
  }
  return ranges;
}
