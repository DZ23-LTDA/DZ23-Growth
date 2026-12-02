import { describe, expect, it } from 'vitest';

import { buildPartyPersonalDataExport, isOpenReceivableStatus } from '../api/src/privacy/subject-requests/index.js';

import type { PartyPersonalDataSource } from '../api/src/privacy/subject-requests/index.js';

/*
 * F2-FIX9 (onda 4, MÉDIOs da LGPD): o que vai ao titular e o que decide a anonimização não dependem
 * de maiúscula/espaço nem da grafia no masculino do status gravado.
 *   - total de vendas do export: venda "Cancelada " não entra (antes inflava o valor entregue);
 *   - título "pago"/"cancelado"/" PAGA " é liquidado (antes contava como aberto e recusava o pedido).
 */
function source(sales: PartyPersonalDataSource['sales']): PartyPersonalDataSource {
  return {
    party: {
      id: 'p1', kind: 'pf', roles: ['customer'], name: 'Titular', tradeName: null, document: null, stateRegistration: null,
      stateRegistrationUf: null, municipalRegistration: null, email: null, phone: null, mobile: null, birthDate: null,
      notes: null, tags: [], active: true,
    } as unknown as PartyPersonalDataSource['party'],
    addresses: [], contacts: [], sales, receivables: [], contracts: [], opportunities: [], creditChecks: [],
    importRows: 0, privacyRequests: [], auditEvents: 0,
  };
}

describe('F2-FIX9: LGPD — status normalizado', () => {
  it('export: vendas canceladas em qualquer grafia ficam fora do total entregue ao titular', () => {
    const exported = buildPartyPersonalDataExport(source([
      { id: 'v1', kind: 'venda', number: 1, status: 'confirmada', issueDate: '2026-01-10', totalCents: 10_000 },
      { id: 'v2', kind: 'venda', number: 2, status: 'Cancelada ', issueDate: '2026-02-10', totalCents: 50_000 },
      { id: 'v3', kind: 'venda', number: 3, status: 'CANCELADO', issueDate: '2026-03-10', totalCents: 70_000 },
    ]), new Date('2026-12-10T12:00:00.000Z'));
    expect(exported.sales.totalCents).toBe(10_000);
    expect(exported.sales.count).toBe(3);
  });

  it('título liquidado: paga/pago/cancelada/cancelado em qualquer caixa não é aberto; aberto, vencido e vazio são', () => {
    for (const status of ['paga', 'pago', ' PAGA ', 'cancelada', 'Cancelado', 'CANCELADA']) expect(isOpenReceivableStatus(status), status).toBe(false);
    for (const status of ['aberta', 'vencida', '', 'qualquer']) expect(isOpenReceivableStatus(status), status).toBe(true);
  });
});
