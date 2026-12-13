import { describe, expect, it } from 'vitest';

import { FISCAL_FINANCE_CONTRACT_VERSION as FINANCE_SIDE_VERSION } from '../api/src/finance/withholding/index.js';
import {
  FISCAL_FINANCE_CONTRACT_VERSION,
  SettlementLinkError,
  allocateWithholding,
  assertContractVersion,
  computeSettlementLink,
} from '../api/src/fiscal/settlement/index.js';

import type { SettlementLinkInput } from '../api/src/fiscal/settlement/index.js';

/*
 * F4-H4 (ADR-0006 §2.2, §2.3 e §2.5): o vínculo nota × liquidação é uma função pura do estado da nota e do título.
 * differenceCents = expectedNetCents − settledCents; conferido com diferença 0, pendente com parcela aberta, divergente com o
 * motivo. Split payment só como contrato: pendente_norma e nenhum valor muda. Valores SINTETICOS.
 */
const NOTE = '11111111-1111-4111-8111-111111111111';
const OTHER_NOTE = '22222222-2222-4222-8222-222222222222';
const TITLE = '33333333-3333-4333-8333-333333333333';

function input(patch: Partial<SettlementLinkInput> = {}, title: Partial<SettlementLinkInput['title']> = {}): SettlementLinkInput {
  return {
    fiscal: { id: NOTE, status: 'autorizada', totalCents: 100_000, factDate: '2026-12-20' },
    withheld: { iss: 5_000, irrf: 1_500 },
    withholdingPending: false,
    notesOnTitle: [{ fiscalDocumentId: NOTE, expectedNetCents: 93_500 }],
    splitStartsOn: null,
    ...patch,
    title: {
      id: TITLE, status: 'ativo', hasOpenInstallment: true, cashSettledCents: 0, discountCents: 0, returnedCents: 0,
      cancelledInstallments: false, renegotiatedInstallments: false, lastSettlementId: null, settledOn: null, ...title,
    },
  };
}

describe('F4-H4: repartição da retenção entre as parcelas abertas', () => {
  it('reparte pelo aberto de cada parcela (maior resto, empate na menor posição)', () => {
    expect(allocateWithholding(5_000, [{ installmentId: 'a', openCents: 33_334 }, { installmentId: 'b', openCents: 33_333 }, { installmentId: 'c', openCents: 33_333 }]))
      .toEqual([{ installmentId: 'a', amountCents: 1_667 }, { installmentId: 'b', amountCents: 1_667 }, { installmentId: 'c', amountCents: 1_666 }]);
    expect(allocateWithholding(5_000, [{ installmentId: 'a', openCents: 100_000 }])).toEqual([{ installmentId: 'a', amountCents: 5_000 }]);
    expect(allocateWithholding(0, [{ installmentId: 'a', openCents: 100 }])).toEqual([]);
  });
});

describe('F4-H4: vínculo nota × liquidação', () => {
  it('baixa do líquido esperado deixa o vínculo conferido', () => {
    const link = computeSettlementLink(input({}, { hasOpenInstallment: false, cashSettledCents: 93_500, lastSettlementId: TITLE, settledOn: '2027-01-10' }));
    expect(link).toMatchObject({
      grossCents: 100_000, withheld: { iss: 5_000, irrf: 1_500, pis_retido: 0, cofins_retido: 0, csll: 0, inss: 0 }, expectedNetCents: 93_500,
      settledCents: 93_500, differenceCents: 0, state: 'conferido', reason: null, settledOn: '2027-01-10', contractVersion: FISCAL_FINANCE_CONTRACT_VERSION,
    });
  });

  it('baixa a menor deixa divergente com a diferença', () => {
    const link = computeSettlementLink(input({}, { hasOpenInstallment: false, cashSettledCents: 93_000, discountCents: 500 }));
    expect(link).toMatchObject({ settledCents: 93_000, discountCents: 500, differenceCents: 500, state: 'divergente', reason: 'desconto_concedido' });
  });

  it('baixa parcial com parcela aberta fica pendente', () => {
    expect(computeSettlementLink(input({}, { cashSettledCents: 50_000 }))).toMatchObject({ differenceCents: 43_500, state: 'pendente', reason: null });
  });

  it('pago a mais, nota cancelada com título ativo e retenção pendente ficam divergentes com o motivo', () => {
    expect(computeSettlementLink(input({}, { hasOpenInstallment: false, cashSettledCents: 94_000 }))).toMatchObject({ differenceCents: -500, state: 'divergente', reason: 'pago_a_mais' });
    expect(computeSettlementLink(input({ fiscal: { id: NOTE, status: 'cancelada', totalCents: 100_000, factDate: '2026-12-20' }, withheld: {} })))
      .toMatchObject({ state: 'divergente', reason: 'nota_cancelada', expectedNetCents: 100_000 });
    expect(computeSettlementLink(input({ withheld: {}, withholdingPending: true }))).toMatchObject({ state: 'divergente', reason: 'retencao_pendente' });
    expect(computeSettlementLink(input({}, { hasOpenInstallment: false, cancelledInstallments: true }))).toMatchObject({ state: 'divergente', reason: 'titulo_cancelado' });
    expect(computeSettlementLink(input({}, { status: 'renegociado', hasOpenInstallment: false, renegotiatedInstallments: true })))
      .toMatchObject({ state: 'divergente', reason: 'titulo_renegociado' });
  });

  it('título que cobre duas notas reparte o recebido pelo líquido de cada uma (soma exata)', () => {
    const notes = [{ fiscalDocumentId: NOTE, expectedNetCents: 93_500 }, { fiscalDocumentId: OTHER_NOTE, expectedNetCents: 50_001 }];
    const first = computeSettlementLink(input({ notesOnTitle: notes }, { hasOpenInstallment: false, cashSettledCents: 143_501 }));
    const second = computeSettlementLink(input({ fiscal: { id: OTHER_NOTE, status: 'autorizada', totalCents: 50_001, factDate: '2026-12-20' }, withheld: {}, notesOnTitle: notes },
      { hasOpenInstallment: false, cashSettledCents: 143_501 }));
    expect(first.settledCents + second.settledCents).toBe(143_501);
    expect([first.state, second.state]).toEqual(['conferido', 'conferido']);
  });

  it('split fica pendente_norma e não muda valor', () => {
    const link = computeSettlementLink(input({}, { hasOpenInstallment: false, cashSettledCents: 93_500 }));
    expect(link).toMatchObject({ splitStatus: 'pendente_norma', segregatedIbsCents: null, segregatedCbsCents: null, splitReference: null, expectedNetCents: 93_500, state: 'conferido' });
  });

  it('sem regra de início do split, nenhuma linha é nao_aplicavel; com a regra, só fato antes dela', () => {
    expect(computeSettlementLink(input({ splitStartsOn: null })).splitStatus).toBe('pendente_norma');
    expect(computeSettlementLink(input({ splitStartsOn: '2027-01-01' })).splitStatus).toBe('nao_aplicavel');
    expect(computeSettlementLink(input({ splitStartsOn: '2026-12-20' })).splitStatus).toBe('pendente_norma');
  });

  it('versão desconhecida no vínculo → FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED; a constante é a mesma nos dois lados', () => {
    expect(FISCAL_FINANCE_CONTRACT_VERSION).toBe('fiscal-finance-contract:v1');
    expect(FINANCE_SIDE_VERSION).toBe(FISCAL_FINANCE_CONTRACT_VERSION);
    expect(() => assertContractVersion('fiscal-finance-contract:v1')).not.toThrow();
    expect(() => assertContractVersion('fiscal-finance-contract:v2')).toThrow(SettlementLinkError);
    try {
      assertContractVersion('fiscal-finance-contract:v2');
    } catch (error) {
      expect(error).toMatchObject({ code: 'FISCAL_FINANCE_CONTRACT_VERSION_UNSUPPORTED', statusCode: 409 });
    }
  });
});
