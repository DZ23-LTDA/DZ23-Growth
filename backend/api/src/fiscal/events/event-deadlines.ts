/**
 * F4-E1: prazo de cancelamento por modelo, com a fonte oficial baixada (K1/K2). Função pura: sem relógio, banco ou rede.
 *
 * Fontes conferidas no texto original (evidencias/F04/K1/fontes e evidencias/F04/K2/fontes; PEND-57):
 * - NF-e 55: Ajuste SINIEF 07/05, cláusula décima segunda — "em prazo não superior a vinte e quatro horas, contado do
 *   momento em que foi concedida a Autorização de Uso".
 * - NFC-e 65: Ajuste SINIEF 19/16, cláusula décima quinta, redação do Ajuste SINIEF 7/18 (efeitos desde 01/10/2018) —
 *   "em prazo não superior a 30 minutos, podendo ser reduzido a critério de cada unidade federada". (O bloco
 *   CANCELAMENTO_PRAZOS da K1 diz "24 h na redação vigente"; o texto baixado mostra que 24 h é a redação ORIGINAL, com
 *   efeitos até 30/09/2018. Vale a fonte.)
 * - CT-e 57, CT-e OS 67 e CT-e Simplificado (57): MOC CT-e 4.00, Visão Geral, regra O06 do evento de cancelamento —
 *   "CT-e autorizado há mais de 168 horas (7 dias)" → rejeição 220.
 * - MDF-e 58: MOC MDF-e 3.00b, Visão Geral, regra K04 — "MDF-e autorizado há mais de 24 horas" → rejeição 220; e a
 *   regra K06 — manifesto encerrado não é cancelado (rejeição 609).
 * - DC-e 99: Manual DC-e 1.00, Visão Geral, regra 2P12-14 — "DC-e autorizada há mais de 1 dia (24 horas)" → rejeição 501.
 * - NFCom 62 e NFGas 76: MOC NFCom 1.00a e MOC NFGas 1.00g, Visão Geral, regra L11 — "Verificar se a NFCom/NFGas foi
 *   autorizada até 120 horas do mês anterior" (rejeição 220). O texto não deixa claro o marco (120 h contadas do início
 *   do mês seguinte à autorização? as últimas 120 h do mês anterior?) nem o fuso: leitura NÃO confirmada → o DZ23 NÃO
 *   bloqueia por prazo e mostra o motivo do emissor (PEND-57).
 * - NFS-e Nacional: prazo parametrizado pelo município (Anexo II v1.02, regra E0822) → não bloqueia.
 * - NFS-e municipal: depende da prefeitura (manual de cada município não baixado) → não bloqueia.
 *
 * Em todos os modelos com prazo, a autoridade pode liberar o cancelamento fora do prazo por evento do Fisco ("Liberação do
 * Prazo de Cancelamento"): isso não chega ao DZ23 antes do pedido, então o DZ23 bloqueia pelo prazo da fonte e orienta.
 */

import type { FiscalDocumentType, FiscalDocumentV2 } from '../issuance/fiscal-document.types.js';

export type CancellationRule =
  | { kind: 'horas'; hours: number; source: string; guidance?: string }
  | { kind: 'sem_prazo'; reason: string; source: string };

export interface DeadlineRules {
  cancellation: Readonly<Record<FiscalDocumentType, CancellationRule>>;
}

const HOUR_MS = 3_600_000;

const CTE_SOURCE = 'MOC CT-e 4.00, Visão Geral, regra O06 do cancelamento: autorizado há mais de 168 horas (7 dias) → rejeição 220';
const CTE_GUIDANCE = 'Passado o prazo, o CT-e não é mais cancelado: fale com o contador sobre o CT-e de anulação ou o CT-e substituto (MOC CT-e 4.00).';

export const CANCELAMENTO_PRAZOS: DeadlineRules = Object.freeze({
  cancellation: Object.freeze({
    nfe: {
      kind: 'horas', hours: 24,
      source: 'Ajuste SINIEF 07/05, cláusula décima segunda: até 24 horas da Autorização de Uso',
      guidance: 'Passadas 24 horas, a NF-e não é mais cancelada: emita uma nota de devolução ou de estorno, conforme a orientação do contador.',
    },
    nfce: {
      kind: 'horas', hours: 0.5,
      source: 'Ajuste SINIEF 19/16, cláusula décima quinta (redação do Ajuste SINIEF 7/18, desde 01/10/2018): até 30 minutos da Autorização de Uso',
      guidance: 'Passados 30 minutos, a NFC-e não é mais cancelada: registre a devolução ou o estorno da venda, conforme a orientação do contador.',
    },
    cte: { kind: 'horas', hours: 168, source: CTE_SOURCE, guidance: CTE_GUIDANCE },
    cteos: { kind: 'horas', hours: 168, source: CTE_SOURCE, guidance: CTE_GUIDANCE },
    cte_simplificado: { kind: 'horas', hours: 168, source: CTE_SOURCE, guidance: CTE_GUIDANCE },
    mdfe: {
      kind: 'horas', hours: 24,
      source: 'MOC MDF-e 3.00b, Visão Geral, regra K04 do cancelamento: autorizado há mais de 24 horas → rejeição 220',
      guidance: 'Passadas 24 horas, o MDF-e não é mais cancelado: encerre o manifesto.',
    },
    dce: {
      kind: 'horas', hours: 24,
      source: 'Manual DC-e 1.00, Visão Geral, regra 2P12-14 do cancelamento: autorizada há mais de 1 dia (24 horas) → rejeição 501',
      guidance: 'Passadas 24 horas, a DC-e não é mais cancelada: fale com o contador sobre como registrar a correção.',
    },
    nfse: {
      kind: 'sem_prazo',
      reason: 'O prazo de cancelamento da NFS-e depende da prefeitura. O DZ23 não bloqueia: o emissor responde e mostra o motivo.',
      source: 'Manual do município (ABRASF) não baixado; o DZ23 não inventa prazo',
    },
    nfse_nacional: {
      kind: 'sem_prazo',
      reason: 'O prazo de cancelamento da NFS-e Nacional é definido por cada município. O DZ23 não bloqueia: o emissor responde e mostra o motivo.',
      source: 'NFS-e Nacional, Anexo II v1.02 (pedido de registro de evento), regra E0822: prazo parametrizado pelo município',
    },
    nfcom: {
      kind: 'sem_prazo',
      reason: 'O DZ23 ainda não confirmou a leitura do prazo da NFCom. Não bloqueia: o emissor responde e mostra o motivo.',
      source: 'MOC NFCom 1.00a, Visão Geral, regra L11 ("autorizada até 120 horas do mês anterior"): leitura não confirmada (PEND-57)',
    },
    nfgas: {
      kind: 'sem_prazo',
      reason: 'O DZ23 ainda não confirmou a leitura do prazo da NFGas. Não bloqueia: o emissor responde e mostra o motivo.',
      source: 'MOC NFGas 1.00g, Visão Geral, regra L11 ("autorizada até 120 horas do mês anterior"): leitura não confirmada (PEND-57)',
    },
  } satisfies Record<FiscalDocumentType, CancellationRule>),
});

/** MDF-e encerrado não é cancelado (MOC MDF-e 3.00b, regra K06 do cancelamento, rejeição 609). */
export const MDFE_CLOSED_SOURCE = 'MOC MDF-e 3.00b, Visão Geral, regra K06 do cancelamento: MDF-e já encerrado → rejeição 609';

export function cancellationRule(type: FiscalDocumentType, rules: DeadlineRules = CANCELAMENTO_PRAZOS): CancellationRule {
  return rules.cancellation[type];
}

function instant(value: string | null | undefined): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Último instante para pedir o cancelamento (ISO); `null` = sem prazo com fonte (o DZ23 não bloqueia). */
export function cancellationDeadline(doc: Pick<FiscalDocumentV2, 'type' | 'authorizedAt'>, rules: DeadlineRules = CANCELAMENTO_PRAZOS): string | null {
  const rule = cancellationRule(doc.type, rules);
  if (!rule || rule.kind !== 'horas') return null;
  const authorized = instant(doc.authorizedAt);
  if (authorized === null) return null;
  return new Date(authorized + Math.round(rule.hours * HOUR_MS)).toISOString();
}

export interface CancellationDeadlineEvaluation {
  deadline: string | null;
  passed: boolean;
  rule: CancellationRule;
}

export function evaluateCancellationDeadline(
  doc: Pick<FiscalDocumentV2, 'type' | 'authorizedAt'>,
  now: Date,
  rules: DeadlineRules = CANCELAMENTO_PRAZOS,
): CancellationDeadlineEvaluation {
  const rule = cancellationRule(doc.type, rules);
  const deadline = cancellationDeadline(doc, rules);
  return { deadline, passed: deadline !== null && now.getTime() > Date.parse(deadline), rule };
}
