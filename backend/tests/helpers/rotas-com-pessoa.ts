import { randomUUID } from 'node:crypto';

import type { SeedRow } from './semeador-do-esquema.js';

/**
 * Toda entrada que escolhe uma pessoa do cadastro. `PERSON_DOORS` é provada no Postgres real (seg-rotas-com-registro.integration);
 * `PERSON_FILES` confere que nenhum arquivo de rota recebe pessoa sem estar aqui, com a porta provada ou com o motivo.
 */
export interface PersonDoor {
  route: string;
  /** Registro de quem pede, para as portas que alteram. `person` é a coluna que guarda a pessoa já escolhida, quando o registro já tem uma. */
  record?: { table: string; person?: string; values?: SeedRow };
  /** Na ordem escrita: a função recebe os já criados. */
  refs?: Readonly<Record<string, readonly [table: string, values?: SeedRow | ((refs: Readonly<Record<string, string>>) => SeedRow)]>>;
  body?: (person: string, refs: Readonly<Record<string, string>>) => unknown;
  query?: (person: string, refs: Readonly<Record<string, string>>) => string;
}

const key = () => `chave-sintetica-${randomUUID()}`;
const REVENUE = { kind: 'receita', dre_group: 'receita_bruta', active: true };
const dce = (person: string, refs: Readonly<Record<string, string>>, sender: string | null = null) => ({
  establishmentId: refs.establishment, emitterRole: sender ? 'transportadora' : 'proprio', senderPartyId: sender, recipientPartyId: person, factDate: '2027-02-15',
  items: [{ description: 'Bem sintético', quantityDec: '1', unitValueCents: 100 }], transport: { mode: 'correios' },
});

const plate = () => `SIM${Math.floor(Math.random() * 10)}A${String(Math.floor(Math.random() * 100)).padStart(2, '0')}`;
const THIRD_PARTY = { ownership: 'terceiro', owner_rntrc: '12345678', owner_type: 'outros' };
const TRACTOR = { kind: 'tracao', wheel_type: '01', active: true };
const LINE = () => ({ productId: randomUUID(), qtyMilli: 1_000, unitPriceCents: 100 });

export const PERSON_DOORS: readonly PersonDoor[] = [
  { route: 'POST /api/sales/documents', body: (partyId) => ({ kind: 'orcamento', idempotencyKey: key(), partyId, items: [{ itemId: randomUUID(), quantity: '1' }] }) },
  { route: 'PATCH /api/sales/documents/:id', record: { table: 'sales_documents', person: 'party_id', values: { kind: 'orcamento', status: 'rascunho' } }, body: (partyId) => ({ partyId }) },
  { route: 'POST /api/sales/contracts', body: (partyId) => ({ idempotencyKey: key(), partyId, items: [{ itemId: randomUUID(), quantity: '1' }], billing: { frequency: 'mensal', startDate: '2027-02-15' } }) },
  { route: 'PATCH /api/sales/contracts/:id', record: { table: 'sales_contracts', person: 'party_id', values: { status: 'rascunho' } }, body: (partyId) => ({ partyId }) },
  { route: 'POST /api/crm/opportunities', refs: { stage: ['crm_stages', { kind: 'aberta' }] }, body: (partyId, refs) => ({ title: 'Oportunidade sintética', stageId: refs.stage, partyId }) },
  { route: 'PATCH /api/crm/opportunities/:id', record: { table: 'crm_opportunities', person: 'party_id', values: { status: 'aberta' } }, body: (partyId) => ({ partyId }) },
  { route: 'POST /api/service-orders', body: (customerPartyId) => ({ idempotencyKey: key(), customerPartyId, reportedIssue: 'Defeito sintético' }) },
  { route: 'PATCH /api/service-orders/:id', record: { table: 'service_orders', person: 'customer_party_id', values: { status: 'aberta' } }, body: (customerPartyId) => ({ expectedVersion: 1, customerPartyId }) },
  { route: 'POST /api/appointments', body: (customerPartyId, refs) => ({ idempotencyKey: key(), professionalMemberId: refs.member, customerPartyId, startsAt: '2027-02-15T15:00:00.000Z', durationMin: 30, type: 'visita', title: 'Visita sintética', allowOutsideHours: true }) },
  { route: 'POST /api/finance/documents', refs: { category: ['fin_categories', REVENUE] }, body: (partyId, refs) => ({
    idempotencyKey: key(), direction: 'receber', partyId, description: 'Título sintético', competenceDate: '2027-02-15', allocations: [{ categoryId: refs.category, amountCents: 100 }], installments: [{ dueDate: '2027-02-15', amountCents: 100 }] }) },
  { route: 'POST /api/finance/recurrences', refs: { category: ['fin_categories', REVENUE] }, body: (partyId, refs) => ({
    idempotencyKey: key(), direction: 'receber', partyId, description: 'Recorrência sintética', frequency: 'mensal', dayOfMonth: 15, startDate: '2027-02-15', end: { mode: 'sem_fim' }, template: { allocations: [{ categoryId: refs.category, amountCents: 100 }] } }) },
  { route: 'PATCH /api/finance/recurrences/:id', record: { table: 'fin_recurrences', person: 'party_id', values: { direction: 'receber' } }, body: (partyId) => ({ partyId }) },
  { route: 'POST /api/finance/reconciliation/create-title', body: (partyId) => ({ idempotencyKey: key(), transactionId: randomUUID(), categoryId: randomUUID(), description: 'Título sintético', partyId }) },
  { route: 'POST /api/finance/reconciliation-rules', refs: { category: ['fin_categories', REVENUE] }, body: (partyId, refs) => ({ idempotencyKey: key(), matchText: `texto ${randomUUID()}`, direction: 'receber', categoryId: refs.category, partyId }) },
  { route: 'PATCH /api/finance/reconciliation-rules/:id', record: { table: 'fin_reconciliation_rules', person: 'party_id', values: { direction: 'receber', active: true } }, body: (partyId) => ({ partyId }) },
  { route: 'POST /api/fiscal/v2/documents', refs: { establishment: ['company_establishments'] }, body: (recipientPartyId, refs) => ({
    idempotencyKey: key(), previewHash: 'a'.repeat(64), type: 'nfe', establishmentId: refs.establishment, manualOperationId: randomUUID(),
    manual: { factDate: '2027-02-15', recipientPartyId, items: [{ itemId: '1', description: 'Item sintético', quantity: '1', unitPriceCents: 100, productId: null }] } }) },
  { route: 'POST /api/fiscal/v2/dce/declarations', refs: { establishment: ['company_establishments'] }, body: (person, refs) => dce(person, refs) },
  { route: 'PUT /api/fiscal/v2/dce/declarations/:id', record: { table: 'fiscal_content_declarations', person: 'recipient_party_id' }, refs: { establishment: ['company_establishments'] }, body: (person, refs) => dce(person, refs) },
  { route: 'POST /api/purchases/orders', body: (supplierPartyId) => ({ idempotencyKey: key(), supplierPartyId, locationId: randomUUID(), lines: [LINE()] }) },
  { route: 'PATCH /api/purchases/orders/:id', record: { table: 'purchase_orders', person: 'supplier_party_id', values: { status: 'rascunho' } },
    body: (supplierPartyId) => ({ expectedVersion: 1, supplierPartyId, lines: [LINE()] }) },
  { route: 'POST /api/purchases/quotations', body: (person) => ({ idempotencyKey: key(), items: [{ productId: randomUUID(), qtyMilli: 1_000 }], supplierPartyIds: [person], dueOn: '2027-12-31' }) },
  { route: 'POST /api/purchases/receipts', body: (supplierPartyId) => ({ idempotencyKey: key(), purchaseOrderId: null, supplierPartyId, locationId: randomUUID() }) },
  { route: 'POST /api/finance/dda/:id/launch', record: { table: 'fin_dda_boletos', values: { status: 'novo', linha_valida: true, beneficiary_document: '' } }, body: (partyId) => ({ categoryId: randomUUID(), partyId }) },
  { route: 'PATCH /api/inventory/v2/lots/:id', record: { table: 'inventory_lots', person: 'supplier_party_id' }, body: (supplierPartyId) => ({ supplierPartyId }) },
  { route: 'POST /api/fiscal/v2/fleet/vehicles', refs: { establishment: ['company_establishments'] }, body: (ownerPartyId, refs) => ({
    idempotencyKey: key(), establishmentId: refs.establishment, kind: 'tracao', plate: plate(), tareKg: 8_000, bodyType: '02', wheelType: '01', ownership: 'terceiro', ownerPartyId, ownerRntrc: '12345678', ownerType: 'outros' }) },
  { route: 'PATCH /api/fiscal/v2/fleet/vehicles/:id', record: { table: 'transport_vehicles', person: 'owner_party_id', values: { ...TRACTOR, ...THIRD_PARTY } }, body: (ownerPartyId) => ({ idempotencyKey: key(), expectedRowVersion: 1, ownerPartyId }) },
  { route: 'POST /api/fiscal/v2/transport-services', refs: { establishment: ['company_establishments'] }, body: (partyId, refs) => ({
    idempotencyKey: key(), establishmentId: refs.establishment, kind: 'pessoas_valores', cfop: '6353', modal: 'rodoviario', serviceType: 'normal', osService: 'transporte_pessoas', serviceDescription: 'Fretamento sintético',
    startUf: 'GO', startCityIbge: '5208707', endUf: 'DF', endCityIbge: '5300108', taker: 'outro', parties: [{ partyId, role: 'tomador_outro' }], serviceValueCents: 100, receivableCents: 100, cargo: null, transportedKeys: [], factDate: '2027-02-15' }) },
  { route: 'POST /api/fiscal/v2/manifests', refs: { establishment: ['company_establishments'], vehicle: ['transport_vehicles', (refs) => ({ ...TRACTOR, establishment_id: refs.establishment, ownership: 'proprio', owner_party_id: null, owner_rntrc: null, owner_type: null })], driver: ['transport_drivers', { active: true }] }, body: (person, refs) => ({
    idempotencyKey: key(), establishmentId: refs.establishment, emitterType: 'carga_propria', laterLoading: true, startUf: 'GO', endUf: 'GO', loadingCities: ['5208707'], unloading: [{ cityIbge: '5208707', cteKeys: [], nfeKeys: [] }],
    vehicleId: refs.vehicle, driverIds: [refs.driver], contractorPartyIds: [person], cargo: { valueCents: 100, quantityDec: '1', unit: 'KG' }, factDate: '2027-02-15' }) },
  // O caixa grava "Consumidor final" quando não acha a pessoa: a resposta diz qual cliente ficou.
  { route: 'POST /api/pos/advanced/quotes', refs: { item: ['catalog_items'] }, body: (clientId, refs) => ({ validUntil: '2027-12-31', clientId, clientName: 'Cliente digitado', items: [{ productId: refs.item, name: 'Item sintético', quantity: 1, unitPrice: 1 }], total: 1, idempotencyKey: key() }) },
  { route: 'GET /api/pricing/unit-price', refs: { item: ['catalog_items'] }, query: (partyId, refs) => `?itemId=${refs.item}&partyId=${partyId}` },
];

/** Campo de entrada com uma pessoa do cadastro, como os esquemas das rotas escrevem. */
export const PERSON_FIELD = /(?:^|[\s{,])(?:partyId|(?:customer|supplier|recipient|sender|contractor|owner)PartyIds?|customerId|clientId|supplierId):\s*(?:UUID\b|ID\b|z\.)/u;

/** Arquivo de rota que recebe pessoa: onde está a prova, ou por que não escolhe cliente. */
export const PERSON_FILES: Readonly<Record<string, string>> = {
  'plugins/appointments.ts': 'PERSON_DOORS',
  'plugins/finance-recurrences.ts': 'PERSON_DOORS',
  'plugins/fiscal-dce.ts': 'PERSON_DOORS',
  'plugins/fiscal-documents.ts': 'PERSON_DOORS',
  'plugins/service-orders.ts': 'PERSON_DOORS',
  'routes/crm/crm.schemas.ts': 'PERSON_DOORS',
  'routes/finance/reconciliation.schemas.ts': 'PERSON_DOORS',
  'routes/finance/titles.schemas.ts': 'PERSON_DOORS',
  'routes/pricing/pricing.schemas.ts': 'PERSON_DOORS',
  'routes/recurring-contracts/contracts.schemas.ts': 'PERSON_DOORS',
  'routes/sales/sales.schemas.ts': 'PERSON_DOORS',
  'plugins/pos-v2-sales.ts': 'seg-pessoa-escolhida.test.ts (serviço do caixa)',
  'plugins/pos-sync.ts': 'seg-pessoa-escolhida.test.ts (caixa sem internet)',
  'routes/pos/pos-advanced.handlers.ts': 'PERSON_DOORS',
  'routes/pos/pos.schemas.ts': 'caixa antigo: a venda não lê o cadastro',
  'plugins/payments-charges.ts': 'filtro da lista de cobranças, que já segue o dono',
  'plugins/privacy-subjects.ts': 'pedidos do titular são da empresa inteira; a marca não entra nessa área',
  'routes/internal/sofia/internal-sofia.schemas.ts': 'contato do canal, não pessoa do cadastro',
  'workspace-records/workspace-records.validation.ts': 'rótulo do quadro antigo; não lê o cadastro',
  'plugins/banking-dda.ts': 'PERSON_DOORS',
  'plugins/fiscal-fleet.ts': 'PERSON_DOORS',
  'plugins/fiscal-manifests.ts': 'PERSON_DOORS e seg-pessoa-escolhida.test.ts (alteração)',
  'plugins/fiscal-transport.ts': 'PERSON_DOORS e seg-pessoa-escolhida.test.ts (alteração)',
  'plugins/inventory-lots.ts': 'PERSON_DOORS',
  'plugins/purchases-orders.ts': 'PERSON_DOORS',
  'plugins/purchases-quotations.ts': 'PERSON_DOORS',
  'plugins/purchases-receipts.ts': 'PERSON_DOORS',
};
