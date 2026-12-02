import {
  ANONYMIZATION_LEGAL_BASIS,
  FISCAL_RETENTION_YEARS,
  privacyErrors,
} from './subject-requests.types.js';

import type { PartyDocument } from '../../parties/index.js';
import type { ReceivableSnapshot, RetentionPlanItem, SaleSnapshot } from './subject-requests.types.js';

/**
 * F2-H3: plano da anonimização do titular — função pura (não lê banco nem requisição).
 *
 * O que APAGA do cadastro: endereços, contatos, e-mail, telefones, data de nascimento, observações,
 * tags, nome fantasia, documento, inscrições e limite/situação de crédito; o nome vira
 * "Titular anonimizado <protocolo>" (nas telas e nas buscas). Fora do cadastro: consultas de crédito,
 * linhas brutas de planilha importada e o contato/observações das oportunidades do funil.
 *
 * O que a lei manda GUARDAR (LGPD art. 16, I): nome e documento ligados a cada venda/pedido e a cada
 * conta a receber da pessoa, pelo prazo fiscal e contábil de 5 anos contados do primeiro dia do
 * exercício seguinte ao do documento (CTN art. 173, I) — isto é, até 31/12 do 5º ano. Orçamento não é
 * documento fiscal: não guarda. Título sem data conta do dia da anonimização (guarda a mais, nunca a menos).
 *
 * Com título em aberto (nem pago nem cancelado — situação vazia ou desconhecida conta como aberta,
 * falha fechada) a anonimização é recusada (409): a cobrança ainda precisa do titular.
 */

export interface AnonymizationInput {
  party: { id: string; name: string; document: PartyDocument | null; anonymizedAt: string | null };
  protocol: string;
  sales: SaleSnapshot[];
  receivables: ReceivableSnapshot[];
  now: Date;
}

export interface AnonymizationPlan {
  anonymizedName: string;
  retention: RetentionPlanItem[];
  /** A maior data de guarda (AAAA-MM-DD) ou `null` quando nada precisa ser guardado. */
  partyRetentionUntil: string | null;
  /** O que sai (para a resposta do pedido e a tela). */
  erased: string[];
  /** O que fica, e por quê (vazio quando nada fica). */
  retained: string[];
  legalBasis: string;
}

export const ANONYMIZATION_ERASED_ITEMS: readonly string[] = Object.freeze([
  'endereços',
  'contatos',
  'e-mail',
  'telefones',
  'data de nascimento',
  'observações',
  'tags',
  'nome fantasia',
  'documento no cadastro',
  'inscrições estadual e municipal',
  'limite e situação de crédito',
  'consultas de crédito',
  'linhas brutas de planilha importada',
  'contato das oportunidades',
]);

/** Pendência anotada na resposta do pedido: a F7 cuida destes lugares. */
export const ANONYMIZATION_PENDING_NOTE = 'Pendência (F7): Caixa de entrada e memória da Sofia ainda não são limpas por este pedido.';

const RETAINED_SALE_KINDS: ReadonlySet<SaleSnapshot['kind']> = new Set(['venda', 'pedido']);

export function anonymizedPartyName(protocol: string): string {
  return `Titular anonimizado ${protocol}`;
}

/** Até 31/12 do 5º ano depois do ano do documento (AAAA-MM-DD ou ISO). */
export function fiscalRetentionUntil(date: string): string {
  const year = Number.parseInt(date.slice(0, 4), 10);
  if (!Number.isInteger(year) || year < 1900 || year > 9000) throw new Error('PRIVACY_RETENTION_DATE_INVALID');
  return `${year + FISCAL_RETENTION_YEARS}-12-31`;
}

const SETTLED_RECEIVABLE_STATUSES: ReadonlySet<string> = new Set(['paga', 'pago', 'cancelada', 'cancelado']);

/** Aberto = nem pago nem cancelado (vazio ou desconhecido conta como aberto). */
export function isOpenReceivableStatus(status: string): boolean {
  // F2-FIX9: o Financeiro também grava "pago"/"cancelado" (a trava de título aceita os dois); antes
  // o título liquidado nessas grafias contava como aberto e recusava o pedido do titular.
  return !SETTLED_RECEIVABLE_STATUSES.has(status.trim().toLowerCase());
}

function receivableReferenceDate(receivable: ReceivableSnapshot, now: Date): string {
  if (receivable.dueDate && /^\d{4}-\d{2}-\d{2}/u.test(receivable.dueDate)) return receivable.dueDate;
  if (receivable.createdAt && /^\d{4}-\d{2}-\d{2}/u.test(receivable.createdAt)) return receivable.createdAt;
  return now.toISOString();
}

export function planPartyAnonymization(input: AnonymizationInput): AnonymizationPlan {
  const { party, protocol, now } = input;
  if (party.anonymizedAt) throw privacyErrors.alreadyAnonymized();
  const open = input.receivables.filter((receivable) => isOpenReceivableStatus(receivable.status));
  if (open.length > 0) throw privacyErrors.openReceivables(open.length);

  const document = party.document ? { kind: party.document.kind, value: party.document.value } : null;
  const retain = (source: RetentionPlanItem['source'], sourceId: string, date: string): RetentionPlanItem => ({
    source,
    sourceId,
    retainedName: party.name,
    retainedDocument: document ? { ...document } : null,
    retentionUntil: fiscalRetentionUntil(date),
  });

  const retention: RetentionPlanItem[] = [
    ...input.sales.filter((sale) => RETAINED_SALE_KINDS.has(sale.kind)).map((sale) => retain('sales_document', sale.id, sale.issueDate)),
    ...input.receivables.map((receivable) => retain('receivable', receivable.id, receivableReferenceDate(receivable, now))),
  ];
  const partyRetentionUntil = retention.reduce<string | null>((latest, item) => (latest === null || item.retentionUntil > latest ? item.retentionUntil : latest), null);
  const sales = retention.filter((item) => item.source === 'sales_document').length;
  const receivables = retention.length - sales;
  const retained = retention.length === 0 ? [] : [
    `nome e documento ligados a ${sales} venda(s)/pedido(s) e ${receivables} conta(s) a receber, até ${partyRetentionUntil} (guarda fiscal e contábil de 5 anos)`,
  ];

  return {
    anonymizedName: anonymizedPartyName(protocol),
    retention,
    partyRetentionUntil,
    erased: [...ANONYMIZATION_ERASED_ITEMS],
    retained,
    legalBasis: ANONYMIZATION_LEGAL_BASIS,
  };
}

/** Texto gravado na resposta do pedido (sem dado pessoal: só o que saiu, o que ficou e a pendência). */
export function anonymizationResponseText(plan: AnonymizationPlan): string {
  const parts = [
    `Cadastro anonimizado. Apagado: ${plan.erased.join(', ')}.`,
    plan.retained.length > 0 ? `Guardado por obrigação legal: ${plan.retained.join('; ')}.` : 'Nada precisou ser guardado por obrigação legal.',
    `Base legal da guarda: ${plan.legalBasis}.`,
    ANONYMIZATION_PENDING_NOTE,
  ];
  return parts.join(' ');
}
