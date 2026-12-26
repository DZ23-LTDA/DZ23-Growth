import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { modelActions } from '../api/src/fiscal/catalog/index.js';
import { FocusProviderAdapter } from '../api/src/fiscal/providers/focus/focus-provider.adapter.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/v2/client.js';
import { OPEN_NOTAS_V2_MODELS } from '../api/src/fiscal/providers/open-notas/v2/models/index.js';
import { startOpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { toOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/index.js';
import { CNPJ_SINTETICO, chave44Sintetica, documentoV2 } from './fixtures/open-notas/documentos-v2.js';
import { SINTETICO_CONNECTION_REF, SINTETICO_EST } from './helpers/fiscal-issuance-fakes.js';
import { corpoPublico, simuladorConfere } from './helpers/open-notas-contrato.js';

import type { OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import type { ProviderContext } from '../api/src/fiscal/providers/index.js';

/*
 * F4-E4: devolução (finNFe 4) e complementar (finNFe 2) nos dois emissores e no simulador do open_notas_br:
 *   - open_notas_br (padrão, contrato ONB-102): oferece as duas na NF-e, exige NFref/refNFe com DV (adaptador E simulador);
 *   - Focus (ponte): a tabela oficial de campos documenta `notas_referenciadas[].chave_nfe` → oferece as duas na NF-e (a
 *     tradução e o simulador da Focus: `focus-devolucao-complementar.test.ts`);
 *   - catálogo de modelos: "Devolver" em NF-e e NFC-e e "Complementar" só em NF-e, pela capacidade da NF-e no emissor.
 * Dados SINTETICOS.
 */
const ONB_KEY = 'onb-SINTETICO-chave-e4-devolucao-01';
const REF = 'a'.repeat(31) + '1';
/** A mesma chave com o DV trocado (nunca válido). */
const wrongDigit = (key: string) => `${key.slice(0, 43)}${(Number(key.charAt(43)) + 1) % 10}`;

function withReference(finality: '2' | '4', keys: string[] | null): Record<string, unknown> {
  const doc = documentoV2('nfe') as { documento: { ide: Record<string, unknown>; pag?: unknown } } & Record<string, unknown>;
  doc.documento.ide = { ...doc.documento.ide, finNFe: finality, ...(keys ? { NFref: keys.map((refNFe) => ({ refNFe })) } : {}) };
  // Devolução só com tPag 90 e valor zero (MOC 7.0, YA02, 871): o emissor confere, e desde a R27-B2 o simulador também.
  if (finality === '4') doc.documento.pag = { detPag: [{ indPag: '0', tPag: '90', vPag_cents: 0 }] };
  return doc;
}

describe('F4-E4: open_notas_br (adaptador e simulador)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: ONB_KEY, cnpj: CNPJ_SINTETICO }] });
  });
  afterAll(async () => {
    await simulator.close();
  });
  const ctx = (): ProviderContext => ({
    tenantId: 'tenant-SINTETICO-e4', companyId: 'company-SINTETICO-e4', establishmentId: SINTETICO_EST, emitterCnpj: CNPJ_SINTETICO,
    environment: 'simulacao', credential: { apiKey: ONB_KEY, connectionRef: SINTETICO_CONNECTION_REF },
  });

  it('capacidades: a NF-e oferece devolução e complementar (contrato e /v2/capacidades do simulador)', async () => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    expect(adapter.capabilities().byModel.nfe?.finalities).toEqual(['devolucao', 'complementar']);
    expect(adapter.capabilities().byModel.nfce?.finalities).toBeUndefined();
    const live = await adapter.loadCapabilities(ctx());
    expect(live.capabilities.byModel.nfe?.finalities).toEqual(['devolucao', 'complementar']);
    expect(live.capabilities.byModel.nfse?.finalities).toBeUndefined();
  });

  it('devolução com a chave da original é autorizada no simulador; sem referência o adaptador recusa antes de enviar', async () => {
    const adapter = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
    const outcome = await adapter.issue(ctx(), { type: 'nfe', reference: REF, document: withReference('4', [chave44Sintetica('55', 7)]) });
    expect(outcome.status).toBe('autorizada');
    const fetchSpy = vi.fn(globalThis.fetch);
    const guarded = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url, fetch: fetchSpy });
    await expect(guarded.issue(ctx(), { type: 'nfe', reference: 'b'.repeat(31) + '2', document: withReference('2', null) }))
      .rejects.toMatchObject({ code: expect.any(String), message: expect.stringContaining('leiaute') });
    await expect(guarded.issue(ctx(), { type: 'nfe', reference: 'c'.repeat(31) + '3', document: withReference('4', [wrongDigit(chave44Sintetica('55', 3))]) }))
      .rejects.toMatchObject({ message: expect.stringContaining('leiaute') });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('o construtor do modelo confere NFref só quando finNFe é 2 ou 4', () => {
    expect(() => OPEN_NOTAS_V2_MODELS.nfe!.build(withReference('4', null))).toThrow(/leiaute/u);
    expect(() => OPEN_NOTAS_V2_MODELS.nfe!.build(documentoV2('nfe'))).not.toThrow();
  });

  it('simulador recusa devolução sem referência, referência fora da forma e finalidade num modelo que não oferece', () => {
    const publico = (doc: Record<string, unknown>, type: 'nfe' | 'nfce') => corpoPublico(toOpenNotasV2(doc, type, { reference: REF, replaces: null, environment: 'simulacao' }), type);
    const devolucao = publico(withReference('4', [chave44Sintetica('55', 1)]), 'nfe');
    expect(() => simuladorConfere(devolucao, 'nfe')).not.toThrow();
    expect(() => simuladorConfere(publico(documentoV2('nfe'), 'nfe'), 'nfe')).not.toThrow();
    const { NFref: _referencias, ...semReferencia } = devolucao;
    expect(() => simuladorConfere(semReferencia, 'nfe')).toThrow();
    expect(() => simuladorConfere({ ...devolucao, NFref: ['123'] }, 'nfe')).toThrow();
    expect(() => simuladorConfere({ ...publico(documentoV2('nfce'), 'nfce'), finNFe: '4', NFref: [chave44Sintetica('65', 1)] }, 'nfce')).toThrow();
  });
});

describe('F4-E4: Focus (ponte) e catálogo de modelos', () => {
  it('Focus: devolução e complementar oferecidas na NF-e (notas_referenciadas da tabela oficial), não na NFC-e', () => {
    const focus = new FocusProviderAdapter({ fetch: vi.fn() as unknown as typeof fetch });
    expect(focus.capabilities().byModel.nfe!.finalities).toEqual(['devolucao', 'complementar']);
    expect(focus.capabilities().byModel.nfe!.unavailableFinalities).toBeUndefined();
    expect(focus.capabilities().byModel.nfce!.finalities).toBeUndefined();
  });

  it('ações: Devolver em NF-e e NFC-e, Complementar só em NF-e, pela capacidade da NF-e no emissor', () => {
    const onb = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680' }).capabilities().byModel;
    expect(modelActions(onb.nfe!, 'nfe', onb.nfe!)).toMatchObject({ returnNote: true, complementary: true });
    expect(modelActions(onb.nfce!, 'nfce', onb.nfe!)).toMatchObject({ returnNote: true, complementary: false });
    // R27-B0: a NFS-e municipal não tem emissor no contrato publicado; a do padrão nacional não tem devolução nem complementar.
    expect(onb.nfse).toBeUndefined();
    expect(modelActions(onb.nfse_nacional!, 'nfse_nacional', onb.nfe!)).toMatchObject({ returnNote: false, complementary: false });
    const focusNfe = new FocusProviderAdapter().capabilities().byModel.nfe!;
    expect(modelActions(focusNfe, 'nfe', focusNfe)).toMatchObject({ returnNote: true, complementary: true });
    expect(modelActions(null, 'nfe', onb.nfe!)).toMatchObject({ returnNote: false, complementary: false });
  });

  it('FIX-O9 (item 12): comprovante de entrega e seu cancelamento (CT-e), encerrar, incluir condutor e incluir DF-e (MDF-e), pelo emissor', () => {
    const onb = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: 'http://127.0.0.1:4680' }).capabilities().byModel;
    const focus = new FocusProviderAdapter().capabilities().byModel;
    const none = { deliveryProof: false, cancelDeliveryProof: false, close: false, includeDriver: false, includeDfe: false };
    expect(modelActions(onb.cte!, 'cte')).toMatchObject({ ...none, deliveryProof: false, cancelDeliveryProof: true });
    expect(modelActions(onb.mdfe!, 'mdfe')).toMatchObject({ ...none, close: true, includeDriver: true, includeDfe: true });
    expect(modelActions(onb.nfe!, 'nfe', onb.nfe!)).toMatchObject(none);
    // A Focus não documenta o cancelamento do comprovante de entrega (110181): a tela não oferece.
    expect(modelActions(focus.cte!, 'cte')).toMatchObject({ cancelDeliveryProof: false });
    expect(modelActions(focus.mdfe!, 'mdfe')).toMatchObject({ close: true, includeDriver: true, includeDfe: true });
    expect(modelActions(null, 'mdfe')).toMatchObject(none);
  });
});
