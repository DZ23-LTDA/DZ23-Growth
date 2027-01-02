import { describe, expect, it, vi } from 'vitest';

import { InMemoryWebhookEventsRepository } from '../api/src/integrations/webhook-events/index.js';
import { maskPixKey, PaymentBatchesService } from '../api/src/payments/batches/batches.service.js';
import { MandateChargesScheduler, mandateChargeId } from '../api/src/payments/mandates/index.js';
import { PaymentProviderError } from '../api/src/payments/payment-provider.port.js';
import { PaymentWebhookService, PAYMENT_RECHECK_MAX_AGE_MS } from '../api/src/payments/webhooks/payment-webhook.service.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';
import { buildSchedulerStores, FakePixAutomatico, MANDATE_NOW, MANDATE_SCOPE, MANDATE_SECRET } from './helpers/pix-mandates-fixtures.js';

import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { FinanceScope } from '../api/src/finance/setup/index.js';
import type { BatchRow } from '../api/src/payments/batches/batches.repository.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';
import type { PaymentProviderRouter } from '../api/src/payments/payment-router.js';

/*
 * F3-FIX7b (pagamentos), sem banco e sem rede:
 *   1. reconsulta do aviso "pago" com o provedor SEMPRE falhando: passado o prazo (30 dias do primeiro aviso)
 *      a reconsulta encerra como `prazo_esgotado`, com trilha — não fica tentando para sempre;
 *   8. Pix Automático com a conexão do PSP desligada (NOT_CONFIGURED na rodada): a cobrança que ficou
 *      'criando' com PSP_INDISPONIVEL e saiu da janela é encerrada como 'falhou' e a parcela ganha o aviso;
 *   9. falha na busca da empresa do aviso (`chargeOwner`) vai para o log estruturado, sem o id do pagamento;
 *  14. lista de lotes com escopo de centro: a varredura que para no teto avisa `truncated: true`;
 *  15. maskPixKey: CPF, CNPJ (numérico e alfanumérico), e-mail, telefone e chave aleatória.
 */

const paidEvent = (providerChargeId: string, over: Partial<Extract<PaymentWebhookEvent, { type: 'charge.paid' }>> = {}): PaymentWebhookEvent => ({
  eventId: `evt_${Math.random().toString(36).slice(2)}`, type: 'charge.paid', providerChargeId, paidCents: 40_000, paidAt: '2026-12-03T14:00:00.000Z', ...over,
});

describe('F3-FIX7b item 1: reconsulta do pagamento com o provedor sempre falhando expira', () => {
  it('provedor fora do ar em toda rodada: depois de 30 dias do primeiro aviso a reconsulta fica `prazo_esgotado`, com trilha, e para de tentar', async () => {
    let clock = WEBHOOK_NOW;
    const h = await buildWebhookHarness({ now: () => clock });
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    const body = webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } });
    expect((await h.service.handle('parceiro', body, goodHeaders)).status).toBe('ignorado');
    // A partir daqui o provedor não responde mais (getCharge lança PAYMENT_PROVIDER_UNAVAILABLE).
    h.provider.remote.delete(charge.providerChargeId);
    clock = new Date(WEBHOOK_NOW.getTime() + 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ checked: 0, failed: 1 });

    clock = new Date(WEBHOOK_NOW.getTime() + PAYMENT_RECHECK_MAX_AGE_MS + 3600_000);
    const expired = await h.service.recheckPending(h.scopes.a);
    // F3-FIX9 (item 9): o resultado exato da rodada (a falha do provedor conta como falha da rodada) e o ESTADO FINAL
    // gravado — `prazo_esgotado`, sem resposta do provedor, com as tentativas que a trilha diz.
    expect(expired).toEqual({ checked: 0, settled: 0, failed: 1, errors: ['PAYMENT_PROVIDER_UNAVAILABLE'] });
    expect(h.repository.recheckState(h.scopes.a, charge.id)).toMatchObject({ resolution: 'prazo_esgotado', lastProviderStatus: 'sem_resposta', attempts: 2 });
    expect(h.audits.filter((audit) => audit.action === 'charge.payment_recheck_expired' && audit.recordId === charge.id)).toHaveLength(1);
    // Estado final observável: nenhuma rodada seguinte pergunta de novo ao provedor.
    const calls = h.provider.getChargeCalls.length;
    clock = new Date(clock.getTime() + 7 * 24 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toEqual({ checked: 0, settled: 0, failed: 0, errors: [] });
    expect(h.provider.getChargeCalls.length).toBe(calls);
    expect(await h.settlements(h.scopes.a, installmentId!)).toHaveLength(0);
  });

  it('dentro do prazo a falha do provedor continua reagendando (não encerra cedo)', async () => {
    let clock = WEBHOOK_NOW;
    const h = await buildWebhookHarness({ now: () => clock });
    const [installmentId] = await h.receivable(h.scopes.a, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
    const charge = h.charge(h.scopes.a, installmentId!);
    h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'ativa' });
    await h.service.handle('parceiro', webhookBody([paidEvent(charge.providerChargeId)], { payment: { id: charge.providerChargeId } }), goodHeaders);
    h.provider.remote.delete(charge.providerChargeId);
    clock = new Date(WEBHOOK_NOW.getTime() + 10 * 24 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ failed: 1 });
    expect(h.audits.some((audit) => audit.action === 'charge.payment_recheck_expired')).toBe(false);
    clock = new Date(clock.getTime() + 7 * 3600_000);
    expect(await h.service.recheckPending(h.scopes.a)).toMatchObject({ failed: 1 });
  });
});

describe('F3-FIX7b item 8: Pix Automático com o PSP desligado fecha a cobrança PSP_INDISPONIVEL', () => {
  it('rodada com NOT_CONFIGURED: a cobrança "criando" que nunca chegou ao PSP e saiu da janela vira "falhou" e a parcela ganha o aviso', async () => {
    let now = MANDATE_NOW;
    const stores = buildSchedulerStores(() => now);
    const automatico = new FakePixAutomatico();
    for (let round = 0; round < 3; round += 1) automatico.failNextSchedule('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Conexão do PSP sem configuração.');
    let connected = true;
    const router: Pick<PaymentProviderRouter, 'pixAutomatico' | 'byId'> = {
      pixAutomatico: async () => {
        if (!connected) throw new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503, 'Conexão do PSP removida.');
        return automatico;
      },
      byId: async () => {
        throw new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503);
      },
    };
    const audits: Array<Omit<AuditEvent, 'scope'>> = [];
    const mandateId = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
    await stores.mandates.insert(undefined, MANDATE_SCOPE, { id: mandateId, contractId: '55555555-5555-4555-8555-555555555555', partyId: 'aaaaaaaa-0000-4000-8000-000000000001',
      provider: 'pix_bcb', simulated: true, frequency: 'mensal', startDate: '2026-12-03', endDate: null, fixedAmountCents: null, maxAmountCents: null,
      idempotencyKey: 'mandato-fix7b', createdBy: 'user-fin' });
    await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'criando', { status: 'aguardando_autorizacao', providerMandateId: 'RR12345678202612030001',
      authorizationPayload: '00020101BRCODE', updatedBy: 'user-fin' });
    await stores.mandates.update(undefined, MANDATE_SCOPE, mandateId, 'aguardando_autorizacao', { status: 'ativa', authorizedAt: MANDATE_NOW.toISOString(), updatedBy: 'sistema' });
    const scheduler = new MandateChargesScheduler<unknown>({
      mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction, router,
      tokenSecret: MANDATE_SECRET, simulated: true, audit: async (_scope, event) => { audits.push(event); }, now: () => now,
    });
    const installment = '09090909-0909-4909-8909-090909090909';
    stores.seedInstallment(installment, '2026-12-12');
    await scheduler.run(MANDATE_SCOPE);
    expect(stores.charges.all()[0]).toMatchObject({ id: mandateChargeId(installment), status: 'criando', failureCode: 'PSP_INDISPONIVEL' });

    // A conexão do PSP é removida; a parcela sai da janela (vence amanhã).
    connected = false;
    now = new Date(MANDATE_NOW.getTime() + 8 * 24 * 3600_000);
    await scheduler.run(MANDATE_SCOPE);
    expect(stores.charges.all()[0]).toMatchObject({ status: 'falhou', outcomeUncertain: false, failureCode: 'PSP_INDISPONIVEL' });
    expect(await stores.charges.liveForInstallment(undefined, MANDATE_SCOPE, installment)).toBeNull();
    expect(stores.mandates.allNotices()).toEqual([expect.objectContaining({ installmentId: installment, code: 'fora_da_janela' })]);
    expect(audits.filter((event) => event.action === 'charge.fail')).toHaveLength(1);
  });

  it('PSP desligado sem nada pendente: nada agendado e nenhum erro (como antes)', async () => {
    const stores = buildSchedulerStores(() => MANDATE_NOW);
    const scheduler = new MandateChargesScheduler<unknown>({
      mandates: stores.mandates, charges: stores.charges, transaction: stores.transaction,
      router: { pixAutomatico: async () => { throw new PaymentProviderError('PAYMENT_PROVIDER_NOT_CONFIGURED', 503); }, byId: async () => { throw new Error('não usado'); } },
      tokenSecret: MANDATE_SECRET, simulated: true, audit: async () => undefined, now: () => MANDATE_NOW,
    });
    expect(await scheduler.run(MANDATE_SCOPE)).toEqual({ processed: 0, failed: 0, scheduled: 0, notices: 0 });
  });
});

describe('F3-FIX7b item 9: falha ao achar a empresa do aviso vai para o log estruturado, sem dado pessoal', () => {
  it('chargeOwner falha → warn com provedor e código; nem o id do pagamento nem a mensagem do erro vão para o log', async () => {
    const warn = vi.fn();
    const failingOwners = {
      chargeOwner: async () => { throw Object.assign(new Error('Failed query: SELECT … params: pay_cliente_joao@example.com'), { code: '57014' }); },
      chargeOwnerById: async () => null,
      pixHookOwner: async () => null,
    };
    const service = new PaymentWebhookService<unknown>({
      repository: {} as never, owners: failingOwners, transaction: async (_scope: FinanceScope, work) => work(undefined), events: new InMemoryWebhookEventsRepository(),
      ledger: {} as never, providers: { forCompany: async () => null, forPlatform: async () => null }, audit: async () => undefined,
      logger: { warn },
    } as never);
    await expect(service.handle('parceiro', webhookBody([], { payment: { id: 'pay_cliente_joao' } }), goodHeaders)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED' });
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, message] = warn.mock.calls[0]!;
    expect(fields).toEqual({ event: 'payment_webhook.owner_lookup_failed', provider: 'parceiro_asaas', lookup: 'charge', code: '57014' });
    expect(typeof message).toBe('string');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/pay_cliente_joao|example\.com|Failed query/u);
  });

  it('sem logger ligado o aviso segue (a falha não derruba nada)', async () => {
    const service = new PaymentWebhookService<unknown>({
      repository: {} as never, owners: { chargeOwner: async () => { throw new Error('x'); }, chargeOwnerById: async () => null, pixHookOwner: async () => null },
      transaction: async (_scope: FinanceScope, work) => work(undefined), events: new InMemoryWebhookEventsRepository(), ledger: {} as never,
      providers: { forCompany: async () => null, forPlatform: async () => null }, audit: async () => undefined,
    });
    await expect(service.handle('parceiro', webhookBody([], { payment: { id: 'pay_x' } }), goodHeaders)).rejects.toMatchObject({ code: 'PAYMENT_PROVIDER_NOT_CONFIGURED' });
  });
});

describe('F3-FIX7b item 14: lista de lotes com escopo de centro avisa quando para no teto', () => {
  function batch(index: number): BatchRow {
    return { id: `b-${index}`, number: index, bankAccountId: 'conta', scheduledFor: '2026-12-10', status: 'rascunho', description: null, totalCents: 100, itemsCount: 1,
      itemsHash: 'h', revision: 1, requiredApprovals: 1, provider: null, itemsUpdatedBy: 'x', attentionReason: null, idempotencyKey: `k-${index}`, submittedAt: null,
      submittedBy: null, approvedAt: null, sentAt: null, sentBy: null, finishedAt: null, cancelledAt: null, cancelledBy: null, cancelReason: null,
      createdAt: '2026-12-01T00:00:00.000Z' } as unknown as BatchRow;
  }

  function service(totalBatches: number) {
    const repository = {
      listBatches: async (_tx: unknown, _scope: FinanceScope, filter: { page: number; pageSize: number }) => {
        const start = (filter.page - 1) * filter.pageSize;
        const items = Array.from({ length: Math.max(0, Math.min(filter.pageSize, totalBatches - start)) }, (_, offset) => batch(start + offset + 1));
        return { items, total: totalBatches };
      },
      listItemsOf: async () => [],
      // F3-FIX11: a lista traz `approvalsCount` de cada lote da página.
      listApprovalsOf: async () => [],
    };
    const backend = { repository, ledger: { readInstallments: async () => [], findDocuments: async () => new Map() }, transaction: async (_scope: FinanceScope, work: (tx: unknown) => Promise<unknown>) => work(undefined) };
    return new PaymentBatchesService<unknown>({ backend: backend as never, partner: { resolve: async () => null } as never, systemAudit: async () => undefined });
  }

  const restricted = { isOwner: false, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'] } } as unknown as EffectiveAccess;
  const context = { scope: { tenantId: 't', companyId: 'c' }, actorId: 'u', access: restricted, audit: async () => undefined } as never;

  it('mais lotes do que o teto da varredura → truncated: true (a tela avisa "há mais"); abaixo do teto → truncated: false', async () => {
    const many = await service(6_000).list(context, { page: 1, pageSize: 50 });
    expect(many).toMatchObject({ partial: true, truncated: true });
    const few = await service(30).list(context, { page: 1, pageSize: 50 });
    expect(few).toMatchObject({ partial: true, truncated: false, total: 30 });
  });

  it('sem escopo de centro (lista paginada no banco) → truncated: false', async () => {
    const all = { isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } } as unknown as EffectiveAccess;
    const result = await service(6_000).list({ ...(context as object), access: all } as never, { page: 2, pageSize: 50 });
    expect(result).toMatchObject({ total: 6_000, truncated: false });
  });
});

describe('F3-FIX7b item 15: maskPixKey', () => {
  it('CPF e CNPJ: só os 4 últimos dígitos (com ou sem máscara)', () => {
    expect(maskPixKey('52998224725')).toBe('…4725');
    expect(maskPixKey('529.982.247-25')).toBe('…4725');
    expect(maskPixKey('11222333000181')).toBe('…0181');
    expect(maskPixKey('11.222.333/0001-81')).toBe('…0181');
  });

  it('CNPJ alfanumérico (2026): nada das letras e só os 4 últimos dígitos', () => {
    const masked = maskPixKey('12.ABC.345/01DE-35');
    expect(masked).toBe('…0135');
    expect(masked).not.toMatch(/[A-Z]/u);
  });

  it('e-mail: 2 primeiras letras + domínio; parte local curta nunca aparece inteira', () => {
    expect(maskPixKey('fornecedor@empresa.com.br')).toBe('fo…@empresa.com.br');
    expect(maskPixKey('ab@empresa.com.br')).toBe('a…@empresa.com.br');
    expect(maskPixKey('a@empresa.com.br')).toBe('…@empresa.com.br');
  });

  it('telefone: só os 4 últimos dígitos', () => {
    expect(maskPixKey('+5511987654321')).toBe('…4321');
    expect(maskPixKey('+55 (11) 98765-4321')).toBe('…4321');
  });

  it('chave aleatória: 4 primeiros e 4 últimos', () => {
    expect(maskPixKey('123e4567-e89b-42d3-a456-426614174000')).toBe('123e…4000');
    expect(maskPixKey('123E4567-E89B-42D3-A456-426614174000')).toBe('123E…4000');
  });

  it('vazio, curto ou sem dígito: só a reticência (nunca devolve a chave)', () => {
    expect(maskPixKey('')).toBe('…');
    expect(maskPixKey('123')).toBe('…');
    expect(maskPixKey('chave')).toBe('…');
    expect(maskPixKey(undefined as unknown as string)).toBe('…');
  });
});
