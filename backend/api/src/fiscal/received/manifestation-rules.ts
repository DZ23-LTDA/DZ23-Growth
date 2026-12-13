/**
 * F4-F2 (REQ-F4-013): regras da manifestação do destinatário da NF-e, com a fonte oficial de cada uma. Funções puras:
 * sem relógio, banco ou rede (a data de hoje vem de quem chama, no fuso do estabelecimento).
 *
 * Conferido no texto oficial baixado (evidencias/F04/K1/fontes; não na K1 resumida):
 *  - Ajuste SINIEF 07/05, cláusula décima quinta-A, § 1º, IV a VII: Ciência da Emissão, Confirmação da Operação,
 *    Operação não Realizada e Desconhecimento da Operação; cláusula décima quinta-B, II: registrados pelo destinatário.
 *  - Cláusula décima quinta-C, caput (redação do Ajuste SINIEF 14/26, efeitos desde 01/06/2026): as três conclusivas "em
 *    até 90 (noventa) dias, contados a partir da data de autorização da NF-e"; redação anterior (Ajuste SINIEF 44/20,
 *    efeitos de 11/12/2020 a 31/05/2026): 180 dias.
 *  - § 4º (Ajuste SINIEF 44/20, desde 11/12/2020): Ciência da Emissão "em até 10 (dez) dias, contados da autorização".
 *    O bloco MANIFESTACAO_PRAZOS da K1 ("90 dias para qualquer manifestação") está ERRADO para a ciência: vale a fonte.
 *  - §§ 2º e 3º (Ajuste SINIEF 43/23, desde 01/08/2024): cada conclusiva "até duas vezes", valendo a mais recente;
 *    retificações "em até 30 (trinta) dias, contados da primeira manifestação".
 *  - NT 2020.001 v1.60: tpEvento 210200/210210/210220/210240; xJust 15–255 só na 210240 (P20; regra H01); nSeqEvento
 *    1 na ciência e até 2 nas conclusivas (H02); ciência e desconhecimento não valem em NF-e cancelada/denegada (H04,
 *    H05); ciência depois da conclusiva é recusada (H06); evento registrado = cStat 135/136 com nProt de 15 dígitos.
 *
 * Vigência (bitemporal, ADR-0004): a redação vale pela data de AUTORIZAÇÃO da NF-e (a retificação, pela data da primeira
 * conclusiva). A distribuição DF-e não informa a autorização: o DZ23 usa a data de EMISSÃO (sempre igual ou anterior),
 * então o prazo calculado nunca passa do legal.
 */

import type { ManifestKind } from '../providers/fiscal-provider.port.js';

export const MANIFEST_EVENT_TYPES: Readonly<Record<ManifestKind, string>> = Object.freeze({
  ciencia: '210210',
  confirmacao: '210200',
  desconhecimento: '210220',
  nao_realizada: '210240',
});

export const CONCLUSIVE_MANIFEST_KINDS = ['confirmacao', 'desconhecimento', 'nao_realizada'] as const satisfies readonly ManifestKind[];
export type ConclusiveManifestKind = (typeof CONCLUSIVE_MANIFEST_KINDS)[number];

export function isConclusive(kind: ManifestKind): kind is ConclusiveManifestKind {
  return (CONCLUSIVE_MANIFEST_KINDS as readonly string[]).includes(kind);
}

/** xJust (P20) da Operação não Realizada: 15 a 255 caracteres (NT 2020.001 v1.60, leiaute e regra H01). */
export const MANIFEST_JUSTIFICATION = Object.freeze({
  min: 15,
  max: 255,
  source: 'NT 2020.001 v1.60, leiaute do evento (P20 xJust, 15-255, só na Operação não Realizada) e regra H01',
});

/** nSeqEvento máximo por evento (NT 2020.001 v1.60, regra H02; Ajuste SINIEF 07/05 cl. 15-C § 2º). */
export const MANIFEST_MAX_SEQUENCE: Readonly<Record<ManifestKind, number>> = Object.freeze({ ciencia: 1, confirmacao: 2, desconhecimento: 2, nao_realizada: 2 });

/** Alertas do sino a 7, 3 e 1 dia do prazo (plano F4-F2, como a Conta Azul). */
export const MANIFEST_ALERT_THRESHOLDS = [7, 3, 1] as const;
export type ManifestAlertThreshold = (typeof MANIFEST_ALERT_THRESHOLDS)[number];
export const MANIFEST_ALERT_TITLE = 'NF-e pendente de manifestação';
/** FIX-O8 item 2: quantos alertas o sino devolve por pedido (`limit`, 1 a 200, padrão 50); `count` traz o total. */
export const MANIFEST_BELL_ALERTS_LIMIT = Object.freeze({ default: 50, max: 200 });

export interface ManifestationDeadlineRule {
  id: string;
  /** `retificacao` = conclusiva depois da primeira conclusiva registrada. */
  applies: 'ciencia' | 'conclusiva' | 'retificacao';
  /** Vigência pela data de referência (autorização; na retificação, a primeira conclusiva). */
  validFrom: string;
  validTo: string | null;
  days: number;
  source: string;
}

const CLAUSE = 'Ajuste SINIEF 07/05, cláusula décima quinta-C';

export const MANIFESTACAO_PRAZOS: readonly ManifestationDeadlineRule[] = Object.freeze([
  {
    id: 'ciencia-ajuste-44-20', applies: 'ciencia', validFrom: '2020-12-11', validTo: null, days: 10,
    source: `${CLAUSE}, § 4º (acrescido pelo Ajuste SINIEF 44/20, efeitos desde 11/12/2020): Ciência da Emissão em até 10 dias da autorização da NF-e; NT 2020.001 v1.60, item 4`,
  },
  {
    id: 'conclusiva-ajuste-44-20', applies: 'conclusiva', validFrom: '2020-12-11', validTo: '2026-05-31', days: 180,
    source: `${CLAUSE}, caput (redação do Ajuste SINIEF 44/20, efeitos de 11/12/2020 a 31/05/2026): Confirmação, Desconhecimento ou Operação não Realizada em até 180 dias da autorização da NF-e`,
  },
  {
    id: 'conclusiva-ajuste-14-26', applies: 'conclusiva', validFrom: '2026-06-01', validTo: null, days: 90,
    source: `${CLAUSE}, caput (redação do Ajuste SINIEF 14/26, efeitos desde 01/06/2026): Confirmação, Desconhecimento ou Operação não Realizada em até 90 dias da autorização da NF-e; NT 2020.001 v1.60, item 4`,
  },
  {
    id: 'retificacao-ajuste-43-23', applies: 'retificacao', validFrom: '2024-08-01', validTo: null, days: 30,
    source: `${CLAUSE}, §§ 2º e 3º (redação do Ajuste SINIEF 43/23, efeitos desde 01/08/2024): cada evento conclusivo até 2 vezes, vale o mais recente; retificação em até 30 dias da primeira manifestação`,
  },
] satisfies ManifestationDeadlineRule[]);

const DATE = /^\d{4}-\d{2}-\d{2}$/u;

/** Data (AAAA-MM-DD) somada de dias (calendário civil). */
export function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Data civil (AAAA-MM-DD) do instante no fuso dado. */
export function civilDate(instant: string | Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(instant));
}

/** Dias entre duas datas civis (b − a). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00.000Z`) - Date.parse(`${from}T00:00:00.000Z`)) / 86_400_000);
}

export interface ManifestDeadline {
  /** Último dia (AAAA-MM-DD, no fuso do estabelecimento) para registrar; `null` = sem regra com fonte (o DZ23 não bloqueia). */
  dueDate: string | null;
  ruleId: string | null;
  source: string;
}

function ruleFor(applies: ManifestationDeadlineRule['applies'], reference: string, rules: readonly ManifestationDeadlineRule[]): ManifestationDeadlineRule | null {
  return rules.find((rule) => rule.applies === applies && reference >= rule.validFrom && (rule.validTo === null || reference <= rule.validTo)) ?? null;
}

/**
 * Prazo do evento pela regra com fonte. `authorizationDate`: data civil da autorização (na prática, a emissão);
 * `firstConclusiveDate`: data civil do registro da primeira conclusiva (presente = é retificação).
 */
export function evaluateManifestDeadline(
  input: { kind: ManifestKind; authorizationDate: string | null; firstConclusiveDate: string | null },
  rules: readonly ManifestationDeadlineRule[] = MANIFESTACAO_PRAZOS,
): ManifestDeadline {
  const retification = isConclusive(input.kind) && input.firstConclusiveDate !== null;
  const applies: ManifestationDeadlineRule['applies'] = input.kind === 'ciencia' ? 'ciencia' : retification ? 'retificacao' : 'conclusiva';
  const reference = applies === 'retificacao' ? input.firstConclusiveDate : input.authorizationDate;
  if (reference === null || !DATE.test(reference)) {
    return { dueDate: null, ruleId: null, source: 'Sem a data de emissão da nota o DZ23 não calcula o prazo e não bloqueia; a autoridade responde.' };
  }
  const rule = ruleFor(applies, reference, rules);
  if (!rule) {
    return { dueDate: null, ruleId: null, source: `Sem regra baixada para a data ${reference}; o DZ23 não bloqueia e a autoridade responde.` };
  }
  return { dueDate: addDays(reference, rule.days), ruleId: rule.id, source: rule.source };
}

/** Prazo da manifestação CONCLUSIVA (o que a lista mostra como "prazo"), na data civil da emissão no fuso dado. */
export function conclusiveDueDate(issuedAt: string | null, timeZone: string): string | null {
  if (issuedAt === null || !Number.isFinite(Date.parse(issuedAt))) return null;
  return evaluateManifestDeadline({ kind: 'confirmacao', authorizationDate: civilDate(issuedAt, timeZone), firstConclusiveDate: null }).dueDate;
}

/** O limiar mais urgente já alcançado (7, 3 ou 1 dia) — `null` longe do prazo ou já vencido. */
export function alertThresholdFor(dueDate: string, today: string): ManifestAlertThreshold | null {
  const left = daysBetween(today, dueDate);
  if (left < 0) return null;
  const reached = MANIFEST_ALERT_THRESHOLDS.filter((threshold) => left <= threshold);
  return reached.length > 0 ? reached[reached.length - 1]! : null;
}
