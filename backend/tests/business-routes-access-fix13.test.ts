import { randomUUID } from 'node:crypto';

import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PRESET_PROFILES } from '../api/src/access-control/presets.js';
import { FiscalFocusService, FocusNfeClient } from '../api/src/fiscal-focus/index.js';
import { setPosShiftOwnerReader } from '../api/src/routes/pos/pos.handlers.js';
import { membershipRoleToActorRole } from '../api/src/security/rbac/membership-actor-role.js';
import { InMemoryWorkspaceModuleAccessService } from '../api/src/workspace-records/index.js';
import { buildTestApp } from './helpers/app.js';
import { cobrancaComPlano, cobrancaComPlanoPara } from './helpers/entitlements.js';
import { confirmedToken, needsIdentityConfirmation } from './helpers/identity-confirmation.js';

import type { BillingService } from '../api/src/billing/index.js';
import type { FastifyInstance } from 'fastify';
import type { AccessAction, AccessResource, PresetProfileKey } from '../api/src/access-control/access.types.js';
import type { JwtClaimsPayload } from '../api/src/security/index.js';
import type { WorkspaceModuleAccess } from '../api/src/workspace-records/index.js';

/*
 * F1-FIX13: rotas de dado de negócio que não olhavam o perfil de acesso no servidor.
 * Achado do FIX12: `/api/inventory/movements` e `/api/inbox/*` (conversas, mensagens, qualidade…)
 * só pediam o RBAC grosso (`workspace:data:*`), que financeiro, contador e vendedor têm. Com isso
 * liam (e gravavam) conversas e movimentos de estoque que o perfil não permite. O mesmo valia
 * para o PDV (abrir caixa, vender, sangria…), documentos e notas fiscais.
 *
 * Agora cada rota decide pelo perfil (requireAccess) ANTES do módulo, da licença e do corpo:
 * quem não tem a ação recebe 403 ACCESS_ACTION_DENIED e nada é gravado. A mesma coisa no
 * Postgres real (RLS ativo, como dz23_app) está em business-routes-access-fix13.integration.test.ts.
 *
 * F1-FIX15 item 3 (auditoria do FIX12+13), este teste ficou mais estrito:
 *   - permitido = o pedido CHEGOU ao serviço (chamadas contadas nos serviços de estoque,
 *     atendimento, PDV, registros, documentos, notas, configurações e WhatsApp), com corpo válido;
 *     401, 404 de rota, 5xx e qualquer 403 reprovam;
 *   - negado = 403 ACCESS_ACTION_DENIED e NENHUMA chamada a serviço;
 *   - somente leitura em gravação = 403 com o código do RBAC grosso (AUTH_PERMISSION_DENIED) ou do
 *     perfil (ACCESS_ACTION_DENIED), nunca outro, e nenhuma chamada;
 *   - gravações de notas fiscais (emitir, importar, conciliar, consultar, cancelar, certificado)
 *     cobertas por perfil; elas exigem também dono/administrador (INTEGRATION_MANAGEMENT_FORBIDDEN
 *     para o gerente, depois do perfil); F4-L1: emitir, cancelar e o certificado pela rota antiga respondem
 *     410 RESOURCE_MOVED depois do perfil, sem chamar serviço; FIX-O16 (I-2): reconsultar e conciliar também;
 *   - ordem: com os módulos desligados e sem licença, quem não tem a ação recebe 403 do PERFIL;
 *   - o token traz o papel do vínculo (papel do RBAC derivado do papel da empresa).
 */
const tenant = 'tenant_1';
const company = 'company-1';

const members = {
  'dono-1': { role: 'company_owner', preset: 'dono' },
  'admin-1': { role: 'manager', preset: 'administrador' },
  'financeiro-1': { role: 'financial', preset: 'financeiro' },
  'contador-1': { role: 'accountant', preset: 'contador' },
  'vendedor-1': { role: 'sales', preset: 'vendedor' },
  'atendente-1': { role: 'operator', preset: 'atendente' },
  'leitura-1': { role: 'viewer', preset: 'somente_leitura' },
} as const satisfies Record<string, { role: string; preset: PresetProfileKey }>;
type Member = keyof typeof members;
const memberIds = Object.keys(members) as Member[];

function presetAllows(member: Member, resource: AccessResource, action: AccessAction): boolean {
  const preset = PRESET_PROFILES[members[member].preset];
  return preset.isOwner || preset.grants.some((grant) => grant.resource === resource && grant.actions.includes(action));
}

/** FIX-F5-O0: a ação só vale nos próprios registros (todas as concessões dela com "só os seus" e não é dono). */
function presetOwnOnly(member: Member, resource: AccessResource, action: AccessAction): boolean {
  const preset = PRESET_PROFILES[members[member].preset];
  const grants = preset.grants.filter((grant) => grant.resource === resource && grant.actions.includes(action));
  return !preset.isOwner && grants.length > 0 && grants.every((grant) => grant.ownOnly);
}

/** Papel do token = papel do RBAC que o vínculo da empresa dá (coerente com o membership). */
async function token(actorId: Member): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const role = membershipRoleToActorRole(members[actorId].role)!;
  const payload: Partial<JwtClaimsPayload> = { tenantId: tenant, role, allowedRoles: [role], allowedCompanyIds: [{ companyId: company, tenantId: tenant }] };
  return new SignJWT(payload).setProtectedHeader({ alg: 'HS256' }).setIssuer('dz23-auth-test').setAudience('dz23-api-test')
    .setSubject(actorId).setIssuedAt(now).setExpirationTime(now + 3_600).sign(new TextEncoder().encode('placeholder-jwt-secret-at-least-32-chars'));
}

/** Chegou ao serviço (só quem tem a ação chega): 409 conhecido, nunca 500. */
function reached() {
  return Object.assign(new Error('Chegou ao serviço.'), { statusCode: 409, code: 'TEST_REACHED_SERVICE' });
}

type Counted = { mock: { calls: unknown[] } };

/**
 * Conta as chamadas a TODOS os métodos de um serviço (sem mudar o que fazem). Método já
 * substituído no teste é contado pelo próprio espião.
 */
function countCalls(target: object): Counted[] {
  const spies: Counted[] = [];
  const seen = new Set<string>();
  for (let proto: object | null = target; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto) as object | null) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      const descriptor = Object.getOwnPropertyDescriptor(proto, name);
      if (name === 'constructor' || seen.has(name) || typeof descriptor?.value !== 'function') continue;
      seen.add(name);
      const current = (target as Record<string, unknown>)[name];
      spies.push(typeof current === 'function' && 'mock' in current
        ? current as unknown as Counted
        : vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, name) as unknown as Counted);
    }
  }
  return spies;
}

async function appWithMembers(options: { billing?: BillingService; moduleAccess?: WorkspaceModuleAccess } = {}) {
  const context = await buildTestApp({}, {
    billing: options.billing ?? cobrancaComPlano('business', tenant, company),
    moduleAccess: options.moduleAccess ?? new InMemoryWorkspaceModuleAccessService(new Set(['inventory', 'pos', 'fiscal', 'documents', 'inbox'])),
    usersFallbackData: {
      users: memberIds.map((id) => ({
        id, email: `${id}@exemplo.test`, status: 'active' as const, profile: { displayName: id },
        createdAt: '2026-07-02T00:00:00.000Z', updatedAt: '2026-07-02T00:00:00.000Z',
      })),
    },
    membershipFallbackData: {
      tenantMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, role: 'operator', status: 'active' as const })),
      companyMemberships: memberIds.map((id) => ({ actorId: id, tenantId: tenant, companyId: company, role: members[id].role, status: 'active' as const })),
    },
  });
  // O app de teste não tem banco: o estoque e o PDV respondem em memória (o que importa aqui é
  // se a chamada chega ou não ao serviço).
  const inventory = {
    listMovements: vi.spyOn(context.app.inventoryStock, 'listMovements').mockResolvedValue([]),
    recordManualMovement: vi.spyOn(context.app.inventoryStock, 'recordManualMovement').mockResolvedValue({
      id: randomUUID(), productId: randomUUID(), type: 'entrada', quantity: 1, previousStock: 0, resultingStock: 1, createdAt: new Date().toISOString(),
    }),
    hasBusinessUnits: vi.spyOn(context.app.inventoryStock, 'hasBusinessUnits').mockResolvedValue(false),
  };
  const pos = {
    getCurrentRegister: vi.spyOn(context.app.pos, 'getCurrentRegister').mockResolvedValue(null),
    // Situação da fila do PDV: o teste só precisa saber se a chamada chegou (o conteúdo não importa).
    getIntegrationOutboxStatus: vi.spyOn(context.app.pos, 'getIntegrationOutboxStatus').mockResolvedValue({ pending: 0, failed: 0, deadLetter: 0 } as unknown as Awaited<ReturnType<typeof context.app.pos.getIntegrationOutboxStatus>>),
    openRegister: vi.spyOn(context.app.pos, 'openRegister').mockRejectedValue(reached()),
    closeRegister: vi.spyOn(context.app.pos, 'closeRegister').mockRejectedValue(reached()),
    reopenRegister: vi.spyOn(context.app.pos, 'reopenRegister').mockRejectedValue(reached()),
    finalizeSale: vi.spyOn(context.app.pos, 'finalizeSale').mockRejectedValue(reached()),
    cancelSale: vi.spyOn(context.app.pos, 'cancelSale').mockRejectedValue(reached()),
    createCashMovement: vi.spyOn(context.app.pos, 'createCashMovement').mockRejectedValue(reached()),
    // A lista de vendas do caixa (GET /api/pos/sales): nenhuma aqui.
    listSales: vi.spyOn(context.app.pos, 'listSales').mockResolvedValue([]),
    // FIX-F5-O4c (M1): devolução, comissão e conversão procuram a venda concluída pelo id: nenhuma aqui (responde 4xx conhecido).
    findSale: vi.spyOn(context.app.pos, 'findSale').mockResolvedValue(undefined),
  };
  // FIX-F5-O0: o "só os seus" do caixa lê o dono do turno; sem banco, nenhum turno é conhecido (o serviço decide).
  const noShift = async () => ({ found: false });
  setPosShiftOwnerReader(context.app, { registerOwner: noShift });
  // O armazenamento de arquivos não existe no app de teste: o pedido de envio para no serviço.
  vi.spyOn(context.app.documents, 'requestUpload').mockRejectedValue(reached());
  const records = {
    create: vi.spyOn(context.app.workspaceRecords, 'create').mockRejectedValue(reached()),
    update: vi.spyOn(context.app.workspaceRecords, 'update').mockRejectedValue(reached()),
    delete: vi.spyOn(context.app.workspaceRecords, 'delete').mockRejectedValue(reached()),
    get: vi.spyOn(context.app.workspaceRecords, 'get').mockResolvedValue(undefined),
    list: vi.spyOn(context.app.workspaceRecords, 'list').mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 50 }),
    listAll: vi.spyOn(context.app.workspaceRecords, 'listAll').mockResolvedValue([]),
  };
  // Notas fiscais: nenhuma chamada sai para a Focus NFe. F4-L1: emitir, cancelar e o certificado saíram do serviço antigo;
  // FIX-O16 (I-2): reconsultar e conciliar também (as rotas respondem 410 sem chamar serviço). A importação da nota
  // recebida para antes (CNPJ da empresa). Os espiões contam qualquer chamada ao cliente da Focus NFe.
  const fiscal = countCalls(FocusNfeClient.prototype);
  const app = context.app as unknown as Record<string, object>;
  const services = [
    app.inventoryStock!, app.inbox!, app.pos!, app.workspaceRecords!, app.documents!, app.companySettings!,
    app.evolutionTenantInstances!, app.omnichannelOutbox!, app.omnichannel, FiscalFocusService.prototype,
    // F2-F2: os orçamentos do PDV chegam ao domínio de vendas pela fachada.
    app.posQuotes!,
  ].flatMap((service) => countCalls(service));
  const serviceCalls = () => services.reduce((total, spy) => total + spy.mock.calls.length, 0);
  return Object.assign(context, { inventory, pos, records, fiscal, serviceCalls });
}

type Route = {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  url: string;
  payload?: Record<string, unknown>;
  target: [AccessResource, AccessAction];
  rbacRead?: true;
  /** Gravação que também exige dono/administrador (papel), depois do perfil. */
  ownerRole?: true;
  /** F4-L1: escrita antiga cortada — quem passa do perfil recebe 410 RESOURCE_MOVED, sem chamar serviço. */
  moved?: true;
  /** FIX-F5-O0: dado da empresa inteira — quem só tem a ação com "só os seus" recebe 403 ACCESS_OWN_ONLY, sem serviço. */
  companyWide?: true;
};

async function send(app: FastifyInstance, actor: Member, route: Pick<Route, 'method' | 'url' | 'payload'>) {
  const plain = await token(actor);
  const authorization = `Bearer ${needsIdentityConfirmation(route.method, route.url) ? await confirmedToken(app, plain) : plain}`;
  return app.inject({
    method: route.method,
    url: route.url,
    headers: { authorization, 'idempotency-key': `fix13-${randomUUID()}` },
    ...(route.payload === undefined ? {} : { payload: route.payload }),
  });
}

function errorCode(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as { error?: { code?: string } | null; code?: string };
    return parsed.error?.code ?? parsed.code;
  } catch {
    return undefined;
  }
}

const id = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const item = { productId: 'produto-1', name: 'Produto', unitPrice: 10, quantity: 1 };
/** Certificado A1 de mentira: só passa da forma (começa com 0x30, mais de 750 bytes). */
const certificateBase64 = Buffer.concat([Buffer.from([0x30]), Buffer.alloc(1_000, 1)]).toString('base64');

const inventoryRoutes: Route[] = [
  { method: 'GET', url: '/api/inventory/movements', target: ['inventory', 'view'] },
  // F5-L1: o movimento manual antigo saiu (410 com /api/inventory/v2/movements, depois do perfil, sem serviço).
  { method: 'POST', url: '/api/inventory/movements', payload: { productId: id, type: 'entrada', quantity: 1 }, target: ['inventory', 'create'], moved: true },
];

const inboxRoutes: Route[] = [
  { method: 'GET', url: '/api/inbox/queues', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/channels/health', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/teams', target: ['inbox', 'view'] },
  { method: 'GET', url: `/api/inbox/members?queueId=${id}`, target: ['inbox', 'view'] },
  { method: 'GET', url: `/api/inbox/queues/${id}/business-hours`, target: ['inbox', 'view'] },
  { method: 'GET', url: `/api/inbox/queues/${id}/holidays`, target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/labels', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/macros', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/audit', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/conversations', target: ['inbox', 'view'] },
  { method: 'GET', url: '/api/inbox/quality', target: ['inbox', 'view'] },
  { method: 'POST', url: '/api/inbox/channels/web_chat/ingest', payload: { queueId: id, providerMessageId: 'mensagem-1', sender: { externalId: 'visitante-1' }, kind: 'text', body: 'Olá' }, target: ['inbox', 'create'] },
  { method: 'POST', url: '/api/inbox/outbox/run', target: ['inbox', 'create'] },
  // Estrutura do atendimento (fila, equipe, membro, horário, feriado): configuração da empresa.
  { method: 'POST', url: '/api/inbox/queues', payload: { name: 'Fila', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'America/Sao_Paulo' }, target: ['settings', 'edit'] },
  { method: 'PATCH', url: `/api/inbox/queues/${id}`, payload: { name: 'Fila 2' }, target: ['settings', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/queues/${id}`, target: ['settings', 'edit'] },
  { method: 'POST', url: '/api/inbox/teams', payload: { queueId: id, name: 'Equipe' }, target: ['settings', 'edit'] },
  { method: 'PATCH', url: `/api/inbox/teams/${id}`, payload: { name: 'Equipe 2' }, target: ['settings', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/teams/${id}`, target: ['settings', 'edit'] },
  { method: 'PUT', url: '/api/inbox/members', payload: { queueId: id, teamId: other, actorId: 'atendente-1', capacity: 3, availability: 'online' }, target: ['settings', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/members/${id}`, target: ['settings', 'edit'] },
  { method: 'PUT', url: `/api/inbox/queues/${id}/business-hours`, payload: { windows: [{ weekday: 1, opensAt: '08:00', closesAt: '18:00' }] }, target: ['settings', 'edit'] },
  { method: 'POST', url: `/api/inbox/queues/${id}/holidays`, payload: { holidayDate: '2026-12-25', name: 'Natal' }, target: ['settings', 'edit'] },
  { method: 'PATCH', url: `/api/inbox/holidays/${id}`, payload: { holidayDate: '2026-12-25', name: 'Natal' }, target: ['settings', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/holidays/${id}`, target: ['settings', 'edit'] },
  // Ferramentas de trabalho do atendimento.
  { method: 'POST', url: '/api/inbox/labels', payload: { name: 'VIP', color: '#112233' }, target: ['inbox', 'create'] },
  { method: 'PATCH', url: `/api/inbox/labels/${id}`, payload: { name: 'VIP 2', color: '#112233' }, target: ['inbox', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/labels/${id}`, target: ['inbox', 'delete'] },
  { method: 'POST', url: '/api/inbox/macros', payload: { title: 'Saudação', body: 'Olá!' }, target: ['inbox', 'create'] },
  { method: 'PATCH', url: `/api/inbox/macros/${id}`, payload: { title: 'Saudação 2', body: 'Olá!' }, target: ['inbox', 'edit'] },
  { method: 'DELETE', url: `/api/inbox/macros/${id}`, target: ['inbox', 'delete'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/intelligence`, payload: { text: 'Cliente pediu orçamento.' }, target: ['inbox', 'view'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/surveys`, payload: { kind: 'csat', score: 5 }, target: ['inbox', 'edit'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/number-changed`, target: ['inbox', 'edit'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/number-changed/undo`, target: ['inbox', 'edit'] },
  { method: 'GET', url: '/api/inbox/number-changes', target: ['inbox', 'approve'] },
  { method: 'POST', url: '/api/inbox/conversations', payload: { queueId: id, customerName: 'Cliente', channel: 'web_chat' }, target: ['inbox', 'create'] },
  { method: 'PATCH', url: `/api/inbox/conversations/${id}`, payload: { expectedVersion: 1, status: 'pending' }, target: ['inbox', 'edit'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/messages/${other}/resend`, target: ['inbox', 'create'] },
  { method: 'POST', url: `/api/inbox/conversations/${id}/messages`, payload: { body: 'Nota interna', direction: 'internal' }, target: ['inbox', 'create'] },
];

const posRoutes: Route[] = [
  { method: 'GET', url: '/api/pos/register/current', target: ['pos', 'view'] },
  { method: 'GET', url: '/api/pos/integration-outbox/status', target: ['pos', 'view'], companyWide: true },
  // F5-L1: a escrita antiga do caixa saiu (410 com o caminho /api/pos/v2/*, depois do perfil, sem serviço).
  { method: 'POST', url: '/api/pos/registers/open', payload: { operator: 'Caixa', initialAmount: 0 }, target: ['pos', 'create'], moved: true },
  { method: 'POST', url: `/api/pos/registers/${id}/close`, payload: { informedAmount: 0 }, target: ['pos', 'edit'], moved: true },
  // FIX-F5-O0 (ADR-0008 §2.2): reabrir = pos.approve; cancelar venda = pos.delete (eram pos.edit).
  { method: 'POST', url: `/api/pos/registers/${id}/reopen`, payload: {}, target: ['pos', 'approve'], moved: true },
  { method: 'POST', url: '/api/pos/sales/finalize', payload: { items: [item], payments: [{ method: 'dinheiro', amount: 10 }], discount: 0, subtotal: 10, total: 10 }, target: ['pos', 'create'], moved: true },
  { method: 'POST', url: `/api/pos/sales/${id}/cancel`, payload: { reason: 'Erro de digitação', operator: 'Caixa' }, target: ['pos', 'delete'], moved: true },
  { method: 'POST', url: '/api/pos/cash-movements', payload: { type: 'sangria', amount: 5, operator: 'Caixa' }, target: ['pos', 'create'], moved: true },
  { method: 'POST', url: '/api/pos/advanced/suspended', payload: { operator: 'Caixa', items: [item], idempotencyKey: 'suspensa-0001' }, target: ['pos', 'create'] },
  { method: 'POST', url: `/api/pos/advanced/suspended/${id}/resume`, target: ['pos', 'edit'] },
  { method: 'DELETE', url: `/api/pos/advanced/suspended/${id}`, target: ['pos', 'delete'] },
  { method: 'POST', url: '/api/pos/advanced/quotes', payload: { validUntil: '2026-12-31', items: [item], total: 10, idempotencyKey: 'orcamento-0001' }, target: ['sales', 'create'] },
  { method: 'PATCH', url: `/api/pos/advanced/quotes/${id}`, payload: { status: 'cancelado' }, target: ['sales', 'edit'] },
  { method: 'DELETE', url: `/api/pos/advanced/quotes/${id}`, target: ['sales', 'delete'] },
  { method: 'POST', url: '/api/pos/advanced/returns', payload: { saleId: id, operator: 'Caixa', refundMethod: 'dinheiro', reason: 'defeito', idempotencyKey: 'devolucao-0001' }, target: ['pos', 'create'] },
  // F2-I3: regra e pagamento de comissão antigos saíram (410 para qualquer perfil, legacy-resources-moved.test.ts).
  { method: 'POST', url: '/api/pos/advanced/commissions', payload: { saleId: id, idempotencyKey: 'comissao-0001' }, target: ['pos', 'create'] },
  { method: 'POST', url: '/api/pos/advanced/operators', payload: { name: 'Ana', pin: '1234', role: 'operador' }, target: ['pos', 'create'] },
  { method: 'POST', url: '/api/pos/advanced/operators/verify', payload: { pin: '1234' }, target: ['pos', 'view'] },
  { method: 'DELETE', url: `/api/pos/advanced/operators/${id}`, target: ['pos', 'delete'] },
  { method: 'POST', url: '/api/pos/advanced/audit', payload: { operator: 'Caixa', action: 'sangria' }, target: ['pos', 'create'] },
];

const documentRoutes: Route[] = [
  { method: 'GET', url: '/api/storage/documents', target: ['documents', 'view'] },
  { method: 'POST', url: '/api/documents/uploads', payload: { filename: 'contrato.pdf', mimeType: 'application/pdf', sizeBytes: 10, sha256: 'a'.repeat(64) }, target: ['documents', 'create'] },
  { method: 'POST', url: `/api/documents/uploads/${id}/complete`, target: ['documents', 'create'] },
  { method: 'POST', url: `/api/documents/uploads/${id}/content`, payload: { contentBase64: 'QUJDRA==' }, target: ['documents', 'create'] },
  { method: 'POST', url: `/api/documents/${id}/download-url`, payload: {}, target: ['documents', 'view'], rbacRead: true },
  { method: 'DELETE', url: `/api/documents/${id}/file`, target: ['documents', 'delete'] },
  { method: 'POST', url: `/api/documents/${id}/share`, payload: { expiresInSeconds: 3_600 }, target: ['documents', 'edit'] },
  { method: 'DELETE', url: `/api/documents/shares/${id}`, target: ['documents', 'edit'] },
];

const fiscalReadRoutes: Route[] = [
  { method: 'GET', url: '/api/fiscal/readiness', target: ['fiscal', 'view'] },
  { method: 'GET', url: '/api/fiscal/documents', target: ['fiscal', 'view'] },
  { method: 'GET', url: `/api/fiscal/documents/${id}`, target: ['fiscal', 'view'] },
  { method: 'GET', url: `/api/fiscal/documents/${id}/artifacts/danfe`, target: ['fiscal', 'view'] },
];

const fiscalWriteRoutes: Route[] = [
  { method: 'POST', url: '/api/fiscal/documents', payload: { type: 'nfe', reference: 'REF0001', payload: { natureza_operacao: 'Venda' } }, target: ['fiscal', 'create'], moved: true },
  { method: 'POST', url: '/api/fiscal/imports/received-nfe', payload: { accessKey: '3'.repeat(44) }, target: ['fiscal', 'create'], ownerRole: true },
  // FIX-O16 (I-2): reconsultar e conciliar pela rota antiga saíram (410 depois do perfil, sem serviço nem Focus).
  { method: 'POST', url: '/api/fiscal/documents/reconcile', payload: {}, target: ['fiscal', 'edit'], moved: true },
  { method: 'POST', url: `/api/fiscal/documents/${id}/refresh`, payload: {}, target: ['fiscal', 'edit'], moved: true },
  { method: 'POST', url: `/api/fiscal/documents/${id}/cancel`, payload: { justification: 'Cancelamento de teste da FIX15' }, target: ['fiscal', 'delete'], moved: true },
  { method: 'POST', url: '/api/fiscal/certificate', payload: { filename: 'empresa.pfx', certificateBase64, password: 'senha-de-teste' }, target: ['settings', 'edit'], moved: true },
];

const whatsappRoutes: Route[] = [
  { method: 'POST', url: '/api/whatsapp/test-message', payload: { to: '+5511999990000', text: 'Teste' }, target: ['inbox', 'create'] },
  { method: 'PUT', url: '/api/whatsapp/channel-preference', payload: { provider: 'evolution' }, target: ['settings', 'edit'] },
];

const groups: Array<[string, Route[]]> = [
  ['estoque', inventoryRoutes],
  ['atendimento (inbox)', inboxRoutes],
  ['PDV', posRoutes],
  ['documentos', documentRoutes],
  ['notas fiscais (leitura)', fiscalReadRoutes],
  ['notas fiscais (gravação)', fiscalWriteRoutes],
  ['WhatsApp (envio e canal)', whatsappRoutes],
];

/** Somente leitura em gravação: o RBAC grosso (sem workspace:data:write) ou o perfil negam. */
const READ_ONLY_DENIALS = new Set(['AUTH_PERMISSION_DENIED', 'ACCESS_ACTION_DENIED']);
const OWNER_ROLE_MEMBERS = new Set<Member>(['dono-1']);

describe('F1-FIX13: rotas de negócio decidem pelo perfil de acesso no servidor', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  describe.each(groups)('%s', (_name, routes) => {
    it.each(memberIds)('%s: 403 ACCESS_ACTION_DENIED sem chamar serviço onde o perfil não tem a ação; chega ao serviço onde tem', async (member) => {
      const context = await appWithMembers();
      try {
        const problems: string[] = [];
        for (const route of routes) {
          const before = context.serviceCalls();
          const response = await send(context.app, member, route);
          const calls = context.serviceCalls() - before;
          const code = errorCode(response.body);
          const isWrite = route.method !== 'GET' && route.rbacRead !== true;
          const label = `${route.method} ${route.url} → ${response.statusCode} ${code ?? ''} (serviço chamado ${calls}x)`;
          if (member === 'leitura-1' && isWrite) {
            if (response.statusCode !== 403 || !READ_ONLY_DENIALS.has(code ?? '') || calls > 0) problems.push(`${label} (esperado 403 do RBAC ou do perfil, sem serviço)`);
            continue;
          }
          if (!presetAllows(member, ...route.target)) {
            if (response.statusCode !== 403 || code !== 'ACCESS_ACTION_DENIED' || calls > 0) problems.push(`${label} (esperado 403 ACCESS_ACTION_DENIED, sem serviço)`);
            continue;
          }
          if (route.companyWide && presetOwnOnly(member, ...route.target)) {
            if (response.statusCode !== 403 || code !== 'ACCESS_OWN_ONLY' || calls > 0) problems.push(`${label} (esperado 403 ACCESS_OWN_ONLY, sem serviço)`);
            continue;
          }
          if (route.moved) {
            // F4-L1: passou do perfil → 410 com o caminho novo; nada chega ao serviço nem à Focus.
            if (response.statusCode !== 410 || code !== 'RESOURCE_MOVED' || calls > 0) problems.push(`${label} (esperado 410 RESOURCE_MOVED, sem serviço)`);
            continue;
          }
          if (route.ownerRole && !OWNER_ROLE_MEMBERS.has(member)) {
            // Passou do perfil; a gravação fiscal exige também dono/administrador (papel).
            if (response.statusCode !== 403 || code !== 'INTEGRATION_MANAGEMENT_FORBIDDEN' || calls > 0) problems.push(`${label} (esperado 403 INTEGRATION_MANAGEMENT_FORBIDDEN, sem serviço)`);
            continue;
          }
          // Permitido: tem de chegar ao serviço. 401, 403, 404 de rota e 5xx reprovam.
          if (calls === 0 || response.statusCode === 401 || response.statusCode === 403 || response.statusCode >= 500) {
            problems.push(`${label} (esperado chegar ao serviço)`);
          }
        }
        expect(problems.join('\n')).toBe('');
        // Negado não grava nada: nem movimento de estoque, nem caixa/venda, nem registro do PDV
        // (o vendedor grava orçamento: `sales.create`).
        if (!presetAllows(member, 'pos', 'create')) {
          expect(context.pos.openRegister).not.toHaveBeenCalled();
          expect(context.pos.finalizeSale).not.toHaveBeenCalled();
          expect(context.pos.createCashMovement).not.toHaveBeenCalled();
          if (!presetAllows(member, 'sales', 'create')) expect(context.records.create).not.toHaveBeenCalled();
        }
        if (!presetAllows(member, 'pos', 'delete') && !presetAllows(member, 'sales', 'delete')) expect(context.records.delete).not.toHaveBeenCalled();
        // Nenhum perfil chega à Focus NFe por estas rotas (FIX-O16: reconsultar e conciliar também saíram).
        for (const spy of context.fiscal) expect(spy.mock.calls).toHaveLength(0);
        if (!presetAllows(member, 'inventory', 'create')) expect(context.inventory.recordManualMovement).not.toHaveBeenCalled();
        if (!presetAllows(member, 'inventory', 'view')) expect(context.inventory.listMovements).not.toHaveBeenCalled();
      } finally {
        await context.close();
        vi.restoreAllMocks();
      }
    });
  });

  it('etiqueta e resposta pronta servem à empresa: "só os seus" usa todas, muda e apaga as que criou; o dono muda e apaga qualquer uma; pedido sem nada para mudar é 400', async () => {
    const context = await appWithMembers();
    try {
      const grants = [{ resource: 'inbox' as const, actions: ['view', 'create', 'edit', 'delete'] as AccessAction[], ownOnly: true }];
      const real = context.app.access.forRequest.bind(context.app.access);
      vi.spyOn(context.app.access, 'forRequest').mockImplementation(async (request) => request.actor?.id === 'dono-1' ? real(request)
        : { profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
      const answer = async (actor: Member, method: Route['method'], url: string, payload?: Record<string, unknown>) => {
        const response = await send(context.app, actor, { method, url, ...(payload ? { payload } : {}) });
        return { status: response.statusCode, code: errorCode(response.body), id: method === 'POST' ? (JSON.parse(response.body) as { data: { id: string } }).data.id : '' };
      };
      for (const [name, created, changed] of [['labels', { name: 'Etiqueta', color: '#00aa88' }, { name: 'Outro nome' }], ['macros', { title: 'Resposta', body: 'Olá' }, { title: 'Outro título' }]] as const) {
        const make = async (actor: Member) => (await answer(actor, 'POST', `/api/inbox/${name}`, { ...created, ...('name' in created ? { name: `${created.name} ${randomUUID()}` } : {}) })).id;
        const [company, own, other] = [await make('dono-1'), await make('vendedor-1'), await make('vendedor-1')];
        const seen = await send(context.app, 'vendedor-1', { method: 'GET', url: `/api/inbox/${name}` });
        expect((JSON.parse(seen.body) as { data: Array<{ id: string }> }).data.map((item) => item.id).sort(), name).toEqual([company, own, other].sort());
        for (const target of [company, randomUUID()]) {
          expect(await answer('vendedor-1', 'PATCH', `/api/inbox/${name}/${target}`, changed), name).toMatchObject({ status: 403, code: 'ACCESS_OWN_ONLY' });
          expect(await answer('vendedor-1', 'DELETE', `/api/inbox/${name}/${target}`), name).toMatchObject({ status: 403, code: 'ACCESS_OWN_ONLY' });
        }
        expect((await answer('vendedor-1', 'PATCH', `/api/inbox/${name}/${own}`, changed)).status, name).toBe(200);
        expect((await answer('vendedor-1', 'DELETE', `/api/inbox/${name}/${own}`)).status, name).toBeLessThan(300);
        for (const target of [company, other]) expect((await answer('dono-1', 'DELETE', `/api/inbox/${name}/${target}`)).status, name).toBeLessThan(300);
        expect((JSON.parse((await send(context.app, 'dono-1', { method: 'GET', url: `/api/inbox/${name}` })).body) as { data: unknown[] }).data, name).toEqual([]);
      }
      for (const name of ['labels', 'macros', 'holidays']) expect((await answer('dono-1', 'PATCH', `/api/inbox/${name}/${id}`, {})).status, name).toBe(400);
    } finally {
      await context.close();
      vi.restoreAllMocks();
    }
  });

  it('agente com "só os seus": o de outra pessoa responde igual ao inexistente em testar, ferramentas, limites e execução; o próprio segue', async () => {
    const context = await appWithMembers();
    try {
      const grants = (['sofia', 'tasks'] as const).map((resource) => ({ resource, actions: ['view', 'create', 'edit'] as AccessAction[], ownOnly: true }));
      vi.spyOn(context.app.access, 'forRequest').mockResolvedValue({ profileId: 'custom', profileName: 'Personalizado', isOwner: false, grants, scopes: { bankAccountIds: 'all', costCenterIds: 'all' } });
      const [other, own, missing] = ['6b1f0a52-3c0e-4c58-9d53-0a4f5f1f7a01', '6b1f0a52-3c0e-4c58-9d53-0a4f5f1f7a02', '6b1f0a52-3c0e-4c58-9d53-0a4f5f1f7a03'];
      vi.spyOn(context.app.workspaceRecords, 'get').mockImplementation(async (input) => input.id === missing ? undefined
        : { id: input.id, name: 'Agente', ownerId: input.id === own ? 'vendedor-1' : 'outra-pessoa' } as never);
      const reached = [vi.spyOn(context.app.agentExecutions, 'execute'), vi.spyOn(context.app.agentTools, 'request'), vi.spyOn(context.app.agentTools, 'listForAgent'), vi.spyOn(context.app.agentTools, 'limits')].map((spy) => spy.mockResolvedValue({} as never));
      const routes = (agent: string): Array<Pick<Route, 'method' | 'url' | 'payload'>> => [
        { method: 'POST', url: `/api/agents/${agent}/test`, payload: { message: 'Olá' } },
        { method: 'POST', url: `/api/agents/${agent}/tools/tasks.create/execute`, payload: { payload: { title: 'Ligar' }, idempotencyKey: 'chave-do-agente-1' } },
        { method: 'GET', url: `/api/agents/${agent}/tools` }, { method: 'GET', url: `/api/agent-tool-limits?agentId=${agent}` },
      ];
      for (const agent of [other!, missing!]) for (const route of routes(agent)) {
        const response = await send(context.app, 'vendedor-1', route);
        expect([response.statusCode, errorCode(response.body)], `${route.method} ${route.url}`).toEqual([404, 'AGENT_NOT_FOUND']);
      }
      for (const spy of reached) expect(spy).not.toHaveBeenCalled();
      for (const route of routes(own!)) expect((await send(context.app, 'vendedor-1', route)).statusCode, `${route.method} ${route.url}`).toBe(200);
      for (const spy of reached) expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      await context.close();
      vi.restoreAllMocks();
    }
  });

  it('o dono importa (chega ao serviço); emitir, cancelar, certificado (F4-L1), reconsultar e conciliar (FIX-O16) antigos → 410', async () => {
    const context = await appWithMembers();
    try {
      for (const route of fiscalWriteRoutes) {
        const before = context.serviceCalls();
        const response = await send(context.app, 'dono-1', route);
        expect(response.statusCode, `${route.method} ${route.url}: ${response.body}`).not.toBe(403);
        if (route.moved) {
          expect(response.statusCode, `${route.method} ${route.url}`).toBe(410);
          expect(context.serviceCalls(), `${route.method} ${route.url}`).toBe(before);
        } else {
          expect(context.serviceCalls(), `${route.method} ${route.url}`).toBeGreaterThan(before);
        }
      }
      for (const spy of context.fiscal) expect(spy.mock.calls).toHaveLength(0);
    } finally {
      await context.close();
      vi.restoreAllMocks();
    }
  });

  it('ordem: com os módulos desligados e sem licença, quem não tem a ação recebe 403 do perfil (não do módulo nem da licença)', async () => {
    const moduleAccess = new InMemoryWorkspaceModuleAccessService();
    for (const moduleId of ['inventory', 'pos', 'fiscal', 'documents', 'inbox']) moduleAccess.disable({ tenantId: tenant, companyId: company }, moduleId);
    // Sem assinatura nenhuma: licença ausente.
    const context = await appWithMembers({ billing: cobrancaComPlanoPara('business', []), moduleAccess });
    try {
      const problems: string[] = [];
      const gate: string[] = [];
      for (const [name, routes] of groups) {
        for (const route of routes) {
          // Contador não tem estoque, atendimento, PDV, documentos nem gravação de notas.
          if (!presetAllows('contador-1', ...route.target)) {
            const before = context.serviceCalls();
            const denied = await send(context.app, 'contador-1', route);
            const code = errorCode(denied.body);
            if (denied.statusCode !== 403 || code !== 'ACCESS_ACTION_DENIED' || context.serviceCalls() > before) {
              problems.push(`${name}: ${route.method} ${route.url} → ${denied.statusCode} ${code ?? ''}`);
            }
          }
          // Controle: para quem TEM a ação, o módulo desligado ou a licença barram de fato aqui.
          const allowed = await send(context.app, 'dono-1', route);
          const allowedCode = errorCode(allowed.body) ?? '';
          if (/MODULE|LICENSE|PLAN|SUBSCRIPTION|BILLING|ENTITLEMENT/u.test(allowedCode)) gate.push(name);
        }
      }
      expect(problems.join('\n')).toBe('');
      // Nos grupos que conferem módulo/licença, o desligamento barra o dono em ao menos uma rota:
      // a ordem acima foi provada com o módulo e a licença valendo. F1-FIX16: o PDV também confere
      // módulo e licença em todas as rotas (pos-module-license-fix16.test.ts).
      for (const name of ['estoque', 'atendimento (inbox)', 'PDV', 'notas fiscais (leitura)', 'notas fiscais (gravação)']) expect(gate, name).toContain(name);
    } finally {
      await context.close();
      vi.restoreAllMocks();
    }
  });

  it('estoque: quem pode ver recebe a lista (200); F5-L1: o movimento pela rota antiga → 410 com o caminho novo, sem serviço', async () => {
    const context = await appWithMembers();
    try {
      for (const member of ['dono-1', 'admin-1', 'leitura-1'] as const) {
        const list = await send(context.app, member, { method: 'GET', url: '/api/inventory/movements' });
        expect(list.statusCode, `${member}: ${list.body}`).toBe(200);
      }
      const created = await send(context.app, 'admin-1', inventoryRoutes[1]!);
      expect(created.statusCode, created.body).toBe(410);
      expect(created.json().error).toMatchObject({ code: 'RESOURCE_MOVED', details: { next: '/api/inventory/v2/movements' } });
      expect(context.inventory.recordManualMovement).not.toHaveBeenCalled();
    } finally {
      await context.close();
    }
  });

  it('atendimento: vendedor e atendente leem conversas (200); financeiro e contador não (403)', async () => {
    const context = await appWithMembers();
    try {
      const queue = await send(context.app, 'admin-1', {
        method: 'POST', url: '/api/inbox/queues',
        payload: { name: 'Atendimento', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'America/Sao_Paulo' },
      });
      expect(queue.statusCode, queue.body).toBe(200);
      const created = await send(context.app, 'atendente-1', {
        method: 'POST', url: '/api/inbox/conversations',
        payload: { queueId: queue.json().data.id, customerName: 'Cliente FIX13', channel: 'web_chat' },
      });
      expect(created.statusCode, created.body).toBe(200);
      for (const member of ['dono-1', 'admin-1', 'vendedor-1', 'atendente-1', 'leitura-1'] as const) {
        const list = await send(context.app, member, { method: 'GET', url: '/api/inbox/conversations' });
        expect(list.statusCode, `${member}: ${list.body}`).toBe(200);
        expect(list.json().data.map((item: { customerName: string }) => item.customerName)).toEqual(['Cliente FIX13']);
      }
      for (const member of ['financeiro-1', 'contador-1'] as const) {
        const list = await send(context.app, member, { method: 'GET', url: '/api/inbox/conversations' });
        expect(list.statusCode).toBe(403);
        expect(list.json().error.code).toBe('ACCESS_ACTION_DENIED');
        expect(JSON.stringify(list.json())).not.toContain('Cliente FIX13');
      }
      // Vendedor cria conversa, mas não altera (sem `edit`); atendente altera.
      const conversationId = created.json().data.id as string;
      const vendedorPatch = await send(context.app, 'vendedor-1', { method: 'PATCH', url: `/api/inbox/conversations/${conversationId}`, payload: { expectedVersion: 1, status: 'pending' } });
      expect(vendedorPatch.statusCode).toBe(403);
      const atendentePatch = await send(context.app, 'atendente-1', { method: 'PATCH', url: `/api/inbox/conversations/${conversationId}`, payload: { expectedVersion: 1, status: 'pending' } });
      expect(atendentePatch.statusCode, atendentePatch.body).toBe(200);
      // Atendente não mexe na estrutura do atendimento (fila): é configuração da empresa.
      const atendenteQueue = await send(context.app, 'atendente-1', {
        method: 'POST', url: '/api/inbox/queues',
        payload: { name: 'Fila do atendente', routingMode: 'manual', maxConcurrentPerAgent: 5, timezone: 'America/Sao_Paulo' },
      });
      expect(atendenteQueue.statusCode).toBe(403);
      expect((await send(context.app, 'admin-1', { method: 'GET', url: '/api/inbox/queues' })).json().data).toHaveLength(1);
    } finally {
      await context.close();
    }
  });
});
