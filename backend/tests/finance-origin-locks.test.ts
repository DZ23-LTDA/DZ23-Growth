import { describe, expect, it } from 'vitest';

import { FinanceServiceError } from '../api/src/finance/ledger/finance.errors.js';
import { assertOriginAllows, lockedOriginMessage } from '../api/src/finance/ledger/origin-locks.js';

import type { OriginChange } from '../api/src/finance/ledger/origin-locks.js';

/*
 * F3-B3: travas por origem (a regra da F2 — RECEIVABLE_FROM_SALE_LOCKED / PAYABLE_FROM_COMMISSION_LOCKED —
 * agora no serviço do razão). Título que veio de venda, contrato, PDV ou comissão não muda valor, rateio,
 * pessoa, parcelas nem é cancelado pela API; só o ator da própria origem. Baixa e estorno seguem livres.
 */
const sale = { origin: 'venda' as const, originRef: 'b1a2c3', documentNumber: '123' };

function codeOf(work: () => void): string {
  try {
    work();
  } catch (error) {
    return error instanceof FinanceServiceError ? error.code : String(error);
  }
  return 'NO_ERROR';
}

describe('F3-B3: travas por origem', () => {
  it('mensagem com o rótulo de cada origem e a próxima ação', () => {
    expect(lockedOriginMessage(sale)).toBe('Este título veio da Venda nº 123. Altere pela venda.');
    expect(lockedOriginMessage({ ...sale, documentNumber: null })).toBe('Este título veio de uma venda. Altere pela venda.');
    expect(lockedOriginMessage({ origin: 'contrato', originRef: 'x', documentNumber: '77' })).toBe('Este título veio do Contrato nº 77. Altere pelo contrato.');
    expect(lockedOriginMessage({ origin: 'pdv', originRef: 'x', documentNumber: null })).toBe('Este título veio de uma venda do PDV. Altere pelo PDV (devolução ou cancelamento da venda).');
    expect(lockedOriginMessage({ origin: 'comissao', originRef: 'x', documentNumber: null })).toBe('Este título veio de um pagamento de comissão. Altere pelas Comissões.');
  });

  it('origem travada recusa pela API mudar valor, rateio, pessoa, parcelas, competência, cancelar, renegociar e trocar o dono', () => {
    const changes: OriginChange[] = ['valor', 'rateio', 'pessoa', 'parcelas', 'competencia', 'cancelar', 'renegociar', 'dono'];
    for (const change of changes) {
      expect(codeOf(() => assertOriginAllows(sale, 'api', change)), change).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    }
    const error = (() => {
      try {
        assertOriginAllows(sale, 'api', 'rateio');
      } catch (caught) {
        return caught as FinanceServiceError;
      }
      return null;
    })();
    expect(error?.statusCode).toBe(409);
    expect(error?.message).toBe('Este título veio da Venda nº 123. Altere pela venda.');
  });

  it('baixa, estorno, descrição e reprogramação seguem livres (reprogramar comissão não: vencimento amarrado ao pagamento)', () => {
    for (const change of ['baixa', 'estorno', 'descricao', 'reprogramar'] as const) expect(codeOf(() => assertOriginAllows(sale, 'api', change)), change).toBe('NO_ERROR');
    expect(codeOf(() => assertOriginAllows({ origin: 'comissao', originRef: 'p1', documentNumber: null }, 'api', 'reprogramar'))).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    expect(codeOf(() => assertOriginAllows({ origin: 'comissao', originRef: 'p1', documentNumber: null }, 'comissao', 'reprogramar'))).toBe('NO_ERROR');
  });

  it('o ator da própria origem pode tudo; outra origem travada não', () => {
    expect(codeOf(() => assertOriginAllows(sale, 'venda', 'cancelar'))).toBe('NO_ERROR');
    expect(codeOf(() => assertOriginAllows(sale, 'pdv', 'cancelar'))).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
    expect(codeOf(() => assertOriginAllows(sale, 'agente', 'valor'))).toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
  });

  it('origem livre (manual, importação, conciliação…) aceita qualquer mudança', () => {
    for (const origin of ['manual', 'importacao', 'conciliacao', 'recorrencia', 'agente', 'dda', 'migracao', 'renegociacao'] as const) {
      expect(codeOf(() => assertOriginAllows({ origin, originRef: null, documentNumber: null }, 'api', 'cancelar')), origin).toBe('NO_ERROR');
    }
  });
});
