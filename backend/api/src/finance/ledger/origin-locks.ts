import { LOCKED_ORIGINS } from '../../../../shared/src/finance.js';

import { FinanceServiceError } from './finance.errors.js';

import type { FinanceOrigin, LockedOrigin } from '../../../../shared/src/finance.js';

/**
 * F3-B3: travas por origem — a regra da F2 (`assertFinanceRecordChange`: RECEIVABLE_FROM_SALE_LOCKED e
 * PAYABLE_FROM_COMMISSION_LOCKED) agora no serviço do razão. Título que nasceu de venda, contrato, PDV ou
 * comissão não muda valor, rateio, pessoa, parcelas, competência nem dono, e não é cancelado nem
 * renegociado pela API: só pelo ator da própria origem (`via` igual à origem). Baixa, estorno e
 * descrição seguem livres; reprogramar também, menos o título da comissão, cujo vencimento acompanha o
 * pagamento de comissão (F2-FIX3).
 * F3-FIX10: a tarifa do provedor (origem `cobranca`) também é travada — só o fluxo da cobrança (`via: 'cobranca'`)
 * cancela ou devolve; a pessoa estorna a baixa (livre, como em toda origem), mas não cancela nem edita o título.
 */
export type OriginChange =
  | 'valor'
  | 'rateio'
  | 'pessoa'
  | 'parcelas'
  | 'competencia'
  | 'cancelar'
  | 'renegociar'
  | 'dono'
  | 'reprogramar'
  | 'baixa'
  | 'estorno'
  | 'descricao';

export type OriginDocument = { origin: FinanceOrigin; originRef: string | null; documentNumber: string | null };

const FREE_CHANGES: ReadonlySet<OriginChange> = new Set(['baixa', 'estorno', 'descricao']);

const LABELS: Readonly<Record<LockedOrigin, { numbered: string; generic: string; action: string }>> = Object.freeze({
  venda: { numbered: 'da Venda nº', generic: 'de uma venda', action: 'Altere pela venda.' },
  contrato: { numbered: 'do Contrato nº', generic: 'de um contrato', action: 'Altere pelo contrato.' },
  pdv: { numbered: 'da Venda do PDV nº', generic: 'de uma venda do PDV', action: 'Altere pelo PDV (devolução ou cancelamento da venda).' },
  comissao: { numbered: 'do pagamento de comissão nº', generic: 'de um pagamento de comissão', action: 'Altere pelas Comissões.' },
  // F3-FIX10: a tarifa que o provedor descontou na liquidação acompanha a cobrança e o extrato do provedor.
  cobranca: { numbered: 'da tarifa do provedor de cobrança nº', generic: 'da tarifa do provedor de cobrança',
    action: 'Ela acompanha a liquidação da cobrança no provedor; para corrigir, confira a cobrança e o extrato do provedor.' },
});

export function isLockedOrigin(origin: FinanceOrigin): origin is LockedOrigin {
  return (LOCKED_ORIGINS as readonly string[]).includes(origin);
}

/** "Este título veio da Venda nº 123. Altere pela venda." (sem número: "de uma venda"). */
export function lockedOriginMessage(document: OriginDocument): string {
  if (!isLockedOrigin(document.origin)) return 'Este título veio de outro módulo e só muda por lá.';
  const label = LABELS[document.origin];
  const number = document.documentNumber?.trim();
  return `Este título veio ${number ? `${label.numbered} ${number}` : label.generic}. ${label.action}`;
}

/** Recusa (409 `FINANCE_TITLE_LOCKED_BY_ORIGIN`) a mudança que a origem do título não deixa fazer por este caminho. */
export function assertOriginAllows(document: OriginDocument, via: string, change: OriginChange): void {
  if (!isLockedOrigin(document.origin) || via === document.origin || FREE_CHANGES.has(change)) return;
  if (change === 'reprogramar' && document.origin !== 'comissao') return;
  throw new FinanceServiceError('FINANCE_TITLE_LOCKED_BY_ORIGIN', lockedOriginMessage(document), { origin: document.origin, originRef: document.originRef });
}
