import { describe, expect, it } from 'vitest';

import {
  EMPTY_FINANCE_SNAPSHOT,
  PrivacySubjectError,
  anonymizationResponseText,
  financeFactDate,
  planPartyAnonymization,
  retentionDocumentOf,
} from '../api/src/privacy/subject-requests/index.js';

import type { AnonymizationInput, FinanceSnapshot, RetentionPlanItem } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-H1: o plano da anonimização cobre o financeiro novo (razão da F3).
 *   - bloqueia (409 PARTY_HAS_OPEN_FINANCE) com título aberto a receber OU a pagar, cobrança ativa, Pix
 *     Automático vivo ou pagamento sem título pendente — e diz o que resolver;
 *   - guarda (F3-GUARDA: pela classe da matriz — título e extrato até 31/12 do 5º ano depois do fato) cada título, cada linha
 *     de extrato e cada Pix Automático da pessoa, com o nome e o documento que vão sair das telas.
 * O banco real (função dz23_private.f3_anonymize_party_finance) fica em privacy-finance.integration.test.ts.
 */
const NOW = new Date('2026-12-10T15:00:00.000Z');
const DOC = { kind: 'cpf' as const, value: '52998224725' };

/**
 * F3-GUARDA: o item de guarda ganhou a classe, a versão e a base legal da classe (conferidas à parte, em
 * f3-guarda-anonymizer.test.ts); aqui fica o que este teste já conferia.
 */
const withoutPolicy = (item: RetentionPlanItem) => ({
  source: item.source, sourceId: item.sourceId, retainedName: item.retainedName, retainedDocument: item.retainedDocument, retentionUntil: item.retentionUntil,
});

function finance(overrides: Partial<FinanceSnapshot> = {}): FinanceSnapshot {
  return { ...EMPTY_FINANCE_SNAPSHOT, ...overrides };
}

function input(overrides: Partial<AnonymizationInput> = {}): AnonymizationInput {
  return {
    party: { id: 'p-1', name: 'Maria da Silva', document: DOC, anonymizedAt: null },
    protocol: 'LGPD-2026-000123',
    sales: [],
    receivables: [],
    contracts: [],
    finance: finance(),
    now: NOW,
    ...overrides,
  };
}

function failure(work: () => unknown): PrivacySubjectError {
  try {
    work();
  } catch (error) {
    if (error instanceof PrivacySubjectError) return error;
    throw error;
  }
  throw new Error('esperava PrivacySubjectError');
}

const document = (id: string, direction: 'receber' | 'pagar', openInstallments: number, factDate = '2025-06-10') => ({
  id, direction, status: 'ativo', openInstallments, factDate,
});

describe('F3-H1: pendências do financeiro bloqueiam a anonimização', () => {
  it('título a PAGAR em aberto → 409 PARTY_HAS_OPEN_FINANCE com o que resolver (nada é planejado)', () => {
    const error = failure(() => planPartyAnonymization(input({ finance: finance({ documents: [document('d-1', 'pagar', 2)] }) })));
    expect(error.statusCode).toBe(409);
    expect(error.code).toBe('PARTY_HAS_OPEN_FINANCE');
    expect(error.details).toEqual({ openReceivables: 0, openPayables: 2, activeCharges: 0, activePixMandates: 0, pendingUnappliedPayments: 0 });
    expect(error.message).toMatch(/2 parcela\(s\) a pagar em aberto/u);
    expect(error.message).toMatch(/Quite, cancele ou renegocie/u);
    expect(error.message).not.toMatch(/Maria|52998224725/u);
  });

  it('título a receber em aberto, cobrança ativa, Pix Automático vivo e pagamento sem título: tudo na mesma resposta', () => {
    const error = failure(() => planPartyAnonymization(input({
      finance: finance({ documents: [document('d-1', 'receber', 1), document('d-2', 'pagar', 0)], activeCharges: 1, activePixMandates: 1, pendingUnappliedPayments: 1 }),
    })));
    expect(error.code).toBe('PARTY_HAS_OPEN_FINANCE');
    expect(error.details).toEqual({ openReceivables: 1, openPayables: 0, activeCharges: 1, activePixMandates: 1, pendingUnappliedPayments: 1 });
    expect(error.message).toMatch(/1 parcela\(s\) a receber em aberto/u);
    expect(error.message).toMatch(/1 cobrança\(s\) ativa\(s\)/u);
    expect(error.message).toMatch(/1 Pix Automático ativo/u);
    expect(error.message).toMatch(/1 pagamento\(s\) sem título/u);
    expect(error.message).toMatch(/cancele as cobranças/u);
    expect(error.message).toMatch(/Pix Automático/u);
  });

  it('cada pendência sozinha bloqueia (cobrança, Pix Automático, pagamento sem título)', () => {
    for (const pending of [{ activeCharges: 1 }, { activePixMandates: 1 }, { pendingUnappliedPayments: 1 }]) {
      expect(failure(() => planPartyAnonymization(input({ finance: finance(pending) }))).code, JSON.stringify(pending)).toBe('PARTY_HAS_OPEN_FINANCE');
    }
  });

  it('pessoa já anonimizada recusa antes de olhar o financeiro (o pedido repetido não vira 409 de pendência)', () => {
    const error = failure(() => planPartyAnonymization(input({
      party: { id: 'p-1', name: 'Titular anonimizado LGPD-2026-000001', document: null, anonymizedAt: '2026-12-01T10:00:00.000Z' },
      finance: finance({ documents: [document('d-1', 'pagar', 1)] }),
    })));
    expect(error.code).toBe('PARTY_ALREADY_ANONYMIZED');
  });

  it('título quitado, cancelado ou renegociado (sem parcela aberta) não bloqueia', () => {
    const plan = planPartyAnonymization(input({ finance: finance({ documents: [document('d-1', 'receber', 0), { ...document('d-2', 'pagar', 0), status: 'cancelado' }] }) }));
    expect(plan.retention.map((item) => [item.source, item.sourceId])).toEqual([['fin_document', 'd-1'], ['fin_document', 'd-2']]);
  });
});

describe('F3-H1: guarda fiscal e contábil do financeiro', () => {
  it('títulos, linhas de extrato e Pix Automático: retention_until = 31/12 do 5º ano depois do fato', () => {
    const plan = planPartyAnonymization(input({
      finance: finance({
        documents: [document('d-1', 'receber', 0, '2025-06-10'), document('d-2', 'pagar', 0, '2026-01-05')],
        bankTransactions: [{ id: 't-1', postedOn: '2025-06-12', counterpartyName: 'MARIA DA SILVA', counterpartyDocument: '529.982.247-25' }],
        pixMandates: [{ id: 'm-1', factDate: '2026-11-30' }],
      }),
    }));
    expect(plan.retention.map(withoutPolicy)).toEqual([
      { source: 'fin_document', sourceId: 'd-1', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2030-12-31' },
      { source: 'fin_document', sourceId: 'd-2', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
      // A linha do extrato guarda o que vai sair dela: o nome e o documento da contraparte como vieram do banco.
      { source: 'fin_bank_transaction', sourceId: 't-1', retainedName: 'MARIA DA SILVA', retainedDocument: DOC, retentionUntil: '2030-12-31' },
      { source: 'fin_pix_mandate', sourceId: 'm-1', retainedName: 'Maria da Silva', retainedDocument: DOC, retentionUntil: '2031-12-31' },
    ]);
    // F3-GUARDA: título → classe 1, extrato → classe 3, Pix Automático → classe 6 (contrato).
    expect(plan.retention.map((item) => item.policyClass)).toEqual(['titulo', 'titulo', 'extrato', 'contrato']);
    expect(plan.partyRetentionUntil).toBe('2031-12-31');
    expect(plan.retained.join(' ')).toMatch(/2 título\(s\) do financeiro .*1 linha\(s\) de extrato e 1 Pix Automático/u);
    expect(plan.retained.join(' ')).toMatch(/até 2031-12-31/u);
    expect(anonymizationResponseText(plan)).not.toMatch(/Maria|52998224725/u);
  });

  it('linha do extrato sem nome da contraparte guarda o nome do cadastro; documento que não é CPF/CNPJ não entra na guarda', () => {
    const plan = planPartyAnonymization(input({
      finance: finance({ bankTransactions: [{ id: 't-1', postedOn: '2025-01-02', counterpartyName: null, counterpartyDocument: 'AG 1234 CC 5' }] }),
    }));
    expect(plan.retention.map(withoutPolicy)).toEqual([
      { source: 'fin_bank_transaction', sourceId: 't-1', retainedName: 'Maria da Silva', retainedDocument: null, retentionUntil: '2030-12-31' },
    ]);
  });

  it('a guarda do financeiro soma com a das vendas: a maior data vale para o cadastro', () => {
    const plan = planPartyAnonymization(input({
      sales: [{ id: 's-1', kind: 'venda', status: 'confirmada', issueDate: '2027-02-01' }],
      finance: finance({ documents: [document('d-1', 'receber', 0, '2025-06-10')] }),
    }));
    expect(plan.partyRetentionUntil).toBe('2032-12-31');
    expect(plan.retention.map((item) => item.source)).toEqual(['sales_document', 'fin_document']);
  });

  it('sem financeiro: o texto da guarda é o da F2 (nada novo)', () => {
    const plan = planPartyAnonymization(input());
    expect(plan.retention).toEqual([]);
    expect(plan.retained).toEqual([]);
  });

  it('documento da guarda: CPF com 11 dígitos e CNPJ (alfanumérico) com 14; o resto fica de fora', () => {
    expect(retentionDocumentOf('529.982.247-25')).toEqual({ kind: 'cpf', value: '52998224725' });
    expect(retentionDocumentOf('12.ABC.345/01DE-35')).toEqual({ kind: 'cnpj', value: '12ABC34501DE35' });
    expect(retentionDocumentOf('11.222.333/0001-81')).toEqual({ kind: 'cnpj', value: '11222333000181' });
    expect(retentionDocumentOf('123')).toBeNull();
    expect(retentionDocumentOf(null)).toBeNull();
  });

  it('data do fato do título: a mais recente entre competência, vencimentos e baixas (guarda a mais, nunca a menos)', () => {
    expect(financeFactDate(['2025-03-01', '2025-06-10', null, '2025-05-02'])).toBe('2025-06-10');
    expect(financeFactDate([null, undefined, 'lixo'], NOW)).toBe('2026-12-10');
  });
});
