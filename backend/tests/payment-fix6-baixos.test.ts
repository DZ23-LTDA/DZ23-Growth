import { describe, expect, it, vi } from 'vitest';

import { batchWorld } from './helpers/payment-batches-fixtures.js';
import { buildWebhookHarness, goodHeaders, webhookBody } from './helpers/payment-webhooks-fixtures.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { BatchesContext } from '../api/src/payments/batches/index.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';

/*
 * F3-FIX6 (BAIXOs da onda 5):
 *   - a trilha do lote guardava a chave Pix inteira (e-mail, CPF, telefone do favorecido): agora mascarada;
 *   - a busca da empresa dona do aviso do parceiro (`chargeOwner`) sem `.catch` derrubava o aviso com 500 numa
 *     falha de banco; agora cai no caminho da plataforma, como a busca de pagamento (`ownerOf`) já fazia.
 * A página depois da última dos pagamentos sem título (total 0) está em payment-webhooks.integration.test.ts.
 */
describe('F3-FIX6: trilha do lote sem a chave Pix inteira', () => {
  it('montar e trocar itens: a trilha guarda a chave Pix mascarada (e-mail, CPF, telefone, aleatória); o boleto segue abreviado', async () => {
    const world = await batchWorld();
    const events: Array<Omit<AuditEvent, 'scope'>> = [];
    const context: BatchesContext = { ...world.context('montador'), audit: async (event) => { events.push(event); } };
    const keys = ['fornecedor.longo@exemplo.test', '52998224725', '+5511987654321', '123e4567-e89b-42d3-a456-426614174000'];
    const items = [];
    for (const key of keys) items.push({ installmentId: await world.payable(10_000 + items.length), method: 'pix_chave' as const, target: key });
    const created = await world.service.create(context, { bankAccountId: world.account, scheduledFor: '2026-12-10', items, idempotencyKey: 'fix6-trilha-pix' });
    expect(created.detail.items.map((item) => item.target)).toEqual(['fornecedor.longo@exemplo.test', '52998224725', '+5511987654321', '123e4567-e89b-42d3-a456-426614174000']);
    const trail = JSON.stringify(events);
    for (const key of keys) expect(trail).not.toContain(key);
    expect(trail).not.toContain('fornecedor.longo');
    // Os trechos do meio do CPF e do telefone só têm dígitos (que também são hexadecimais): um id aleatório da trilha
    // (UUID ou hash) pode contê-los por acaso. Procura-se na trilha com esses ids trocados por um marcador fixo; a chave
    // aleatória do favorecido (que é um UUID) já foi procurada inteira acima, na trilha original.
    const trailWithoutRandomIds = trail
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu, '<id>')
      .replace(/[0-9a-f]{32,}/giu, '<hash>');
    expect(trailWithoutRandomIds).not.toContain('29982247');
    expect(trailWithoutRandomIds).not.toContain('98765');
    // A troca não esconde a chave: os dígitos do meio continuariam visíveis se a trilha guardasse o CPF ou o telefone.
    expect(JSON.stringify({ target: '+5511987654321' }).replace(/[0-9a-f]{32,}/giu, '<hash>')).toContain('98765');
    const targets = (events.find((event) => event.action === 'payment.batch.create')!.after as { items: Array<{ target: string }> }).items.map((item) => item.target);
    expect(targets).toEqual(['fo…@exemplo.test', '…4725', '…4321', '123e…4000']);
  });
});

describe('F3-FIX6: aviso do parceiro com falha na busca da empresa', () => {
  it('chargeOwner falhando (banco fora) não derruba o aviso com erro: cai na conexão da plataforma', async () => {
    const h = await buildWebhookHarness();
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z' });
    // Só a 1ª busca (a da verificação) falha; o processamento do evento acha a empresa normalmente.
    vi.spyOn(h.repository, 'chargeOwner').mockRejectedValueOnce(new Error('conexão com o banco caiu'));
    const event: PaymentWebhookEvent = { eventId: 'evt_fix6_owner', type: 'charge.paid', providerChargeId: charge.providerChargeId, paidAt: '2026-12-03T14:00:00.000Z', paidCents: 40_000 };
    await expect(h.service.handle('parceiro', webhookBody([event], { payment: { id: charge.providerChargeId } }), goodHeaders)).resolves.toEqual({ status: 'processado' });
  });
});
