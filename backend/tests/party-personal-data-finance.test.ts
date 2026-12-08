import { describe, expect, it } from 'vitest';

import { EMPTY_FINANCE_EXPORT, PERSONAL_DATA_EXPORT_NOTICE, buildPartyPersonalDataExport } from '../api/src/privacy/subject-requests/index.js';

import type { PartyPersonalDataSource } from '../api/src/privacy/subject-requests/index.js';

/*
 * F3-H1: a exportação do titular (GET /api/parties/:id/personal-data) ganha a seção `finance` — títulos (com
 * as parcelas), baixas, cobranças, mensagens da régua (só canal, situação e envio: o corpo nunca é guardado),
 * Pix Automático e linhas de extrato — só da pessoa pedida. O repositório lê; a montagem é pura.
 */
const NOW = new Date('2026-12-10T15:00:00.000Z');

function source(overrides: Partial<PartyPersonalDataSource> = {}): PartyPersonalDataSource {
  return {
    party: {
      id: 'p-1', kind: 'pf', roles: ['customer'], name: 'Maria da Silva', tradeName: null, document: { kind: 'cpf', value: '52998224725' },
      stateRegistration: null, stateRegistrationUf: null, municipalRegistration: null, email: 'maria@exemplo.test', phone: null, mobile: null,
      birthDate: null, notes: null, tags: [], active: true, deleted: false, anonymizedAt: null, retentionUntil: null,
      createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
    },
    addresses: [], contacts: [], sales: [], receivables: [], contracts: [], opportunities: [], creditChecks: [], importRows: 0,
    privacyRequests: [], auditEvents: 0,
    ...overrides,
  };
}

const finance = {
  titles: [{
    id: 'd-1', direction: 'pagar' as const, description: 'Aluguel de março', documentNumber: 'NF 9', competenceDate: '2026-03-01', status: 'ativo',
    totalCents: 150_000, retentionUntil: null,
    installments: [{ id: 'i-1', number: 1, dueDate: '2026-03-10', amountCents: 150_000, paidCents: 150_000, status: 'paga' }],
  }],
  settlements: [{ id: 's-1', installmentId: 'i-1', kind: 'baixa' as const, paidOn: '2026-03-10', totalCents: 150_000, method: 'pix' }],
  charges: [{ id: 'c-1', installmentId: 'i-1', kind: 'pix', status: 'paga', amountCents: 150_000, dueDate: '2026-03-10', paidAt: '2026-03-10T13:00:00.000Z', payer: { name: 'Maria da Silva' } }],
  dunningMessages: [{ channel: 'email', status: 'enviada', sentAt: '2026-03-07T11:00:00.000Z' }],
  pixMandates: [{ id: 'm-1', status: 'cancelada', frequency: 'mensal', startDate: '2026-01-05', endDate: null, authorizedAt: null, cancelledAt: '2026-02-01T10:00:00.000Z' }],
  bankTransactions: [{ id: 't-1', postedOn: '2026-03-10', amountCents: -150_000, description: 'PIX ENVIADO MARIA', counterpartyName: 'MARIA DA SILVA', counterpartyDocument: '52998224725' }],
};

describe('F3-H1: exportação do titular com o financeiro', () => {
  it('traz títulos, baixas, cobranças, mensagens da régua (canal, situação e envio), Pix Automático e extrato', () => {
    const exported = buildPartyPersonalDataExport(source({ finance }), NOW);
    expect(exported.finance).toEqual(finance);
    expect(Object.keys(exported.finance.dunningMessages[0]!).sort()).toEqual(['channel', 'sentAt', 'status']);
    // Cópia: mexer no resultado não muda a fonte.
    exported.finance.titles[0]!.installments.push({ id: 'x', number: 2, dueDate: '2026-04-10', amountCents: 1, paidCents: 0, status: 'aberta' });
    expect(finance.titles[0]!.installments).toHaveLength(1);
  });

  it('sem financeiro (ou repositório antigo sem a seção): listas vazias, nunca ausente', () => {
    expect(buildPartyPersonalDataExport(source(), NOW).finance).toEqual(EMPTY_FINANCE_EXPORT);
    expect(EMPTY_FINANCE_EXPORT).toEqual({ titles: [], settlements: [], charges: [], dunningMessages: [], pixMandates: [], bankTransactions: [] });
  });

  it('o aviso diz que o financeiro é guardado por 5 anos', () => {
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/financeiro/u);
    expect(PERSONAL_DATA_EXPORT_NOTICE).toMatch(/5 anos/u);
  });
});
