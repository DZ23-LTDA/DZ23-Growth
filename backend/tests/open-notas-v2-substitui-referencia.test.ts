import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ProviderError, type ProviderContext } from '../api/src/fiscal/providers/index.js';
import { OPEN_NOTAS_V2_ROUTE, OpenNotasV2Adapter, type OpenNotasV2Error } from '../api/src/fiscal/providers/open-notas/index.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { CNPJ_SINTETICO, documentoV2 } from './fixtures/open-notas/documentos-v2.js';

/*
 * F4-D5 (PEND-51, ONB-021): a D4 manda a tentativa substituída no PEDIDO (`replacesReference`), não no documento.
 * O adaptador v2 do open_notas_br envia como `substitui_referencia`. Simulador local 4680; dados SINTÉTICOS.
 */
const API_KEY = 'onb-SINTETICO-chave-d5-substitui-0001';

let seq = 0;
function ref(suffix = ''): string {
  seq += 1;
  const base = `D5SUBST${String(seq).padStart(6, '0')}`;
  return `${base}${'X'.repeat(32 - base.length - suffix.length)}${suffix}`;
}

describe('F4-D5: replacesReference do pedido vira substitui_referencia (open_notas_br v2)', () => {
  let simulator: OpenNotasSimulator;
  beforeAll(async () => {
    simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: API_KEY, cnpj: CNPJ_SINTETICO }] });
  });
  afterAll(async () => {
    await simulator.close();
  });

  const adapter = () => new OpenNotasV2Adapter({ mode: 'simulador', baseUrl: simulator.url });
  const ctx: ProviderContext = {
    tenantId: 'tenant-sintetico', companyId: 'empresa-a', establishmentId: 'estab-a', emitterCnpj: CNPJ_SINTETICO,
    environment: 'simulacao', credential: { apiKey: API_KEY },
  };
  const lastPost = () => simulator.requests.filter((item) => item.method === 'POST' && item.path === `/v2/${OPEN_NOTAS_V2_ROUTE.nfe}/documentos`).at(-1);

  it('tentativa 2 envia substitui_referencia da tentativa 1 (vindo do pedido)', async () => {
    const rejectedRef = ref('REJ');
    expect((await adapter().issue(ctx, { type: 'nfe', reference: rejectedRef, document: documentoV2('nfe') })).status).toBe('rejeitada');
    const retryRef = ref();
    const retry = await adapter().issue(ctx, { type: 'nfe', reference: retryRef, document: documentoV2('nfe'), replacesReference: rejectedRef });
    expect(retry.status).toBe('autorizada');
    expect(lastPost()!.body).toMatchObject({ referencia: retryRef, substitui_referencia: rejectedRef });
  });

  it('replacesReference null na 1ª tentativa → sem substitui_referencia (R27-B0: ausente no contrato é o mesmo que null)', async () => {
    const reference = ref();
    await adapter().issue(ctx, { type: 'nfe', reference, document: documentoV2('nfe'), replacesReference: null });
    expect(lastPost()!.body).toMatchObject({ referencia: reference });
    expect(lastPost()!.body).not.toHaveProperty('substitui_referencia');
  });

  it('JUNCAO-R27-W1: a anterior nunca chegou ao emissor → a nota corrigida sai com a mesma referência, sem o vínculo, uma vez só', async () => {
    const neverArrived = ref();
    const retryRef = ref();
    const before = simulator.transmissions;
    const retry = await adapter().issue(ctx, { type: 'nfe', reference: retryRef, document: documentoV2('nfe'), replacesReference: neverArrived });
    expect(retry.status).toBe('autorizada');
    expect(lastPost()!.body).toMatchObject({ referencia: retryRef });
    expect(lastPost()!.body).not.toHaveProperty('substitui_referencia');
    expect(simulator.transmissions).toBe(before + 1);
    // Outra recusa 422 com o vínculo não é repetida: a anterior existe e está autorizada.
    const posts = simulator.requests.length;
    await expect(adapter().issue(ctx, { type: 'nfe', reference: ref(), document: documentoV2('nfe'), replacesReference: retryRef })).rejects.toBeInstanceOf(ProviderError);
    expect(simulator.requests.length).toBe(posts + 1);
  });

  it('pedido e documento com tentativas substituídas diferentes → PEDIDO_INVALIDO e nada sai', async () => {
    const rejectedA = ref('REJ');
    const rejectedB = ref('REJ');
    await adapter().issue(ctx, { type: 'nfe', reference: rejectedA, document: documentoV2('nfe') });
    await adapter().issue(ctx, { type: 'nfe', reference: rejectedB, document: documentoV2('nfe') });
    const before = simulator.transmissions;
    const error = await adapter().issue(ctx, {
      type: 'nfe', reference: ref(), document: documentoV2('nfe', { substitui: rejectedA }), replacesReference: rejectedB,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as OpenNotasV2Error).providerCode).toBe('PEDIDO_INVALIDO');
    expect(simulator.transmissions).toBe(before);
  });
});
