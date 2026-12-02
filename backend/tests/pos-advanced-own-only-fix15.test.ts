import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano } from './helpers/entitlements.js';
import { POS_QUOTE_PRODUCT_ID, posQuotesDomain } from './helpers/pos-quotes-domain.js';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { EffectiveAccess } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceRecordData } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX15 item 1 (auditoria do FIX12+13): o PDV avançado conferia só a AÇÃO (orçamento → vendas;
 * o resto → PDV), nunca o registro. Um vendedor (vendas "só os seus") editava o orçamento de outro
 * vendedor (PATCH /api/pos/advanced/quotes/:id); o mesmo valia para retomar venda suspensa, pagar
 * comissão e excluir, para quem tem PDV "só os seus".
 *
 * Agora, como nas outras rotas de registro: a ação é conferida antes do corpo (403
 * ACCESS_ACTION_DENIED) e, lido o registro, o dono (ACCESS_OWN_ONLY). Todo registro novo do PDV
 * avançado nasce com `ownerId` = quem criou (antes nascia sem dono: quem é "só os seus" nem via o
 * próprio orçamento na lista). Registro antigo sem dono, para "só os seus", nega (falha fechada).
 */
const tenant = 'tenant_1';
const company = 'company-1';

const members = {
  'admin-1': 'manager',
  'vendedor-1': 'sales',
  'vendedor-2': 'sales',
  'caixa-1': 'operator',
  'caixa-2': 'operator',
} as const;
type Member = keyof typeof members;
const memberIds = Object.keys(members) as Member[];

/** Perfil personalizado: PDV inteiro, mas só os próprios registros (o preset do papel não tem PDV). */
const CAIXA_SO_OS_SEUS: EffectiveAccess = {
  isOwner: false,
  grants: [{ resource: 'pos', actions: ['view', 'create', 'edit', 'delete'], ownOnly: true }],
  scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
};

async function token(actorId: Member): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role: 'manager', allowedRoles: ['manager'], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

type Stored = WorkspaceRecordData & { id: string; resource: string };

async function appWithRecords() {
  // F2-F2: os orçamentos do PDV são documentos do domínio de vendas (em memória aqui).
  const domain = await posQuotesDomain({ tenantId: tenant, companyId: company });
  const context = await buildTestApp({}, {
    billing: cobrancaComPlano('business', tenant, company),
    moduleAccess: new InMemoryWorkspaceModuleAccessService(new Set(['pos', 'inventory'])),
    sales: domain.salesOption,
    usersFallbackData: {
      users: memberIds.map((id) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: members[id], status: 'active' as const })),
    },
  });
  // Os caixas usam o perfil personalizado; os demais, o perfil pronto do papel.
  const original = context.app.access.forRequest.bind(context.app.access);
  vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request: FastifyRequest) => (
    request.actor?.id?.startsWith('caixa-') ? CAIXA_SO_OS_SEUS : original(request)
  ));
  // Sem banco no app de teste: registros em memória.
  const store = new Map<string, Stored>();
  const records = context.app.workspaceRecords;
  const spies = {
    create: vi.spyOn(records, 'create').mockImplementation(async (input) => {
      const record: Stored = { ...input.data, id: randomUUID(), resource: input.resource };
      store.set(record.id, record);
      return { ...record };
    }),
    update: vi.spyOn(records, 'update').mockImplementation(async (input) => {
      const current = store.get(input.id);
      if (!current || current.resource !== input.resource) return undefined;
      const next = { ...current, ...input.data };
      store.set(input.id, next);
      return { ...next };
    }),
    delete: vi.spyOn(records, 'delete').mockImplementation(async (input) => store.delete(input.id)),
    get: vi.spyOn(records, 'get').mockImplementation(async (input) => {
      const current = store.get(input.id);
      return current && current.resource === input.resource ? { ...current } : undefined;
    }),
    list: vi.spyOn(records, 'list').mockImplementation(async (input) => {
      const items = [...store.values()].filter((item) => item.resource === input.resource);
      return { items, total: items.length, page: 1, pageSize: items.length || 50 };
    }),
    listAll: vi.spyOn(records, 'listAll').mockImplementation(async (input) => [...store.values()].filter((item) => item.resource === input.resource)),
  };
  /** Registro gravado direto na memória (ex.: de outro operador, ou antigo, sem dono). */
  function seed(resource: string, data: WorkspaceRecordData): string {
    const id = randomUUID();
    store.set(id, { ...data, id, resource });
    return id;
  }
  /** Documento de venda (orçamento do PDV) gravado no domínio. */
  const quoteDoc = (id: string) => domain.store.repository.get({ tenantId: tenant, companyId: company }, id);
  return Object.assign(context, { store, spies, seed, domain, quoteDoc });
}

async function send(app: FastifyInstance, actor: Member, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) {
  return app.inject({
    method, url,
    headers: { authorization: `Bearer ${await token(actor)}`, 'idempotency-key': `fix15-${randomUUID()}` },
    ...(payload === undefined ? {} : { payload }),
  });
}

function quotePayload(key: string) {
  return { validUntil: '2026-12-31', items: [{ productId: POS_QUOTE_PRODUCT_ID, name: 'Produto', quantity: 1, unitPrice: 10 }], total: 10, idempotencyKey: key };
}

describe('F1-FIX15 item 1: PDV avançado decide com o registro (só os seus)', () => {
  const contexts: Array<{ close: () => Promise<void> }> = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    while (contexts.length) await contexts.pop()!.close();
  });

  it('orçamento: nasce com o dono; vendedor não altera o de outro vendedor (403 ACCESS_OWN_ONLY) e não o vê na lista', async () => {
    // F2-F2: o orçamento é documento de venda (origem pdv); o dono é o do domínio; nada vai para pos-quotes.
    const context = await appWithRecords();
    contexts.push(context);
    const saleId = randomUUID();
    vi.spyOn(context.app.pos, 'listSales').mockResolvedValue([{ id: saleId, status: 'concluida' }] as never);
    const created = await send(context.app, 'vendedor-1', 'POST', '/api/pos/advanced/quotes', quotePayload('orcamento-vendedor-1'));
    expect(created.statusCode, created.body).toBe(200);
    const quoteId = created.json().data.id as string;
    expect((await context.quoteDoc(quoteId))?.ownerId).toBe('vendedor-1');
    const other = (await send(context.app, 'vendedor-1', 'POST', '/api/pos/advanced/quotes', quotePayload('orcamento-vendedor-1-b'))).json().data.id as string;

    const foreign = await send(context.app, 'vendedor-2', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'cancelado' });
    expect(foreign.statusCode, foreign.body).toBe(403);
    expect(foreign.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect(context.spies.update).not.toHaveBeenCalled();
    expect((await context.quoteDoc(quoteId))?.status).toBe('enviado');

    const own = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${quoteId}`, { status: 'convertido', convertedSaleId: saleId });
    expect(own.statusCode, own.body).toBe(200);
    expect((await context.quoteDoc(quoteId))?.status).toBe('convertido');
    // Administrador (vendas sem "só os seus") altera o de qualquer um.
    const admin = await send(context.app, 'admin-1', 'PATCH', `/api/pos/advanced/quotes/${other}`, { status: 'cancelado' });
    expect(admin.statusCode, admin.body).toBe(200);
    expect((await context.quoteDoc(other))?.status).toBe('recusado');

    const listOwn = await send(context.app, 'vendedor-1', 'GET', '/api/pos/advanced');
    expect(listOwn.statusCode, listOwn.body).toBe(200);
    expect(listOwn.json().data.quotes.map((item: { id: string }) => item.id).sort()).toEqual([quoteId, other].sort());
    const listOther = await send(context.app, 'vendedor-2', 'GET', '/api/pos/advanced');
    expect(listOther.statusCode, listOther.body).toBe(200);
    expect(listOther.json().data.quotes).toEqual([]);
    expect(context.spies.create.mock.calls.filter(([input]) => input.resource === 'pos-quotes')).toEqual([]);
  });

  it('orçamento antigo sem dono (migrado pela E3, dono = sistema): "só os seus" não altera (falha fechada); administrador altera', async () => {
    const context = await appWithRecords();
    contexts.push(context);
    // A E3 grava o antigo sem criador com o dono `system:migracao-f2-e3`.
    const legacy = await context.app.posQuotes.create({
      scope: { tenantId: tenant, companyId: company }, actorId: 'system:migracao-f2-e3', canApprove: true,
      audit: async () => undefined, authorize: () => undefined,
    }, { ...quotePayload('orcamento-migrado'), discount: 0 });
    const denied = await send(context.app, 'vendedor-1', 'PATCH', `/api/pos/advanced/quotes/${legacy.quote.id}`, { status: 'cancelado' });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().error.code).toBe('ACCESS_OWN_ONLY');
    expect((await context.quoteDoc(legacy.quote.id))?.status).toBe('enviado');
    const allowed = await send(context.app, 'admin-1', 'PATCH', `/api/pos/advanced/quotes/${legacy.quote.id}`, { status: 'cancelado' });
    expect(allowed.statusCode, allowed.body).toBe(200);
  });

  it('PDV "só os seus": retomar, pagar comissão e excluir registro de outro operador → 403 ACCESS_OWN_ONLY, nada muda', async () => {
    const context = await appWithRecords();
    contexts.push(context);
    const suspended = context.seed('pos-suspended-sales', { status: 'suspended', operator: 'Caixa 2', ownerId: 'caixa-2' });
    const commission = context.seed('pos-commissions', { saleId: randomUUID(), vendor: 'Caixa 2', amount: 3, paid: false, ownerId: 'caixa-2' });
    const rule = context.seed('pos-commission-rules', { vendor: 'Caixa 2', percent: 5, scope: 'geral', ownerId: 'caixa-2' });
    const operator = context.seed('pos-operators', { name: 'Caixa 2', role: 'operador', ownerId: 'caixa-2' });

    const attempts: Array<['POST' | 'DELETE', string]> = [
      ['POST', `/api/pos/advanced/suspended/${suspended}/resume`],
      ['DELETE', `/api/pos/advanced/suspended/${suspended}`],
      ['POST', `/api/pos/advanced/commissions/${commission}/pay`],
      ['DELETE', `/api/pos/advanced/commission-rules/${rule}`],
      ['DELETE', `/api/pos/advanced/operators/${operator}`],
    ];
    for (const [method, url] of attempts) {
      const response = await send(context.app, 'caixa-1', method, url);
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(403);
      expect(response.json().error.code, `${method} ${url}`).toBe('ACCESS_OWN_ONLY');
    }
    expect(context.spies.update).not.toHaveBeenCalled();
    expect(context.spies.delete).not.toHaveBeenCalled();
    expect(context.store.get(suspended)?.status).toBe('suspended');
    expect(context.store.get(commission)?.paid).toBe(false);

    // O dono do registro faz o mesmo (200).
    for (const [method, url] of attempts) {
      const response = await send(context.app, 'caixa-2', method, url);
      expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(200);
    }
    expect(context.spies.delete).toHaveBeenCalledTimes(3);
    expect(context.store.get(commission)?.paid).toBe(true);
  });

  it('PDV "só os seus": o que cria nasce seu, aparece só para si e pode retomar', async () => {
    const context = await appWithRecords();
    contexts.push(context);
    const created = await send(context.app, 'caixa-1', 'POST', '/api/pos/advanced/suspended', {
      operator: 'Caixa 1', items: [{ productId: 'produto-1', name: 'Produto', quantity: 1, unitPrice: 10 }], idempotencyKey: 'suspensa-caixa-1',
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().data.id as string;
    expect(context.store.get(id)?.ownerId).toBe('caixa-1');
    // A trilha do PDV gravada junto também nasce com o dono.
    const audits = [...context.store.values()].filter((item) => item.resource === 'pos-audit');
    expect(audits.length).toBeGreaterThan(0);
    expect(audits.every((item) => item.ownerId === 'caixa-1')).toBe(true);

    const mine = await send(context.app, 'caixa-1', 'GET', '/api/pos/advanced');
    expect(mine.json().data.suspended.map((item: { id: string }) => item.id)).toEqual([id]);
    const theirs = await send(context.app, 'caixa-2', 'GET', '/api/pos/advanced');
    expect(theirs.json().data.suspended).toEqual([]);

    const foreign = await send(context.app, 'caixa-2', 'POST', `/api/pos/advanced/suspended/${id}/resume`);
    expect(foreign.statusCode, foreign.body).toBe(403);
    expect(foreign.json().error.code).toBe('ACCESS_OWN_ONLY');
    const resumed = await send(context.app, 'caixa-1', 'POST', `/api/pos/advanced/suspended/${id}/resume`);
    expect(resumed.statusCode, resumed.body).toBe(200);
  });

  it('o corpo não escolhe o dono (campo extra recusado)', async () => {
    const context = await appWithRecords();
    contexts.push(context);
    const response = await send(context.app, 'vendedor-1', 'POST', '/api/pos/advanced/quotes', { ...quotePayload('orcamento-com-dono'), ownerId: 'vendedor-2' });
    expect(response.statusCode, response.body).toBe(400);
    expect(context.spies.create).not.toHaveBeenCalled();
    expect((await context.domain.store.repository.list({ tenantId: tenant, companyId: company }, {})).total).toBe(0);
  });
});
