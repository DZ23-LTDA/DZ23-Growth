import { describe, expect, it } from 'vitest';

import { OriginFiscalService } from '../api/src/fiscal/origins/index.js';
import { MATRIZ } from './helpers/fiscal-cenarios.js';
import { NOW, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';

import type { FiscalScope } from '../api/src/fiscal/issuance/index.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * F4-SRV-TELAS (D e E): a prévia da emissão pela origem traz ambiente, emissor (já pela escolha do estabelecimento e do
 * modelo), nome do estabelecimento e descrição de cada item — a tela para de buscar em outras rotas. Venda mista (produto +
 * serviço): uma nota viva por GRUPO de itens; a lista da origem diz o que falta emitir; nunca dois documentos vivos para o
 * mesmo item (NFS-e municipal × NFS-e Nacional; NFC-e × NF-e). Tudo em memória; dados SINTETICOS.
 */
const SCOPE: FiscalScope = { tenantId: 'tenant-srv-telas', companyId: 'empresa-srv-telas' };

let seq = 0;
const key = () => `chave-srv-telas-venda-${++seq}-sintetico`;

function withIssuer(h: SalesFiscalHarness) {
  const calls: Array<{ type: string; establishmentId: string }> = [];
  const service = new OriginFiscalService({
    backend: h.fiscal, origins: h.origins, drafts: h.drafts, preview: h.preview, issuance: h.issuance, links: h.links, clock: { now: () => new Date(NOW) },
    issuer: async (_scope, input) => {
      calls.push(input);
      return input.type === 'nfse'
        ? { id: 'focus_nfe', label: 'Focus NFe (ponte)', environment: 'homologacao', simulated: false, available: true, message: null }
        : { id: 'open_notas_br', label: 'Emissor fiscal (open_notas_br)', environment: 'simulacao', simulated: true, available: true, message: null };
    },
  });
  return { service, calls };
}

async function mixedSale(h: SalesFiscalHarness) {
  return h.sale([{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }, { itemId: h.suporte.id, quantity: '1', unitPriceCents: 150_000 }]);
}

describe('F4-SRV-TELAS D: prévia da emissão com ambiente, emissor, estabelecimento e descrição dos itens', () => {
  it('a prévia traz o emissor e o ambiente que vão atender (por estabelecimento e modelo), o estabelecimento e as descrições', async () => {
    const h = await salesFiscalHarness(SCOPE);
    const { service, calls } = withIssuer(h);
    const sale = await mixedSale(h);
    const nfe = await service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(nfe.environment).toBe('simulacao');
    expect(nfe.issuer).toEqual({ id: 'open_notas_br', label: 'Emissor fiscal (open_notas_br)', environment: 'simulacao', simulated: true, available: true, message: null });
    expect(nfe.establishment).toEqual({ id: MATRIZ, name: 'Matriz SINTETICO', cnpj: '12345678000195' });
    expect(nfe.preview.items.map((item) => [item.itemId, item.description])).toEqual([[expect.any(String), 'Mesa SINTETICO']]);
    const nfse = await service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfse' });
    expect(nfse.issuer?.id).toBe('focus_nfe');
    expect(nfse.environment).toBe('homologacao');
    expect(nfse.preview.items.map((item) => item.description)).toEqual(['Suporte técnico SINTETICO']);
    expect(calls).toEqual([{ type: 'nfe', establishmentId: MATRIZ }, { type: 'nfse', establishmentId: MATRIZ }]);
  });

  it('sem o descritor do emissor: ambiente e emissor ficam nulos (nunca inventados)', async () => {
    const h = await salesFiscalHarness(SCOPE);
    const sale = await mixedSale(h);
    const preview = await h.service.preview(h.actor(), { kind: 'venda', id: sale.id }, { type: 'nfe' });
    expect(preview.environment).toBeNull();
    expect(preview.issuer).toBeNull();
    expect(preview.establishment?.name).toBe('Matriz SINTETICO');
  });
});

describe('F4-SRV-TELAS E: venda mista — uma nota viva por grupo de itens', () => {
  it('depois da NF-e dos produtos, a lista mostra os serviços ainda sem nota e a NFS-e sai', async () => {
    const h = await salesFiscalHarness(SCOPE);
    const sale = await mixedSale(h);
    const origin = { kind: 'venda' as const, id: sale.id };
    const before = await h.service.list(h.actor(), origin);
    expect(before.groups.map((group) => ({ group: group.group, types: group.types, itemCount: group.itemCount, live: group.live }))).toEqual([
      { group: 'produto', types: ['nfe'], itemCount: 1, live: null },
      { group: 'servico', types: ['nfse', 'nfse_nacional'], itemCount: 1, live: null },
    ]);

    const nfePreview = await h.service.preview(h.actor(), origin, { type: 'nfe' });
    const nfe = await h.service.issue(h.actor(), origin, { type: 'nfe', previewHash: nfePreview.previewHash, idempotencyKey: key() });
    const middle = await h.service.list(h.actor(), origin);
    expect(middle.groups.find((group) => group.group === 'produto')?.live?.id).toBe(nfe.document.id);
    expect(middle.groups.find((group) => group.group === 'servico')?.live).toBeNull();
    expect(middle.groups.find((group) => group.group === 'servico')?.items).toEqual([{ itemId: expect.any(String), description: 'Suporte técnico SINTETICO' }]);

    const nfsePreview = await h.service.preview(h.actor(), origin, { type: 'nfse' });
    const nfse = await h.service.issue(h.actor(), origin, { type: 'nfse', previewHash: nfsePreview.previewHash, idempotencyKey: key() });
    expect(nfse.document.status).toBe('autorizada');
    const after = await h.service.list(h.actor(), origin);
    expect(after.live.map((document) => document.type).sort()).toEqual(['nfe', 'nfse']);
    expect(after.groups.every((group) => group.live !== null)).toBe(true);
  });

  it('nunca dois documentos vivos para o mesmo item: NFS-e Nacional com a NFS-e municipal viva → 409 com a nota existente', async () => {
    const h = await salesFiscalHarness(SCOPE);
    const sale = await mixedSale(h);
    const origin = { kind: 'venda' as const, id: sale.id };
    const nfsePreview = await h.service.preview(h.actor(), origin, { type: 'nfse' });
    const nfse = await h.service.issue(h.actor(), origin, { type: 'nfse', previewHash: nfsePreview.previewHash, idempotencyKey: key() });
    const nationalPreview = await h.service.preview(h.actor(), origin, { type: 'nfse_nacional' });
    await expect(h.service.issue(h.actor(), origin, { type: 'nfse_nacional', previewHash: nationalPreview.previewHash, idempotencyKey: key() }))
      .rejects.toMatchObject({ code: 'FISCAL_DOCUMENT_ALREADY_ISSUED', statusCode: 409, details: { documentId: nfse.document.id } });
    expect(h.fiscal.memory.documents().filter((row) => row.origin.id === sale.id && ['nfse', 'nfse_nacional'].includes(row.type))).toHaveLength(1);
  });

  it('a guarda do repositório também recusa a reserva de outro modelo do mesmo grupo (corrida entre as duas emissões)', async () => {
    const h = await salesFiscalHarness(SCOPE);
    const sale = await mixedSale(h);
    const origin = { kind: 'venda' as const, id: sale.id };
    const nfsePreview = await h.service.preview(h.actor(), origin, { type: 'nfse' });
    await h.service.issue(h.actor(), origin, { type: 'nfse', previewHash: nfsePreview.previewHash, idempotencyKey: key() });
    const live = h.fiscal.memory.documents().find((row) => row.origin.id === sale.id && row.type === 'nfse')!;
    const racing = { ...live, id: 'eeeeeeee-0000-4000-8000-000000000001', type: 'nfse_nacional' as const, reference: 'REFCORRIDASINTETICO000000000001',
      issueIdempotencyKeyHash: 'corrida-sintetico', status: 'enviando' as const, attempt: 1 };
    const inserted = await h.fiscal.transaction(SCOPE, (tx) => h.fiscal.repository.insertReservation(tx, racing));
    expect(inserted).toBe(false);
  });
});
