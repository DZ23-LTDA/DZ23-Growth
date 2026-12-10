import { randomUUID } from 'node:crypto';

import { describe, expect, it, vi } from 'vitest';

import { FINANCE_ORIGINS, LOCKED_ORIGINS, ORIGIN_KEY_ORIGINS } from '../shared/src/finance.js';
import { FinanceServiceError } from '../api/src/finance/ledger/finance.errors.js';
import { assertOriginAllows, lockedOriginMessage } from '../api/src/finance/ledger/origin-locks.js';
import { FinanceSetupError } from '../api/src/finance/setup/index.js';
import * as providerFee from '../api/src/payments/webhooks/provider-fee.js';
import { buildWebhookHarness, goodHeaders, webhookBody, WEBHOOK_NOW } from './helpers/payment-webhooks-fixtures.js';

import type { FinanceActor } from '../api/src/finance/ledger/ledger.service.js';
import type { PaymentWebhookEvent } from '../api/src/payments/payment-provider.port.js';

/*
 * F3-FIX10 item 2 (auditoria lote 13 — DeepSeek MÉDIO, Qwen):
 *   - 'cobranca' em LOCKED_ORIGINS: o título da tarifa do provedor não é editado nem cancelado pelo usuário, só pelo fluxo
 *     da cobrança (`via: 'cobranca'`);
 *   - líquido 0 (tarifa = bruto) é informação inválida: a baixa segue pelo bruto, sem tarifa, e o log não leva dado pessoal;
 *   - categoria de sistema `tarifas` ausente (empresa fora do seed): a baixa do cliente NÃO falha; a tarifa fica
 *     pendente, registrada na trilha com mensagem clara.
 */
const PAID_ON = '2026-12-03';
const USER: FinanceActor = { actorId: 'pessoa-financeiro', access: 'system', via: 'api' };

async function paidWorld(netCents: number, logger?: { warn: (fields: Record<string, unknown>, message: string) => void }) {
  const h = await buildWebhookHarness({ now: () => WEBHOOK_NOW, ...(logger ? { logger: logger as never } : {}) });
  const scope = h.scopes.a;
  const [installmentId] = await h.receivable(scope, [{ dueDate: '2026-12-10', amountCents: 40_000 }]);
  const charge = h.charge(scope, installmentId!, { status: 'ativa' });
  h.provider.remote.set(charge.providerChargeId, { providerChargeId: charge.providerChargeId, status: 'paga', paidCents: 40_000, paidAt: PAID_ON, netCents });
  const event: PaymentWebhookEvent = { eventId: `evt_${randomUUID()}`, type: 'charge.paid', providerChargeId: charge.providerChargeId, paidCents: 40_000, paidAt: PAID_ON };
  const pay = () => h.service.handle('parceiro', webhookBody([event], { payment: { id: charge.providerChargeId } }), goodHeaders);
  return { h, scope, installmentId: installmentId!, charge, pay };
}

type Harness = Awaited<ReturnType<typeof buildWebhookHarness>>;
const feeOf = (h: Harness, scope: Harness['scopes']['a'], providerChargeId: string) =>
  providerFee.ledgerProviderFeePort({ service: h.ledger, ledger: h.ledgerRepository, setup: h.setup }).findProviderFee('tx-memoria', scope, 'parceiro_asaas', providerChargeId);

async function codeOf(work: () => Promise<unknown>): Promise<string> {
  try {
    await work();
  } catch (error) {
    return (error as { code?: string }).code ?? String(error);
  }
  return 'NO_ERROR';
}

describe('F3-FIX10: título da tarifa travado pela origem `cobranca`', () => {
  it('LOCKED_ORIGINS inclui cobranca; o índice da 000300 continua com as 4 origens de antes (cobranca tem índice próprio na 001802)', () => {
    expect(LOCKED_ORIGINS).toContain('cobranca');
    expect(ORIGIN_KEY_ORIGINS).toEqual(['venda', 'contrato', 'pdv', 'comissao']);
    for (const origin of LOCKED_ORIGINS) expect(FINANCE_ORIGINS).toContain(origin);
  });

  it('pela API: não muda valor, rateio, competência nem cancela; o fluxo da cobrança (via cobranca) pode', () => {
    const fee = { origin: 'cobranca' as const, originRef: 'parceiro_asaas:pay_1', documentNumber: null };
    for (const change of ['valor', 'rateio', 'competencia', 'cancelar', 'renegociar', 'parcelas', 'dono'] as const) {
      expect(() => assertOriginAllows(fee, 'api', change), change).toThrowError(FinanceServiceError);
    }
    expect(() => assertOriginAllows(fee, 'cobranca', 'cancelar')).not.toThrow();
    expect(lockedOriginMessage(fee)).toMatch(/tarifa do provedor de cobrança/u);
  });

  it('serviço do razão: a pessoa não cancela o título da tarifa (nem depois de estornar a baixa) (409 FINANCE_TITLE_LOCKED_BY_ORIGIN)', async () => {
    const { h, scope, pay } = await paidWorld(39_651);
    expect((await pay()).status).toBe('processado');
    const fee = await feeOf(h, scope, [...h.provider.remote.keys()][0]!);
    expect(fee).not.toBeNull();
    const titles = h.ledger;
    // Estorno segue livre (como em toda origem travada); sem movimento, o que sobra é a trava da origem.
    await titles.reverseSettlement('tx-memoria', USER, scope, { settlementId: fee!.settlementId, reason: 'teste', idempotencyKey: `estorno-${randomUUID()}` });
    // (Mudar competência/rateio de título com baixa — mesmo estornada — já é recusado por FINANCE_DOCUMENT_HAS_MOVEMENT.)
    expect(await codeOf(() => titles.cancelInstallments('tx-memoria', USER, scope, { installmentIds: [fee!.installmentId], reason: 'não quero' })))
      .toBe('FINANCE_TITLE_LOCKED_BY_ORIGIN');
  });
});

describe('F3-FIX10: líquido 0 (tarifa = bruto) é inválido', () => {
  it('providerFeeCents: líquido 0 → null (informação inválida); líquido = bruto → 0', () => {
    expect(providerFee.providerFeeCents(40_000, 0)).toBeNull();
    expect(providerFee.providerFeeCents(40_000, 40_000)).toBe(0);
    expect(providerFee.providerFeeCents(40_000, 1)).toBe(39_999);
  });

  it('aviso com líquido 0: baixa pelo bruto, nenhuma tarifa, log de aviso sem dado pessoal', async () => {
    const warns: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const { h, scope, installmentId, charge, pay } = await paidWorld(0, { warn: (fields, message) => warns.push({ fields, message }) });
    expect((await pay()).status).toBe('processado');
    expect(await h.settlements(scope, installmentId)).toHaveLength(1);
    expect(await h.accountBalance(scope)).toBe(40_000);
    expect(await feeOf(h, scope, charge.providerChargeId)).toBeNull();
    expect(warns).toEqual([expect.objectContaining({ fields: { event: 'payment_webhook.provider_fee_invalid', provider: expect.any(String), code: 'NET_ZERO_OR_FULL_FEE' } })]);
    const logged = JSON.stringify(warns);
    expect(logged).not.toContain(charge.providerChargeId);
    expect(logged).not.toContain(charge.id);
    expect(logged).not.toContain('40000');
  });
});

describe('F3-FIX10: categoria `tarifas` ausente (fora do seed)', () => {
  it('a baixa do cliente NÃO falha; a tarifa fica pendente na trilha com mensagem clara; nada de título', async () => {
    const warns: Array<Record<string, unknown>> = [];
    const { h, scope, installmentId, charge, pay } = await paidWorld(39_651, { warn: (fields) => warns.push(fields) });
    const original = h.setup.categoryBySystemKey.bind(h.setup);
    vi.spyOn(h.setup, 'categoryBySystemKey').mockImplementation(async (tx, target, key) => {
      if (key === 'tarifas') throw new FinanceSetupError('FINANCE_SYSTEM_CATEGORY_MISSING');
      return original(tx, target, key);
    });
    expect((await pay()).status).toBe('processado');
    expect(await h.settlements(scope, installmentId)).toHaveLength(1);
    expect((await h.installment(scope, installmentId)).status).toBe('paga');
    expect(await h.accountBalance(scope)).toBe(40_000);
    expect(await feeOf(h, scope, charge.providerChargeId)).toBeNull();
    expect(h.audits.filter((audit) => audit.action === 'charge.provider_fee.category_missing')).toEqual([expect.objectContaining({
      actorId: 'sistema:cobranca', resource: 'charges', recordId: charge.id,
      summary: expect.stringMatching(/Tarifas bancárias/u),
      after: expect.objectContaining({ grossCents: 40_000, netCents: 39_651, feeCents: 349, paidOn: PAID_ON, status: 'pendente' }),
    })]);
    expect(warns).toEqual([expect.objectContaining({ event: 'payment_webhook.provider_fee_pending', code: 'FINANCE_SYSTEM_CATEGORY_MISSING' })]);
  });
});
