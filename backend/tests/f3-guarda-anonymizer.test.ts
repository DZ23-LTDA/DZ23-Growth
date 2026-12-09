import { describe, expect, it } from 'vitest';

import { retentionPolicy } from '../api/src/privacy/retention/retention-policy.js';
import {
  ANONYMIZATION_LEGAL_BASIS,
  EMPTY_FINANCE_SNAPSHOT,
  anonymizationResponseText,
  financeFactDate,
  planPartyAnonymization,
} from '../api/src/privacy/subject-requests/index.js';
import * as subjectRequests from '../api/src/privacy/subject-requests/index.js';

import type { AnonymizationInput, FinanceSnapshot } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-GUARDA: a anonimização do titular usa a matriz por classe (não mais "31/12 do 5º ano para tudo"):
 *   - cada item de guarda leva a classe, a versão da política e a BASE LEGAL DA CLASSE (é o que vai para
 *     privacy_retention_records.legal_basis, não o texto genérico);
 *   - venda/pedido e título → classe 1 (título); contrato com cobrança e Pix Automático → classe 6 (contrato);
 *     linha de extrato → classe 3, e conciliada segue o título (o maior prazo);
 *   - "sem data" usa o dia de negócio de São Paulo (businessToday), não o dia UTC;
 *   - a constante FISCAL_RETENTION_YEARS e fiscalRetentionUntil saíram (prazo só na política).
 */
const DOC = { kind: 'cpf' as const, value: '52998224725' };

function finance(overrides: Partial<FinanceSnapshot> = {}): FinanceSnapshot {
  return { ...EMPTY_FINANCE_SNAPSHOT, ...overrides };
}

function input(overrides: Partial<AnonymizationInput> = {}): AnonymizationInput {
  return {
    party: { id: 'p-1', name: 'Maria da Silva', document: DOC, anonymizedAt: null },
    protocol: 'LGPD-2026-000123',
    sales: [],
    contracts: [],
    finance: finance(),
    now: new Date('2026-12-10T15:00:00.000Z'),
    ...overrides,
  };
}

describe('F3-GUARDA: anonimização com a matriz por classe', () => {
  it('cada item de guarda tem classe, versão e a base legal da classe', () => {
    const plan = planPartyAnonymization(input({
      sales: [{ id: 's-1', kind: 'venda', status: 'confirmada', issueDate: '2024-03-01' }],
      contracts: [{ id: 'c-1', number: 7, status: 'encerrado', deleted: false, billings: 3, lastBillingDate: '2025-10-10' }],
      finance: finance({
        documents: [{ id: 'd-1', direction: 'receber', status: 'ativo', openInstallments: 0, factDate: '2020-08-20' }],
        bankTransactions: [{ id: 't-1', postedOn: '2021-02-01', counterpartyName: 'MARIA DA SILVA', counterpartyDocument: '529.982.247-25' }],
        pixMandates: [{ id: 'm-1', factDate: '2026-02-01' }],
      }),
    }));
    const items = plan.retention.map((item) => ({ source: item.source, id: item.sourceId, cls: item.policyClass, v: item.policyVersion, until: item.retentionUntil, basis: item.legalBasis }));
    expect(items).toEqual([
      { source: 'sales_document', id: 's-1', cls: 'titulo', v: 1, until: '2029-12-31', basis: retentionPolicy('titulo').legalBasis },
      { source: 'sales_contract', id: 'c-1', cls: 'contrato', v: 1, until: '2030-12-31', basis: retentionPolicy('contrato').legalBasis },
      // Título com a última baixa em 2020 → 31/12/2025.
      { source: 'fin_document', id: 'd-1', cls: 'titulo', v: 1, until: '2025-12-31', basis: retentionPolicy('titulo').legalBasis },
      { source: 'fin_bank_transaction', id: 't-1', cls: 'extrato', v: 1, until: '2026-12-31', basis: retentionPolicy('extrato').legalBasis },
      { source: 'fin_pix_mandate', id: 'm-1', cls: 'contrato', v: 1, until: '2031-12-31', basis: retentionPolicy('contrato').legalBasis },
    ]);
    expect(plan.partyRetentionUntil).toBe('2031-12-31');
    // O pedido continua com a base geral (LGPD art. 16, I) e cita a matriz.
    expect(plan.legalBasis).toBe(ANONYMIZATION_LEGAL_BASIS);
    expect(plan.legalBasis).toMatch(/art\. 16, I/u);
    expect(plan.legalBasis).toMatch(/classe documental/u);
    expect(plan.legalBasis).not.toMatch(/5 anos/u);
    expect(anonymizationResponseText(plan)).toMatch(/matriz por classe documental/u);
  });

  it('extrato conciliado segue o título: o prazo é o maior entre o da linha e o do título ligado', () => {
    const plan = planPartyAnonymization(input({
      finance: finance({
        bankTransactions: [
          { id: 't-solta', postedOn: '2021-02-01', counterpartyName: 'MARIA', counterpartyDocument: null },
          { id: 't-conciliada', postedOn: '2021-02-01', counterpartyName: 'MARIA', counterpartyDocument: null, linkedFactDates: ['2023-05-05', '2022-01-01'] },
          { id: 't-titulo-antigo', postedOn: '2021-02-01', counterpartyName: 'MARIA', counterpartyDocument: null, linkedFactDates: ['2019-01-01'] },
        ],
      }),
    }));
    expect(Object.fromEntries(plan.retention.map((item) => [item.sourceId, item.retentionUntil]))).toEqual({
      't-solta': '2026-12-31', 't-conciliada': '2028-12-31', 't-titulo-antigo': '2026-12-31',
    });
  });

  it('sem data válida: o dia de negócio de São Paulo (02:30 UTC de 01/01 ainda é 31/12 em Brasília)', () => {
    expect(financeFactDate([null, 'x'], new Date('2027-01-01T02:30:00.000Z'))).toBe('2026-12-31');
    const plan = planPartyAnonymization(input({
      now: new Date('2027-01-01T02:30:00.000Z'),
      finance: finance({ pixMandates: [{ id: 'm-1', factDate: '' }] }),
    }));
    expect(plan.retention[0]!.retentionUntil).toBe('2031-12-31');
  });

  it('o prazo genérico saiu: sem FISCAL_RETENTION_YEARS nem fiscalRetentionUntil', () => {
    expect('FISCAL_RETENTION_YEARS' in subjectRequests).toBe(false);
    expect('fiscalRetentionUntil' in subjectRequests).toBe(false);
  });
});
