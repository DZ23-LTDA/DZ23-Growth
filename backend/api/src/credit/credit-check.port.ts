/**
 * F2-B5: porta da consulta de crédito e as regras que não dependem de provedor.
 *
 * Decisão da dona para integrações externas: porta (este arquivo) + adaptador do provedor
 * (serasa.adapter.ts) + simulador local no MESMO contrato HTTP (scripts/simuladores/serasa-simulador.ts)
 * + teste de contrato (tests/credit-serasa.contract.test.ts). Sem credencial, a integração fica
 * "Pronta, aguardando credencial" e a API responde 503 CREDIT_PROVIDER_NOT_CONFIGURED.
 *
 * Dinheiro em centavos inteiros (regra da F2). A recomendação (aprovar/analisar/recusar) e a faixa de
 * risco são do DZ23 (`assessCredit`), calculadas sobre os números do provedor — não é o provedor que
 * decide, e dado que falta nunca vira "aprovar".
 */

export const CREDIT_PROVIDER_IDS = ['serasa', 'simulador'] as const;
export type CreditProviderId = (typeof CREDIT_PROVIDER_IDS)[number];

export const CREDIT_RISK_BANDS = ['baixo', 'medio', 'alto', 'indisponivel'] as const;
export type CreditRiskBand = (typeof CREDIT_RISK_BANDS)[number];

export const CREDIT_RECOMMENDATIONS = ['aprovar', 'analisar', 'recusar'] as const;
export type CreditRecommendation = (typeof CREDIT_RECOMMENDATIONS)[number];

export type CreditDocument = { kind: 'cpf' | 'cnpj'; value: string };

export interface CreditReport {
  provider: CreditProviderId;
  protocol: string;
  checkedAt: string;
  /** 0–1000; null quando o provedor não devolveu score. */
  score: number | null;
  riskBand: CreditRiskBand;
  negativeRecords: { count: number; totalCents: number };
  protests: { count: number; totalCents: number };
  lawsuits: { count: number } | null;
  bankruptcy: boolean | null;
  recommendation: CreditRecommendation;
}

export interface CreditCheckProvider {
  readonly id: CreditProviderId;
  check(input: { document: CreditDocument; purpose: 'concessao_credito' }): Promise<CreditReport>;
}

export type CreditProviderErrorCode =
  | 'CREDIT_PROVIDER_NOT_CONFIGURED'
  | 'CREDIT_PROVIDER_AUTH'
  | 'CREDIT_PROVIDER_TIMEOUT'
  | 'CREDIT_PROVIDER_UNAVAILABLE'
  | 'CREDIT_PROVIDER_RATE_LIMITED'
  | 'CREDIT_PROVIDER_REJECTED'
  | 'CREDIT_PROVIDER_INVALID_RESPONSE'
  | 'CREDIT_DOCUMENT_NOT_FOUND';

/** Erro do provedor de crédito; `message` sempre diz a próxima ação. Nada foi gravado quando ele sai. */
export class CreditProviderError extends Error {
  readonly expose = true;

  constructor(readonly code: CreditProviderErrorCode, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'CreditProviderError';
  }
}

export function creditProviderNotConfigured(): CreditProviderError {
  return new CreditProviderError('CREDIT_PROVIDER_NOT_CONFIGURED', 'A consulta de crédito está pronta e aguarda a credencial do provedor. Peça ao administrador para plugar a credencial da Serasa em Configurações > Integrações.', 503);
}

/** Inteiro de 0 a `max` (contagem do provedor). */
function isCount(value: unknown, max = 1_000_000): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;
}

/**
 * Regra do DZ23 (pura, sem provedor): de onde sai a recomendação e a faixa de risco.
 *   - falência registrada, ou score abaixo de 300            → recusar / alto
 *   - restrição (negativação, protesto ou ação judicial)     → analisar / medio (alto com score < 500)
 *   - sem score                                              → analisar / indisponivel
 *   - score abaixo de 500                                    → analisar / medio
 *   - ação judicial ou falência desconhecida (null)          → analisar / medio (F2-FIX6: dado
 *                                                              que falta nunca aprova)
 *   - sem restrição, blocos completos e score de 500 para cima → aprovar / baixo
 */
export function assessCredit(facts: {
  score: number | null;
  negativeCount: number;
  protestCount: number;
  lawsuitCount: number | null;
  bankruptcy: boolean | null;
}): { riskBand: CreditRiskBand; recommendation: CreditRecommendation } {
  const { score } = facts;
  if (facts.bankruptcy === true || (score !== null && score < 300)) return { riskBand: 'alto', recommendation: 'recusar' };
  const restricted = facts.negativeCount > 0 || facts.protestCount > 0 || (facts.lawsuitCount ?? 0) > 0;
  if (restricted) return { riskBand: score !== null && score < 500 ? 'alto' : 'medio', recommendation: 'analisar' };
  if (score === null) return { riskBand: 'indisponivel', recommendation: 'analisar' };
  if (score < 500) return { riskBand: 'medio', recommendation: 'analisar' };
  if (facts.lawsuitCount === null || facts.bankruptcy === null) return { riskBand: 'medio', recommendation: 'analisar' };
  return { riskBand: 'baixo', recommendation: 'aprovar' };
}

/** Situação de crédito resumida na pessoa (`parties.credit_status`) pela recomendação. */
export function creditStatusFor(recommendation: CreditRecommendation): 'ok' | 'atencao' | 'bloqueado' {
  return recommendation === 'aprovar' ? 'ok' : recommendation === 'analisar' ? 'atencao' : 'bloqueado';
}

/**
 * Confere o relatório que um adaptador montou (defesa: nada fora do formato chega ao banco). Recebe
 * `unknown` e nunca lança (F2-FIX6): o que não é relatório vira `false` e o serviço responde 502.
 */
export function isCreditReport(value: unknown): value is CreditReport {
  if (!isPlainRecord(value)) return false;
  const { negativeRecords, protests, lawsuits } = value;
  return typeof value.provider === 'string' && (CREDIT_PROVIDER_IDS as readonly string[]).includes(value.provider)
    && typeof value.protocol === 'string' && value.protocol.length >= 1 && value.protocol.length <= 200
    && typeof value.checkedAt === 'string' && !Number.isNaN(Date.parse(value.checkedAt))
    && (value.score === null || isCount(value.score, 1000))
    && typeof value.riskBand === 'string' && (CREDIT_RISK_BANDS as readonly string[]).includes(value.riskBand)
    && typeof value.recommendation === 'string' && (CREDIT_RECOMMENDATIONS as readonly string[]).includes(value.recommendation)
    && isPlainRecord(negativeRecords) && isCount(negativeRecords.count) && isCount(negativeRecords.totalCents, 99_999_999_999_999)
    && isPlainRecord(protests) && isCount(protests.count) && isCount(protests.totalCents, 99_999_999_999_999)
    && (lawsuits === null || (isPlainRecord(lawsuits) && isCount(lawsuits.count)))
    && (value.bankruptcy === null || typeof value.bankruptcy === 'boolean');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
