import { describe, expect, it, vi } from 'vitest';

import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { translateDz23ToFocus } from '../api/src/fiscal/providers/focus/translate/index.js';
import { focusRequiredFieldProblems } from '../scripts/simuladores/focus-nfe-simulador.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { matrizSintetica } from './helpers/sales-fiscal-harness.js';

/*
 * Item 2 (F4, tradutor): devolução e complementar pela Focus NFe. A tabela oficial de campos da Focus
 * (`evidencias/F04/D2/fontes/focus-campos-nfe/campos-nfe-NotaFiscalXML.html`) documenta `notas_referenciadas[]` (Coleção
 * 0–500, NotaReferenciadaXML) com `chave_nfe` (tag refNFe) e `finalidade_emissao` (finNFe 2 complementar, 4 devolução).
 * A ponte deixa de recusar: finalidade, tipo de operação (tpNF) e notas referenciadas vão no corpo; o simulador da Focus
 * recusa devolução/complementar sem a chave referenciada (44 dígitos com DV). Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-focus-dev', companyId: 'company-SINTETICO-focus-dev' };
const CITIES: Readonly<Record<string, string>> = { 3550308: 'São Paulo' };
const ctx = { cityName: async (ibge: string) => CITIES[ibge] ?? null, rntrc: null };
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo livre da Focus no teste

async function harness() {
  const h = await fiscalReturnHarness(SCOPE);
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  return h;
}

describe('Focus NFe: devolução e complementar (notas_referenciadas)', () => {
  it('devolução: finalidade 4, entrada, chave da original em notas_referenciadas, pagamento 90; o simulador aceita', async () => {
    const h = await harness();
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const ref = { source: 'emitida' as const, documentId: original.id };
    const preview = await h.returns.preview(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '1' }] });
    await h.returns.issue(h.actor(), ref, { lines: [{ itemId: mesa!, quantity: '1' }], previewHash: preview.previewHash, idempotencyKey: 'chave-focus-devolucao-SINTETICO-1' });
    const body = await translateDz23ToFocus(h.provider.issued.at(-1)!.document, 'nfe', ctx) as Json;
    expect(body).toMatchObject({ finalidade_emissao: '4', tipo_documento: '0', notas_referenciadas: [{ chave_nfe: original.accessKey }] });
    expect(body.formas_pagamento).toEqual([expect.objectContaining({ forma_pagamento: '90', valor_pagamento: '0.00' })]);
    expect(focusRequiredFieldProblems('nfe', body)).toEqual([]);
  });

  it('complementar: finalidade 2 e a chave da original; o simulador aceita', async () => {
    const h = await harness();
    const { document: original, items: [mesa] } = await h.invoicedSale();
    const input = { kind: 'valor' as const, itemId: mesa!, amountCents: 5000, reason: 'Reajuste SINTETICO de preço' };
    const preview = await h.complementary.preview(h.actor(), original.id, input);
    await h.complementary.issue(h.actor(), original.id, { ...input, previewHash: preview.previewHash, idempotencyKey: 'chave-focus-complementar-SINTETICO-1' });
    const body = await translateDz23ToFocus(h.provider.issued.at(-1)!.document, 'nfe', ctx) as Json;
    expect(body).toMatchObject({ finalidade_emissao: '2', tipo_documento: '1', notas_referenciadas: [{ chave_nfe: original.accessKey }] });
    expect(focusRequiredFieldProblems('nfe', body)).toEqual([]);
  });

  it('simulador: devolução/complementar sem a nota referenciada (ou chave inválida) é recusada; nota normal não exige', () => {
    const base = { natureza_operacao: 'X', data_emissao: '2026-12-20T09:00:00-03:00', tipo_documento: '0', local_destino: '1', consumidor_final: '0',
      presenca_comprador: '9', modalidade_frete: '9', cnpj_emitente: '12345678000195', cnpj_destinatario: '11222333000181', nome_destinatario: 'X',
      items: [], formas_pagamento: [{ forma_pagamento: '90', valor_pagamento: '0.00' }] };
    expect(focusRequiredFieldProblems('nfe', { ...base, finalidade_emissao: '4' })).toEqual(expect.arrayContaining([expect.objectContaining({ campo: 'notas_referenciadas' })]));
    expect(focusRequiredFieldProblems('nfe', { ...base, finalidade_emissao: '2', notas_referenciadas: [{ chave_nfe: '123' }] }))
      .toEqual(expect.arrayContaining([expect.objectContaining({ campo: 'notas_referenciadas[0].chave_nfe' })]));
    expect(focusRequiredFieldProblems('nfe', { ...base, finalidade_emissao: '1' }).filter((problem) => problem.campo.startsWith('notas_referenciadas'))).toEqual([]);
  });

  it('capacidade: a Focus oferece devolução e complementar na NF-e (não na NFC-e)', () => {
    const focus = new FocusProviderAdapter({ fetch: vi.fn() as unknown as typeof fetch });
    expect(focus.capabilities().byModel.nfe?.finalities).toEqual(['devolucao', 'complementar']);
    expect(focus.capabilities().byModel.nfe?.unavailableFinalities).toBeUndefined();
    expect(focus.capabilities().byModel.nfce?.finalities).toBeUndefined();
  });
});
