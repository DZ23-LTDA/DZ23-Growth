import { beforeEach, describe, expect, it } from 'vitest';

import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { isDz23FiscalDocument } from '../api/src/fiscal/providers/translation/dz23-document.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { NFE_RULE, matrizSintetica, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * O compositor da emissão a partir da venda, do contrato e do PDV (H1) leva ao documento `dz23-documento-fiscal/1` a
 * IDENTIFICAÇÃO que o emissor exige e o motor não tem: emitente (estabelecimento da A3), destinatário (cadastro da pessoa),
 * código e unidade de cada item (catálogo), pagamentos (parcelas da venda), data e hora de emissão no fuso do
 * estabelecimento e o id do cálculo (o mesmo do snapshot gravado). Tudo lido no servidor; nada do navegador. SINTETICO.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-ident', companyId: 'company-SINTETICO-ident' };
const KEY = (suffix: string) => `chave-emissao-ident-${suffix}-SINTETICO`;
let h: SalesFiscalHarness;
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- JSON livre do corpo traduzido no teste

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
});

describe('identificação no documento do DZ23 (compositor da venda)', () => {
  it('venda → emitente, destinatário, itens, pagamentos, dhEmi no fuso e o id do cálculo gravado', async () => {
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }, { itemId: h.cadeira.id, quantity: '2', unitPriceCents: 25000 }],
      { ruleId: NFE_RULE });
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    const issued = await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('1') });
    const document = h.provider.issued.at(-1)!.document as Json;
    expect(isDz23FiscalDocument(document)).toBe(true);
    expect(document.calculoId).toBe(issued.document.calculationId);
    expect(document.operacao.impostos).toMatchObject({ icms: { cst: expect.any(String) }, pisCofins: expect.any(Object), ibsCbs: { cClassTrib: '000001' } });
    expect(document.identificacao).toEqual({
      dhEmi: '2026-12-20T09:00:00-03:00',
      presenca: 'nao_presencial',
      emitente: {
        cnpj: '12345678000195', nome: 'Matriz SINTETICO', inscricaoEstadual: '110042490114', inscricaoMunicipal: '12345',
        endereco: { logradouro: 'Rua SINTETICO', numero: '1', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR', cidade: null },
      },
      destinatario: {
        documento: { tipo: 'cnpj', valor: '11222333000181' }, nome: 'Cliente Contribuinte SINTETICO', inscricaoEstadual: '110042490114', inscricaoMunicipal: null,
        email: null,
        endereco: { logradouro: 'Rua A', numero: '10', complemento: null, bairro: 'Centro', municipioIbge: '3550308', uf: 'SP', cep: '01001000', pais: 'BR', cidade: 'São Paulo' },
      },
      itens: [
        { itemId: sale.items[0]!.id, codigo: 'MESA', unidade: 'UN', gtin: null },
        { itemId: sale.items[1]!.id, codigo: 'CAD', unidade: 'UN', gtin: null },
      ],
      pagamentos: sale.installments.map((entry) => ({ forma: entry.method, valorCents: entry.amountCents, vencimento: entry.dueDate })),
      informacoesAdicionais: null,
    });
  });

  it('o cliente sem bairro no endereço: a tradução da NF-e recusa com o campo, antes de qualquer envio', async () => {
    const semBairro = await h.parties.create(undefined, SCOPE, {
      kind: 'pj', roles: ['customer'], name: 'Cliente Sem Bairro SINTETICO', document: { kind: 'cnpj', value: '11444777000161' }, taxpayerIndicator: 'nao_contribuinte',
      addresses: [{ kind: 'principal', street: 'Rua B', number: '20', cityIbge: '3550308', state: 'SP', postalCode: '01001000' }],
    }, 'user-dono');
    const sale = await h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100000 }], { ruleId: NFE_RULE, partyId: semBairro.id });
    const { previewHash } = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    await h.service.issue(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe', previewHash, idempotencyKey: KEY('2') });
    const document = h.provider.issued.at(-1)!.document as Json;
    expect(() => translateDz23ToOpenNotasV2(document, 'nfe')).toThrow(expect.objectContaining({ reason: 'FISCAL_TRANSLATION_DATA_MISSING',
      field: 'identificacao.destinatario.endereco.bairro' }));
  });

  it('PDV com consumidor final: destinatário nulo e operação presencial', async () => {
    const posSaleId = '0c5a0000-0000-4000-8000-0000000a0001';
    await h.posSale(posSaleId, [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 10000 }]);
    const origin = { kind: 'pdv' as const, id: posSaleId };
    const { previewHash } = await h.service.preview(h.actor(), origin, { type: 'nfce' });
    await h.service.issue(h.actor(), origin, { type: 'nfce', previewHash, idempotencyKey: KEY('3') });
    const document = h.provider.issued.at(-1)!.document as Json;
    expect(document.identificacao).toMatchObject({ presenca: 'presencial', destinatario: null, itens: [{ codigo: 'MESA', unidade: 'UN' }] });
  });
});
