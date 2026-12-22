import { PurchaseApprovalRuleService } from '../../api/src/purchases/approvals/approval.service.js';
import { PurchaseOrderService } from '../../api/src/purchases/orders/order.service.js';
import { inMemoryPurchaseBackend } from '../../api/src/purchases/purchases.backend.js';
import { PurchaseQuotationService } from '../../api/src/purchases/quotations/quotation.service.js';

import type { AccessAction, EffectiveAccess } from '../../api/src/access-control/access.types.js';
import type { AuditEvent } from '../../api/src/audit-trail/index.js';
import type { PurchaseActorContext, PurchaseOrderInput, PurchaseScope } from '../../api/src/purchases/purchases.types.js';

/**
 * F5-C1: cenário de compras em memória (SINTETICO) para os testes de serviço e de rota: empresa A (com unidade) e B,
 * fornecedores, produtos e depósitos. A prova no Postgres está em `f5-compras.integration.test.ts`.
 */
export const PURCHASE_SCOPE: PurchaseScope = { tenantId: 'tenant_1', companyId: 'company-1' };
export const PURCHASE_OTHER_SCOPE: PurchaseScope = { tenantId: 'tenant_1', companyId: 'company-2' };

export const P = {
  supplierA: 'a0000000-0000-4000-8000-00000000000a',
  supplierB: 'a0000000-0000-4000-8000-00000000000b',
  supplierC: 'a0000000-0000-4000-8000-00000000000c',
  customerOnly: 'a0000000-0000-4000-8000-0000000000c1',
  otherCompanySupplier: 'a0000000-0000-4000-8000-0000000000b2',
  productA: 'b0000000-0000-4000-8000-00000000000a',
  productB: 'b0000000-0000-4000-8000-00000000000b',
  productC: 'b0000000-0000-4000-8000-00000000000c',
  service: 'b0000000-0000-4000-8000-0000000000f1',
  location: 'c0000000-0000-4000-8000-000000000001',
  unitLocation: 'c0000000-0000-4000-8000-000000000002',
  inactiveLocation: 'c0000000-0000-4000-8000-000000000003',
  otherCompanyLocation: 'c0000000-0000-4000-8000-0000000000b1',
  unit: 'd0000000-0000-4000-8000-000000000001',
} as const;

export function accessWith(actions: readonly AccessAction[], options: { ownOnly?: boolean; owner?: boolean; extra?: EffectiveAccess['grants'] } = {}): EffectiveAccess {
  return {
    profileId: `teste:${actions.join('-')}`,
    profileName: 'Perfil de teste SINTETICO',
    isOwner: options.owner === true,
    grants: [{ resource: 'purchases', actions: [...actions], ownOnly: options.ownOnly === true }, ...(options.extra ?? [])],
    scopes: { bankAccountIds: 'all', costCenterIds: 'all' },
  };
}

export const BUYER = accessWith(['view', 'create', 'edit', 'delete']);
export const BUYER_APPROVER = accessWith(['view', 'create', 'edit', 'delete', 'approve']);
export const APPROVER = accessWith(['view', 'approve']);
export const OWN_ONLY_BUYER = accessWith(['view', 'create', 'edit'], { ownOnly: true });

export function purchaseFixture(options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date('2027-03-10T12:00:00.000Z'));
  const backend = inMemoryPurchaseBackend({ now });
  const refs = backend.references;
  refs.addSupplier(PURCHASE_SCOPE, { id: P.supplierA, name: 'Fornecedor A SINTETICO' })
    .addSupplier(PURCHASE_SCOPE, { id: P.supplierB, name: 'Fornecedor B SINTETICO' })
    .addSupplier(PURCHASE_SCOPE, { id: P.supplierC, name: 'Fornecedor C SINTETICO' })
    .addSupplier(PURCHASE_SCOPE, { id: P.customerOnly, name: 'Cliente SINTETICO', isSupplier: false })
    .addSupplier(PURCHASE_OTHER_SCOPE, { id: P.otherCompanySupplier, name: 'Fornecedor da B SINTETICO' })
    .addProduct(PURCHASE_SCOPE, { id: P.productA, name: 'Parafuso SINTETICO', unit: 'UN' })
    .addProduct(PURCHASE_SCOPE, { id: P.productB, name: 'Porca SINTETICO', unit: 'UN' })
    .addProduct(PURCHASE_SCOPE, { id: P.productC, name: 'Arruela SINTETICO', unit: 'CX' })
    .addProduct(PURCHASE_SCOPE, { id: P.service, name: 'Instalação SINTETICO', type: 'servico' })
    .addLocation(PURCHASE_SCOPE, { id: P.location })
    .addLocation(PURCHASE_SCOPE, { id: P.unitLocation, businessUnitId: P.unit })
    .addLocation(PURCHASE_SCOPE, { id: P.inactiveLocation, active: false })
    .addLocation(PURCHASE_OTHER_SCOPE, { id: P.otherCompanyLocation });
  const orders = new PurchaseOrderService({ backend, now });
  const quotations = new PurchaseQuotationService({ backend, orders, now });
  const rules = new PurchaseApprovalRuleService({ backend });
  const events: AuditEvent[] = [];
  const ctx = (actorId: string, access: EffectiveAccess = BUYER_APPROVER, extra: { scope?: PurchaseScope; businessUnitIds?: string[] } = {}): PurchaseActorContext => ({
    scope: extra.scope ?? PURCHASE_SCOPE,
    actorId,
    access,
    businessUnitIds: extra.businessUnitIds ?? [],
    audit: async (event) => { events.push(event); },
  });
  return { backend, orders, quotations, rules, events, ctx, now };
}

/** Pedido do exemplo do plano: 1,500 × R$ 33,33 (= 4999,5 → 5000, par) + 2,000 × R$ 10,00 (2000) + frete 1000 = 8000. */
export function planOrderInput(over: Partial<PurchaseOrderInput> = {}): PurchaseOrderInput {
  return {
    supplierPartyId: P.supplierA,
    locationId: P.location,
    freightCents: 1000,
    lines: [
      { productId: P.productA, qtyMilli: 1500, unitPriceCents: 3333 },
      { productId: P.productB, qtyMilli: 2000, unitPriceCents: 1000 },
    ],
    ...over,
  };
}

let keyCounter = 0;
/** Chave de envio única por chamada (16 a 128 caracteres). */
export function newKey(label = 'pedido'): string {
  keyCounter += 1;
  return `${label}-sintetico-${String(keyCounter).padStart(6, '0')}`;
}
