import { describe, expect, it } from 'vitest';

import { translateDz23ToOpenNotasV2 } from '../api/src/fiscal/providers/open-notas/v2/translate/index.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { fiscalReturnHarness } from './helpers/fiscal-return-harness.js';
import { matrizSintetica } from './helpers/sales-fiscal-harness.js';

/*
 * NT 2026.002 v1.11 (produção em 14/12/2026). BA02-35 e VC02-40 (rejeição 679): NF-e de saída só cita NFC-e quando é complementar (finNFe 2)
 * ou de devolução (finNFe 4). I08-180 (rejeição 375): NF-e que cita NFC-e não usa CFOP 5.929 nem 6.929. A nota que o DZ23 tira de um cupom
 * é a de devolução, e fica dentro das duas regras. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-cupom', companyId: 'company-SINTETICO-cupom' };
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- corpo livre do emissor no teste

async function cupomAutorizado() {
  const h = await fiscalReturnHarness(SCOPE);
  h.establishments.set(MATRIZ, matrizSintetica({ companyId: SCOPE.companyId, stateRegistration: '110042490114', stateRegistrationUf: 'SP' }));
  const posSaleId = '0c5a0000-0000-4000-8000-0000000c0501';
  await h.posSale(posSaleId, [{ itemId: h.mesa.id, quantity: '5', unitPriceCents: 100_000 }], h.cliente.id);
  const origin = { kind: 'pdv' as const, id: posSaleId };
  const preview = await h.service.preview(h.actor(), origin, { type: 'nfce' });
  const { document } = await h.service.issue(h.actor(), origin, { type: 'nfce', previewHash: preview.previewHash, idempotencyKey: 'chave-cupom-SINTETICO-0001' });
  expect(document).toMatchObject({ type: 'nfce', status: 'autorizada' });
  const itemId = (await h.returns.related(h.actor(), document.id)).balance![0]!.itemId;
  const nota = () => (translateDz23ToOpenNotasV2(h.provider.issued.at(-1)!.document as never, 'nfe', { semPisCofins: true }) as Json).documento;
  return { h, document, itemId, nota };
}

/** As duas regras da NT, como a autoridade confere. */
function conferir(nota: Json): void {
  const citadas = (nota.ide.NFref as Json[]).map((ref) => (ref.refNFe as string).slice(20, 22));
  expect(citadas).toEqual(['65']);
  expect(nota.ide.mod).toBe('55');
  if (nota.ide.tpNF === '1') expect(['2', '4']).toContain(nota.ide.finNFe);
  for (const det of nota.det as Json[]) expect(['5929', '6929']).not.toContain(det.prod.CFOP);
}

describe('NF-e que cita um cupom (NT 2026.002 v1.11)', () => {
  it.each(['1', '5'])('devolução de %s unidade(s): entrada, finalidade 4 e CFOP de devolução', async (quantity) => {
    const { h, document, itemId, nota } = await cupomAutorizado();
    const ref = { source: 'emitida' as const, documentId: document.id };
    const lines = [{ itemId, quantity }];
    const preview = await h.returns.preview(h.actor(), ref, { lines });
    await h.returns.issue(h.actor(), ref, { lines, previewHash: preview.previewHash, idempotencyKey: 'chave-devolve-cupom-SINTETICO' });
    conferir(nota());
    expect(nota().ide).toMatchObject({ tpNF: '0', finNFe: '4' });
    expect((nota().det as Json[]).map((det) => det.prod.CFOP)).toEqual(['1202']);
  });

  it('complementar não sai de cupom: a pessoa lê o que fazer, e nada é enviado', async () => {
    const { h, document, itemId } = await cupomAutorizado();
    const sent = h.provider.issued.length;
    await expect(h.complementary.preview(h.actor(), document.id, { kind: 'valor', itemId, amountCents: 5_000, reason: 'Reajuste SINTETICO de preço' }))
      .rejects.toMatchObject({ code: 'FISCAL_RETURN_NOT_AVAILABLE' });
    expect(h.provider.issued).toHaveLength(sent);
  });
});
