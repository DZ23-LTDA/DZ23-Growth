import { randomUUID } from 'node:crypto';

import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { AccessService } from '../api/src/access-control/access.service.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { registerErrorHandlerPlugin } from '../api/src/plugins/error-handler.js';
import {
  handleCreateWorkspaceRecord,
  handleDeleteWorkspaceRecord,
  handleUpdateWorkspaceRecord,
} from '../api/src/routes/workspace-records/index.js';
import { assertFinanceRecordChange } from '../api/src/workspace-records/index.js';
import { InMemoryAccessRepository } from './helpers/in-memory-access.repository.js';
import { validEnv } from './helpers/env.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WorkspaceRecordData, WorkspaceRecordResource } from '../api/src/workspace-records/index.js';
import '../api/src/plugins/auth.js';

/*
 * F2-C5: título a receber que veio da venda (`origin: 'venda'`) fica travado no Financeiro: valor,
 * cliente, pessoa, venda, origem e parcela não mudam e o título não é excluído
 * (409 RECEIVABLE_FROM_SALE_LOCKED, "Altere pela venda"); a baixa (situação, data e valor pago) e o
 * novo vencimento continuam. Título que não veio da venda não ganha a origem `venda` pela API.
 */
const tenant = 'tenant-c5-lock';
const companyA = 'empresa-a';
const scopeA = { tenantId: tenant, companyId: companyA };
const owner = { id: 'user-dono-c5' };
const config = ConfigService.fromEnv(validEnv());
const apps: FastifyInstance[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

class MemoryRecords {
  readonly rows: Array<WorkspaceRecordData & { id: string; resource: WorkspaceRecordResource }> = [];

  seed(resource: WorkspaceRecordResource, data: WorkspaceRecordData): string {
    const id = randomUUID();
    this.rows.push({ ...data, id, resource });
    return id;
  }

  find(id: string) {
    return this.rows.find((row) => row.id === id);
  }

  async get(input: { resource: WorkspaceRecordResource; id: string }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    return row ? { ...row } : undefined;
  }

  async create(input: { resource: WorkspaceRecordResource; data: WorkspaceRecordData }): Promise<WorkspaceRecordData> {
    const id = this.seed(input.resource, input.data);
    return { ...this.find(id)! };
  }

  async update(input: { resource: WorkspaceRecordResource; id: string; data: WorkspaceRecordData }): Promise<WorkspaceRecordData | undefined> {
    const row = this.rows.find((item) => item.resource === input.resource && item.id === input.id);
    if (!row) return undefined;
    Object.assign(row, input.data);
    return { ...row };
  }

  async delete(input: { resource: WorkspaceRecordResource; id: string }): Promise<boolean> {
    const index = this.rows.findIndex((row) => row.resource === input.resource && row.id === input.id);
    if (index < 0) return false;
    this.rows.splice(index, 1);
    return true;
  }
}

async function buildApp(): Promise<{ app: FastifyInstance; records: MemoryRecords }> {
  const records = new MemoryRecords();
  const access = new InMemoryAccessRepository();
  const presets = access.seedPresets(scopeA);
  access.addMember(scopeA, { userId: owner.id, companyRole: 'company_owner', tenantRole: 'tenant_owner', accessProfileId: presets.dono });

  const app = Fastify();
  apps.push(app);
  app.decorateRequest('authenticated', false);
  app.decorateRequest('actor', undefined);
  app.decorateRequest('membershipContext', undefined);
  app.decorateRequest('authContext', undefined);
  app.decorate('workspaceRecords', records as unknown as FastifyInstance['workspaceRecords']);
  app.decorate('workspaceModuleAccess', { assertEnabled: async () => undefined, assertStateTransition: async () => undefined } as unknown as FastifyInstance['workspaceModuleAccess']);
  app.decorate('automation', { executeEvent: async () => undefined } as unknown as FastifyInstance['automation']);
  app.decorate('billing', { features: { requireFeature: async () => ({}) } } as unknown as FastifyInstance['billing']);
  app.decorate('access', new AccessService(access));
  app.decorate('config', config);
  app.addHook('onRequest', async (request) => {
    request.authenticated = true;
    request.actor = { id: owner.id, role: 'tenant_owner', tenantId: tenant, companyId: companyA, companyIds: [companyA] } as FastifyRequest['actor'];
    request.membershipContext = {
      actorId: owner.id,
      tenantId: tenant,
      companyId: companyA,
      tenantMembership: { tenantId: tenant, actorId: owner.id, role: 'tenant_owner', status: 'active' },
      companyMembership: { tenantId: tenant, companyId: companyA, actorId: owner.id, role: 'company_owner', status: 'active' },
      tenantRole: 'tenant_owner',
      companyRole: 'company_owner',
      status: 'active',
      allowedCompanyIds: [companyA],
      allowedBusinessUnitIds: [],
      roles: ['tenant_owner', 'company_owner'],
    } as unknown as FastifyRequest['membershipContext'];
  });
  await registerErrorHandlerPlugin(app);
  app.post('/api/finance', async (request) => handleCreateWorkspaceRecord(request, app, 'finance'));
  app.patch('/api/finance/:id', async (request) => handleUpdateWorkspaceRecord(request, app, 'finance'));
  app.delete('/api/finance/:id', async (request) => handleDeleteWorkspaceRecord(request, app, 'finance'));
  await app.ready();
  return { app, records };
}

async function call(app: FastifyInstance, method: 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  const response = await app.inject({ method, url, ...(payload ? { payload } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- corpo JSON livre no teste
  return { status: response.statusCode, body: response.json() as { data: any; error: { code: string; message: string } | null } };
}

const SALE_ID = '11111111-1111-4111-8111-111111111111';
const PARTY_ID = '22222222-2222-4222-8222-222222222222';

function saleReceivable(extra: WorkspaceRecordData = {}): WorkspaceRecordData {
  return {
    direction: 'receber',
    customer: 'João da Silva Comércio',
    partyId: PARTY_ID,
    description: 'Venda nº 123 · parcela 1/3',
    amount: 33.34,
    amountCents: 3334,
    dueAt: '2026-12-01T12:00:00.000Z',
    status: 'aberta',
    origin: 'venda',
    saleId: SALE_ID,
    saleNumber: 123,
    installment: 1,
    installments: 3,
    paymentMethod: 'boleto',
    ownerId: owner.id,
    effectKey: `sale:${SALE_ID}:receivables`,
    ...extra,
  };
}

describe('F2-C5: título da venda travado no Financeiro', () => {
  it('PATCH /api/finance/:id mudando `amount` de título da venda → 409 RECEIVABLE_FROM_SALE_LOCKED e nada muda', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const response = await call(app, 'PATCH', `/api/finance/${id}`, { amount: 50 });
    expect(response.status).toBe(409);
    expect(response.body.error).toMatchObject({
      code: 'RECEIVABLE_FROM_SALE_LOCKED',
      message: 'Este título veio da Venda nº 123. Altere pela venda.',
    });
    expect(records.find(id)!.amount).toBe(33.34);
  });

  it('cada campo travado recusa a mudança: centavos, cliente, pessoa, venda, origem e parcela', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    for (const patch of [{ amountCents: 1 }, { customer: 'Outro' }, { partyId: 'outra-pessoa' }, { saleId: 'outra-venda' }, { origin: 'manual' }, { installment: 2 }]) {
      const response = await call(app, 'PATCH', `/api/finance/${id}`, patch);
      expect(response.status, JSON.stringify(patch)).toBe(409);
      expect(response.body.error?.code).toBe('RECEIVABLE_FROM_SALE_LOCKED');
    }
    expect(records.find(id)).toMatchObject(saleReceivable());
  });

  it('PATCH mudando `status` para `paga` (baixa) → 200; novo vencimento e valor pago também passam', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const paid = await call(app, 'PATCH', `/api/finance/${id}`, { status: 'paga', paidAt: '2026-12-02T12:00:00.000Z', paidAmount: 33.34 });
    expect(paid.status).toBe(200);
    expect(records.find(id)).toMatchObject({ status: 'paga', paidAt: '2026-12-02T12:00:00.000Z', paidAmount: 33.34 });

    const due = await call(app, 'PATCH', `/api/finance/${id}`, { dueAt: '2026-12-20T12:00:00.000Z' });
    expect(due.status).toBe(200);
    expect(records.find(id)!.dueAt).toBe('2026-12-20T12:00:00.000Z');
  });

  it('formulário que reenvia o título inteiro sem mudar o travado (inclusive valor como texto igual) → 200', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const { ownerId: _ownerId, ...form } = saleReceivable({ status: 'paga', amount: '33.34', installment: '1' });
    const response = await call(app, 'PATCH', `/api/finance/${id}`, form);
    expect(response.status).toBe(200);
    expect(records.find(id)!.status).toBe('paga');
  });

  it('DELETE de título da venda → 409 RECEIVABLE_FROM_SALE_LOCKED e o título continua', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', saleReceivable());
    const response = await call(app, 'DELETE', `/api/finance/${id}`);
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('RECEIVABLE_FROM_SALE_LOCKED');
    expect(records.find(id)).toBeDefined();
  });

  it('título comum continua livre; mas não nasce nem vira `origin: venda` pela API (só a venda cria)', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', { direction: 'receber', customer: 'Maria', amount: 80, status: 'aberta' });
    expect((await call(app, 'PATCH', `/api/finance/${id}`, { amount: 90, customer: 'Maria Souza' })).status).toBe(200);

    const forged = await call(app, 'PATCH', `/api/finance/${id}`, { origin: 'venda', saleId: SALE_ID });
    expect(forged.status).toBe(422);
    expect(forged.body.error?.code).toBe('RECEIVABLE_SALE_ORIGIN_RESERVED');

    const created = await call(app, 'POST', '/api/finance', saleReceivable());
    expect(created.status).toBe(422);
    expect(created.body.error?.code).toBe('RECEIVABLE_SALE_ORIGIN_RESERVED');
    expect(records.rows).toHaveLength(1);

    expect((await call(app, 'DELETE', `/api/finance/${id}`)).status).toBe(200);
  });

  it('assertFinanceRecordChange só olha o recurso `finance` e usa mensagem genérica sem número da venda', () => {
    expect(() => assertFinanceRecordChange('contacts', { origin: 'venda' }, null)).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', amount: 10 }, { amount: 10 })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', amount: 10 }, { amount: 11 }))
      .toThrow('Este título veio de uma venda. Altere pela venda.');
  });
});

/*
 * F2-FIX1 (achados 1 e 6 da auditoria da onda 3): o título a pagar do pagamento de comissão
 * (`origin: 'comissao'`, criado por `commission-payables.adapter.ts`) fica travado como o da venda:
 * valor, pessoa (vendedor), origem, ids e direção não mudam e ele não é excluído (409
 * PAYABLE_FROM_COMMISSION_LOCKED, "Altere pelas Comissões"); a baixa continua livre. Ninguém cria nem
 * converte título para `comissao` pela API (422 PAYABLE_COMMISSION_ORIGIN_RESERVED). Nos dois
 * travados (venda e comissão) a `direction` também trava e título cancelado não reabre.
 */
const PAYOUT_ID = '33333333-3333-4333-8333-333333333333';
const SALESPERSON_ID = '44444444-4444-4444-8444-444444444444';

function commissionPayable(extra: WorkspaceRecordData = {}): WorkspaceRecordData {
  return {
    direction: 'pagar',
    customer: 'Lucas',
    description: 'Comissão de Lucas · 01/12/2026 a 31/12/2026',
    amount: 72,
    amountCents: 7200,
    dueAt: '2027-01-10',
    status: 'aberta',
    origin: 'comissao',
    payoutId: PAYOUT_ID,
    salespersonId: SALESPERSON_ID,
    ownerId: owner.id,
    effectKey: `commission-payout:${PAYOUT_ID}`,
    ...extra,
  };
}

describe('F2-FIX1: título a pagar da comissão travado no Financeiro', () => {
  it('cada campo travado recusa a mudança (valor, centavos, vendedor, origem, ids, direção, chave) → 409 e nada muda', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', commissionPayable());
    const patches = [
      { amount: 1 }, { amountCents: 100 }, { customer: 'Outro' }, { salespersonId: 'outro-vendedor' }, { partyId: 'outra-pessoa' },
      { payoutId: 'outro-pagamento' }, { origin: 'manual' }, { direction: 'receber' }, { effectKey: 'outra-chave' },
    ];
    for (const patch of patches) {
      const response = await call(app, 'PATCH', `/api/finance/${id}`, patch);
      expect(response.status, JSON.stringify(patch)).toBe(409);
      expect(response.body.error).toMatchObject({
        code: 'PAYABLE_FROM_COMMISSION_LOCKED',
        message: 'Este título veio de um pagamento de comissão. Altere pelas Comissões (cancele o pagamento lá).',
      });
    }
    expect(records.find(id)).toMatchObject(commissionPayable());
  });

  it('DELETE do título da comissão → 409 e o título continua (excluir liberaria pagar a comissão de novo)', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', commissionPayable());
    const response = await call(app, 'DELETE', `/api/finance/${id}`);
    expect(response.status).toBe(409);
    expect(response.body.error?.code).toBe('PAYABLE_FROM_COMMISSION_LOCKED');
    expect(records.find(id)).toBeDefined();
  });

  it('baixa (paga, data, valor pago) e o formulário inteiro sem mudar o travado → 200 (F2-FIX3: o vencimento agora trava)', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', commissionPayable());
    const paid = await call(app, 'PATCH', `/api/finance/${id}`, { status: 'paga', paidAt: '2027-01-10T12:00:00.000Z', paidAmount: 72 });
    expect(paid.status).toBe(200);
    const { ownerId: _ownerId, ...form } = commissionPayable({ status: 'paga', amount: '72' });
    expect((await call(app, 'PATCH', `/api/finance/${id}`, form)).status).toBe(200);
    expect(records.find(id)).toMatchObject({ status: 'paga', paidAt: '2027-01-10T12:00:00.000Z', dueAt: '2027-01-10' });
  });

  it('título comum não nasce nem vira `origin: comissao` pela API → 422 PAYABLE_COMMISSION_ORIGIN_RESERVED', async () => {
    const { app, records } = await buildApp();
    const created = await call(app, 'POST', '/api/finance', commissionPayable());
    expect(created.status).toBe(422);
    expect(created.body.error?.code).toBe('PAYABLE_COMMISSION_ORIGIN_RESERVED');
    expect(records.rows).toHaveLength(0);

    const id = records.seed('finance', { direction: 'pagar', customer: 'Fornecedor', amount: 80, status: 'aberta' });
    const forged = await call(app, 'PATCH', `/api/finance/${id}`, { origin: 'comissao', payoutId: PAYOUT_ID });
    expect(forged.status).toBe(422);
    expect(forged.body.error?.code).toBe('PAYABLE_COMMISSION_ORIGIN_RESERVED');
    expect(records.find(id)!.origin).toBeUndefined();
  });

  it('venda e comissão: `direction` trava e título cancelado não reabre (nem como aberto, nem como pago)', async () => {
    const { app, records } = await buildApp();
    const sale = records.seed('finance', saleReceivable());
    const direction = await call(app, 'PATCH', `/api/finance/${sale}`, { direction: 'pagar' });
    expect(direction.status).toBe(409);
    expect(direction.body.error?.code).toBe('RECEIVABLE_FROM_SALE_LOCKED');

    const cancelledSale = records.seed('finance', saleReceivable({ status: 'cancelada' }));
    const cancelledPayout = records.seed('finance', commissionPayable({ status: 'cancelada' }));
    for (const [id, code] of [[cancelledSale, 'RECEIVABLE_FROM_SALE_LOCKED'], [cancelledPayout, 'PAYABLE_FROM_COMMISSION_LOCKED']] as const) {
      for (const status of ['aberta', 'paga', 'vencida']) {
        const reopened = await call(app, 'PATCH', `/api/finance/${id}`, { status });
        expect(reopened.status, `${code} → ${status}`).toBe(409);
        expect(reopened.body.error?.code).toBe(code);
        expect(reopened.body.error?.message).toContain('cancelado não pode ser reaberto');
      }
      expect(records.find(id)!.status).toBe('cancelada');
      // Reenviar o mesmo cancelado (formulário inteiro) continua passando.
      expect((await call(app, 'PATCH', `/api/finance/${id}`, { status: 'cancelada' })).status).toBe(200);
    }
  });

  it('assertFinanceRecordChange: comissão travada como a venda; título comum continua livre para direção e reabertura', () => {
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', amount: 72 }, { amount: 72 })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', amount: 72 }, null)).toThrow(/pagamento de comissão/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'cancelado' }, { status: 'aberta' })).toThrow(/não pode ser reaberto/u);
    expect(() => assertFinanceRecordChange('finance', undefined, { origin: 'comissao' })).toThrow(/comissao/u);
    expect(() => assertFinanceRecordChange('finance', { direction: 'pagar', status: 'cancelada' }, { direction: 'receber', status: 'aberta' })).not.toThrow();
  });
});

/*
 * F2-FIX3 (achados 1 e 3 da revisão da onda 3):
 *   - título a receber da venda não é cancelado pelo Financeiro genérico (só pelo cancelamento da
 *     venda): o cancelamento tirava a parcela do esperado e liberava a comissão "por recebimento"
 *     inteira sem o dinheiro ter entrado. A baixa continua livre;
 *   - título a pagar da comissão: o vencimento também trava (deve bater com o pagamento da comissão);
 *     o mesmo dia em outro formato (data ou data e hora) passa.
 */
describe('F2-FIX3: cancelar título da venda e vencimento da comissão travados no Financeiro', () => {
  it('venda em 2 parcelas, 1ª recebida: cancelar a 2ª pelo Financeiro → 409 em pt-BR e nada muda', async () => {
    const { app, records } = await buildApp();
    const first = records.seed('finance', saleReceivable({ installment: 1, installments: 2 }));
    const second = records.seed('finance', saleReceivable({ installment: 2, installments: 2, description: 'Venda nº 123 · parcela 2/2' }));
    expect((await call(app, 'PATCH', `/api/finance/${first}`, { status: 'paga', paidAt: '2026-12-02T12:00:00.000Z', paidAmount: 33.34 })).status).toBe(200);
    for (const status of ['cancelada', 'cancelado', 'Cancelada']) {
      const refused = await call(app, 'PATCH', `/api/finance/${second}`, { status });
      expect(refused.status, status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'RECEIVABLE_FROM_SALE_LOCKED',
        message: 'Este título veio da Venda nº 123 e só é cancelado pelo cancelamento da venda. Cancele a venda em Vendas.',
      });
    }
    // O formulário inteiro com a situação cancelada também é recusado.
    const { ownerId: _ownerId, ...form } = saleReceivable({ installment: 2, installments: 2, description: 'Venda nº 123 · parcela 2/2', status: 'cancelada' });
    expect((await call(app, 'PATCH', `/api/finance/${second}`, form)).status).toBe(409);
    expect(records.find(second)!.status).toBe('aberta');
    expect(records.find(first)!.status).toBe('paga');
  });

  it('assertFinanceRecordChange: só o cancelamento (aberto → cancelado) da venda é recusado; título comum e comissão continuam', () => {
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', status: 'aberta' }, { status: 'cancelada' })).toThrow(/cancelamento da venda/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', status: 'vencida' }, { status: 'cancelado' })).toThrow(/cancelamento da venda/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', status: 'cancelada' }, { status: 'cancelada' })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', status: 'aberta' }, { status: 'paga' })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { direction: 'receber', status: 'aberta' }, { status: 'cancelada' })).not.toThrow();
  });

  it('comissão: mudar o vencimento → 409; o mesmo dia em outro formato → 200 e nada muda', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', commissionPayable());
    // 2027-01-10T00:00:00.000Z é dia 09 em São Paulo (o que a tela mostra): também muda o vencimento.
    for (const dueAt of ['2027-01-20', '2027-01-09T12:00:00.000Z', '2027-01-10T00:00:00.000Z', '']) {
      const refused = await call(app, 'PATCH', `/api/finance/${id}`, { dueAt });
      expect(refused.status, dueAt).toBe(409);
      expect(refused.body.error?.code).toBe('PAYABLE_FROM_COMMISSION_LOCKED');
    }
    expect(records.find(id)!.dueAt).toBe('2027-01-10');
    expect((await call(app, 'PATCH', `/api/finance/${id}`, { dueAt: '2027-01-10' })).status).toBe(200);
    expect((await call(app, 'PATCH', `/api/finance/${id}`, { dueAt: '2027-01-10T12:00:00.000Z' })).status).toBe(200);
  });
});

/*
 * F2-FIX9 (onda 4, achado ALTO): o título a pagar da comissão também não é cancelado pelo Financeiro —
 * cancelar aqui deixava o pagamento "vivo" nas Comissões sem o título, e o caminho certo (desfazer o
 * pagamento) devolve a comissão ao saldo. Só as Comissões cancelam (adapter grava direto, sem esta API).
 * E (MÉDIO) a reabertura de cancelado não é burlada por maiúscula/espaço no status gravado.
 */
describe('F2-FIX9: título da comissão só é cancelado pelas Comissões', () => {
  it('PATCH cancelando o título da comissão → 409 PAYABLE_FROM_COMMISSION_LOCKED em pt-BR e nada muda', async () => {
    const { app, records } = await buildApp();
    const id = records.seed('finance', commissionPayable());
    for (const status of ['cancelada', 'cancelado', 'Cancelada', ' CANCELADO ']) {
      const refused = await call(app, 'PATCH', `/api/finance/${id}`, { status });
      expect(refused.status, status).toBe(409);
      expect(refused.body.error).toMatchObject({
        code: 'PAYABLE_FROM_COMMISSION_LOCKED',
        message: 'Este título veio de um pagamento de comissão e só é cancelado pelas Comissões. Desfaça o pagamento em Comissões.',
      });
    }
    const { ownerId: _ownerId, ...form } = commissionPayable({ status: 'cancelada' });
    expect((await call(app, 'PATCH', `/api/finance/${id}`, form)).status).toBe(409);
    expect(records.find(id)!.status).toBe('aberta');
    // A baixa continua livre.
    expect((await call(app, 'PATCH', `/api/finance/${id}`, { status: 'paga', paidAt: '2027-01-10T12:00:00.000Z', paidAmount: 72 })).status).toBe(200);
  });

  it('assertFinanceRecordChange: comissão aberta → cancelada recusa; já cancelada reenviada passa; reabertura com status "sujo" recusa', () => {
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'aberta' }, { status: 'cancelada' })).toThrow(/só é cancelado pelas Comissões/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'paga' }, { status: 'Cancelado' })).toThrow(/só é cancelado pelas Comissões/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'cancelada' }, { status: 'cancelada' })).not.toThrow();
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'Cancelada ' }, { status: 'aberta' })).toThrow(/não pode ser reaberto/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'venda', status: 'CANCELADO' }, { status: 'paga' })).toThrow(/não pode ser reaberto/u);
    expect(() => assertFinanceRecordChange('finance', { origin: 'comissao', status: 'cancelada' }, { status: ' Cancelado ' })).not.toThrow();
  });
});
