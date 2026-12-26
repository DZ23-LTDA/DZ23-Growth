/**
 * F4-H1: de onde os leitores de origem leem (venda, pessoa, produto, contrato e ciclos). Porta única, com a versão
 * Postgres e a de memória (testes e app de teste).
 *
 * - Tudo na transação da emissão (a `tx` do leitor): nenhuma conexão a mais do pool enquanto a transação está aberta —
 *   com várias emissões ao mesmo tempo, pedir outra conexão dentro da transação esgotaria o pool.
 * - A venda é lida com trava COMPARTILHADA (`FOR SHARE`) até o fim da transação da emissão: cancelar a venda (que pede
 *   `FOR UPDATE` na mesma linha e o guarda do banco confere a nota viva) espera a emissão terminar e então vê a nota; duas
 *   emissões da mesma venda não se bloqueiam — a segunda esbarra no índice "uma viva por origem" da D4 (409).
 * - Pessoa e produto: só os campos que a nota usa (tipo, nome, documento, IE, IM, e-mail, indicador de contribuinte,
 *   endereço principal completo; tipo, nome, código, unidade, GTIN e códigos fiscais do produto), no escopo da empresa (RLS).
 * - Pessoa apagada ou ANONIMIZADA (LGPD, F2-FIX7) não é devolvida (F4-FIX-DS-C, C-02): documento novo não leva o titular
 *   anonimizado — a nota acusa "cliente fora do cadastro" (`CUSTOMER_FISCAL_DATA_MISSING`) e não sai, como o CT-e
 *   (`transport-service.repository.ts`) e o cadastro (pessoa anonimizada só é lida).
 * - Venda do caixa (F4-FIX-DS-D, item 9): a situação no PDV (`pos_sales`), lida DEPOIS da trava do espelho. Entre o
 *   cancelamento no caixa e o cancelamento do espelho (a sincronização roda depois), a venda cancelada no caixa não emite.
 */

import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';

import { catalogItems } from '../../catalog/catalog.schema.js';
import { saleTaxesKey } from '../../finance/ledger-receivables.adapter.js';
import { posSales } from '../../pos/pos.schema.js';
import { salesDocuments } from '../../sales/sales.schema.js';
import { parties, partyAddresses } from '../../parties/parties.schema.js';
import { DrizzleContractsRepository } from '../../recurring-contracts/contracts.repository.js';
import { DrizzleSalesRepository } from '../../sales/sales.repository.js';
import { partyAddressFiscalRank } from '../party-address-order.js';
import { PostgresPriceCompositionRepository } from '../price-composition/composition.repository.js';

import type { SaleTaxSplit } from '../../../../shared/src/price-tax.js';
import type { SalesDocument } from '../../../../shared/src/sales.js';
import type { CompositionOriginRef } from '../price-composition/composition.repository.js';
import type { CatalogItem, CatalogOrigin } from '../../catalog/catalog.types.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { Party, PartyAddress } from '../../parties/parties.types.js';
import type { ContractBilling, RecurringContract } from '../../recurring-contracts/contracts.types.js';
import type { FiscalScope } from '../issuance/fiscal-document.types.js';

/**
 * O que a nota usa do cadastro do cliente. Os campos opcionais (inscrição municipal, e-mail e o endereço completo) são a
 * identificação que o emissor exige no destinatário (`origin-identification.ts`).
 */
export type OriginParty = Pick<Party, 'id' | 'kind' | 'name' | 'document' | 'stateRegistration' | 'taxpayerIndicator'>
  & Partial<Pick<Party, 'municipalRegistration' | 'email' | 'foreignTaxId' | 'foreignTaxIdAbsenceReason' | 'buyerType'>> & {
    addresses: Array<Pick<PartyAddress, 'kind' | 'state' | 'cityIbge'> & Partial<Pick<PartyAddress, 'street' | 'number' | 'complement' | 'district'
      | 'postalCode' | 'city' | 'country' | 'countryBacen'>> & {
      /** F4 (ONB-T16): nome do país na tabela `pais_bacen` vigente (xPais da NF-e), lido junto do endereço. */
      countryName?: string;
    }>;
  };

/** O que a nota usa do cadastro do produto ou serviço (código, unidade e GTIN: a identificação do item no emissor). */
export type OriginProduct = Pick<CatalogItem, 'id' | 'type' | 'name' | 'fiscal'> & Partial<Pick<CatalogItem, 'sku' | 'unit' | 'gtin'>>;

export interface FiscalOriginSources<Tx = unknown> {
  /** Venda com trava compartilhada até o fim da transação (Postgres); `null` = não existe nesta empresa. */
  sale(tx: Tx, scope: FiscalScope, id: string): Promise<SalesDocument | null>;
  /**
   * F4-FIX-O8 (item 9): `factDate` (AAAA-MM-DD) é a data do fato da operação; a vigência das tabelas lidas junto (nome do
   * país, `pais_bacen`) é a dessa data, nunca o "hoje" do servidor.
   */
  party(tx: Tx, scope: FiscalScope, id: string, factDate: string): Promise<OriginParty | null>;
  product(tx: Tx, scope: FiscalScope, id: string): Promise<OriginProduct | null>;
  /** R27-B6: composição do preço gravada da operação; `null` = nada é cobrado por fora. */
  priceComposition(tx: Tx, scope: FiscalScope, origin: CompositionOriginRef): Promise<SaleTaxSplit | null>;
  /** PEND-146: o título só com o IPI e o ICMS-ST da venda cobrada sem eles; `null` = não há (ou foi cancelado). */
  taxSupplement?(tx: Tx, scope: FiscalScope, saleId: string): Promise<{ dueDate: string; amountCents: number; method: string } | null>;
  contract(tx: Tx, scope: FiscalScope, id: string): Promise<RecurringContract | null>;
  contractBillings(tx: Tx, scope: FiscalScope, contractId: string): Promise<ContractBilling[]>;
  /**
   * Situação da venda no caixa: `cancelada` (cancelada ou apagada no PDV), `concluida` ou `null` (sem registro no caixa).
   * Chamar depois de `sale` (a trava do espelho põe a emissão e o cancelamento no caixa em fila).
   */
  posSaleStatus(tx: Tx, scope: FiscalScope, posSaleId: string): Promise<PosSaleFiscalStatus | null>;
  /** Troco que o caixa devolveu (0 = sem troco). A venda espelhada guarda o dinheiro já sem ele. */
  posSaleChange(tx: Tx, scope: FiscalScope, posSaleId: string): Promise<number>;
}

export type PosSaleFiscalStatus = 'concluida' | 'cancelada';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const present = (value: string | null): string | undefined => (value === null ? undefined : value);
/** Data do fato (AAAA-MM-DD); outra forma não chega ao SQL. */
const FACT_DATE = /^\d{4}-\d{2}-\d{2}$/u;

export function postgresFiscalOriginSources(database: DatabaseService): FiscalOriginSources<DatabaseTransaction> {
  const sales = new DrizzleSalesRepository(database);
  const contracts = new DrizzleContractsRepository(database);
  const compositions = new PostgresPriceCompositionRepository();
  return {
    priceComposition: (tx, scope, origin) => compositions.find(tx, scope, origin),
    async taxSupplement(tx, scope, saleId) {
      const result = await tx.execute(sql`SELECT i.due_date::text AS due_date, i.amount_cents::text AS amount_cents, i.payment_method
        FROM public.fin_documents AS d JOIN public.fin_installments AS i ON i.tenant_id = d.tenant_id AND i.company_id = d.company_id AND i.document_id = d.id
        WHERE d.tenant_id = ${scope.tenantId} AND d.company_id = ${scope.companyId} AND d.idempotency_key = ${saleTaxesKey(saleId)} AND i.status <> 'cancelada'
        ORDER BY i.number LIMIT 1`);
      const row = result.rows[0] as { due_date: string; amount_cents: string; payment_method: string | null } | undefined;
      return row ? { dueDate: row.due_date, amountCents: Number(row.amount_cents), method: row.payment_method ?? 'outro' } : null;
    },
    async sale(tx, scope, id) {
      if (!UUID.test(id)) return null;
      const [held] = await tx.select({ id: salesDocuments.id }).from(salesDocuments)
        .where(and(eq(salesDocuments.tenantId, scope.tenantId), eq(salesDocuments.companyId, scope.companyId), eq(salesDocuments.id, id),
          isNull(salesDocuments.deletedAt)))
        .for('share');
      return held ? sales.get(scope, id, tx) : null;
    },
    async party(tx, scope, id, factDate) {
      if (!FACT_DATE.test(factDate)) throw new TypeError('FISCAL_ORIGIN_FACT_DATE_INVALID');
      if (!UUID.test(id)) return null;
      const [row] = await tx.select({
        id: parties.id, kind: parties.kind, name: parties.name, documentKind: parties.documentKind, documentValue: parties.documentValue,
        stateRegistration: parties.stateRegistration, taxpayerIndicator: parties.taxpayerIndicator, municipalRegistration: parties.municipalRegistration,
        email: parties.email, foreignTaxId: parties.foreignTaxId, foreignTaxIdAbsenceReason: parties.foreignTaxIdAbsenceReason,
        buyerType: parties.buyerType,
      }).from(parties)
        .where(and(eq(parties.tenantId, scope.tenantId), eq(parties.companyId, scope.companyId), eq(parties.id, id), isNull(parties.deletedAt),
          isNull(parties.anonymizedAt)));
      if (!row) return null;
      const addresses = await tx.select({
        kind: partyAddresses.kind, state: partyAddresses.state, cityIbge: partyAddresses.cityIbge, street: partyAddresses.street, number: partyAddresses.number,
        complement: partyAddresses.complement, district: partyAddresses.district, postalCode: partyAddresses.postalCode, city: partyAddresses.city,
        country: partyAddresses.country, countryBacen: partyAddresses.countryBacen,
        // F4 (ONB-T16): nome oficial do país (xPais) na tabela pais_bacen vigente NA DATA DO FATO (F4-FIX-O8, item 9); sem a
        // tabela, fica sem nome (o tradutor recusa).
        countryName: sql<string | null>`(SELECT r.description FROM public.fiscal_reference_codes AS r WHERE r.code_type = 'pais_bacen'
          AND r.code = ${partyAddresses.countryBacen} AND r.valid_from <= ${factDate}::date AND (r.valid_to IS NULL OR ${factDate}::date < r.valid_to) LIMIT 1)`,
      })
        .from(partyAddresses)
        .where(and(eq(partyAddresses.tenantId, scope.tenantId), eq(partyAddresses.companyId, scope.companyId), eq(partyAddresses.partyId, id),
          isNull(partyAddresses.deletedAt), inArray(partyAddresses.kind, ['principal', 'cobranca', 'entrega'])))
        // FIX-O18: ordem determinística. Sem ela, a pessoa sem endereço principal mudava de destinatário entre duas leituras (o 1º
        // da lista vinha na ordem física da tabela) — e a reconferência da origem na transação da emissão recusaria com "a operação
        // mudou" sem nada ter mudado. FIX-O19 (T6, R-F4-41): principal → cobrança → entrega, depois posição, `created_at` e id.
        .orderBy(partyAddressFiscalRank(partyAddresses.kind), asc(partyAddresses.position), asc(partyAddresses.createdAt), asc(partyAddresses.id));
      return {
        id: row.id, kind: row.kind, name: row.name,
        ...(row.documentKind && row.documentValue ? { document: { kind: row.documentKind, value: row.documentValue } } : {}),
        ...(row.stateRegistration ? { stateRegistration: row.stateRegistration } : {}),
        ...(row.municipalRegistration ? { municipalRegistration: row.municipalRegistration } : {}),
        ...(row.email ? { email: row.email } : {}),
        ...(row.foreignTaxId ? { foreignTaxId: row.foreignTaxId } : {}),
        ...(row.foreignTaxIdAbsenceReason ? { foreignTaxIdAbsenceReason: row.foreignTaxIdAbsenceReason } : {}),
        ...(row.buyerType ? { buyerType: row.buyerType } : {}),
        taxpayerIndicator: row.taxpayerIndicator,
        addresses: addresses.map((address) => ({
          kind: address.kind, country: address.country, ...(address.state ? { state: address.state } : {}), ...(address.cityIbge ? { cityIbge: address.cityIbge } : {}),
          ...(address.street ? { street: address.street } : {}), ...(address.number ? { number: address.number } : {}),
          ...(address.complement ? { complement: address.complement } : {}), ...(address.district ? { district: address.district } : {}),
          ...(address.postalCode ? { postalCode: address.postalCode } : {}), ...(address.city ? { city: address.city } : {}),
          ...(address.countryBacen ? { countryBacen: address.countryBacen } : {}), ...(address.countryName ? { countryName: address.countryName } : {}),
        })),
      };
    },
    async product(tx, scope, id) {
      if (!UUID.test(id)) return null;
      const [row] = await tx.select({
        id: catalogItems.id, type: catalogItems.type, name: catalogItems.name, ncm: catalogItems.ncm, cest: catalogItems.cest, origin: catalogItems.origin,
        nbs: catalogItems.nbs, cclasstrib: catalogItems.cclasstrib, indOp: catalogItems.indOp, serviceCodeLc116: catalogItems.serviceCodeLc116,
        cTribNac: catalogItems.cTribNac,
        sku: catalogItems.sku, unit: catalogItems.unit, gtin: catalogItems.gtin,
      }).from(catalogItems)
        .where(and(eq(catalogItems.tenantId, scope.tenantId), eq(catalogItems.companyId, scope.companyId), eq(catalogItems.id, id), isNull(catalogItems.deletedAt)));
      if (!row) return null;
      const fiscal: CatalogItem['fiscal'] = Object.fromEntries(Object.entries({
        ncm: present(row.ncm), cest: present(row.cest), nbs: present(row.nbs), cClassTrib: present(row.cclasstrib), indOp: present(row.indOp),
        serviceCodeLc116: present(row.serviceCodeLc116), cTribNac: present(row.cTribNac), origin: row.origin === null ? undefined : (row.origin as CatalogOrigin),
      }).filter(([, value]) => value !== undefined));
      return { id: row.id, type: row.type, name: row.name, fiscal, sku: row.sku, unit: row.unit, ...(row.gtin ? { gtin: row.gtin } : {}) };
    },
    contract: (tx, scope, id) => contracts.get(scope, id, tx),
    contractBillings: (tx, scope, contractId) => contracts.listBillings(scope, contractId, tx),
    async posSaleChange(tx, scope, posSaleId) {
      if (!UUID.test(posSaleId)) return 0;
      const [row] = await tx.select({ changeCents: posSales.changeCents }).from(posSales)
        .where(and(eq(posSales.tenantId, scope.tenantId), eq(posSales.companyId, scope.companyId), eq(posSales.id, posSaleId)));
      return row?.changeCents ?? 0;
    },
    async posSaleStatus(tx, scope, posSaleId) {
      if (!UUID.test(posSaleId)) return null;
      const [row] = await tx.select({ status: posSales.status, deletedAt: posSales.deletedAt }).from(posSales)
        .where(and(eq(posSales.tenantId, scope.tenantId), eq(posSales.companyId, scope.companyId), eq(posSales.id, posSaleId)));
      if (!row) return null;
      return row.status === 'cancelada' || row.deletedAt !== null ? 'cancelada' : 'concluida';
    },
  };
}

/** Fontes em memória: os mesmos repositórios em memória do app de teste (vendas, pessoas, catálogo, contratos). */
export function inMemoryFiscalOriginSources(repositories: {
  sales: { get(scope: FiscalScope, id: string): Promise<SalesDocument | null> };
  parties: { get(scope: FiscalScope, id: string): Promise<Party | null> };
  catalog: { get(scope: FiscalScope, id: string): Promise<CatalogItem | null> };
  contracts?: {
    get(scope: FiscalScope, id: string): Promise<RecurringContract | null>;
    listBillings(scope: FiscalScope, contractId: string): Promise<ContractBilling[]>;
  };
  /** Vendas do caixa (id → situação); sem o mapa, nenhuma venda tem registro no caixa. */
  posSales?: ReadonlyMap<string, PosSaleFiscalStatus>;
  /** Troco das vendas do caixa (id → centavos). */
  posChange?: ReadonlyMap<string, number>;
  /** Composições do preço (`tipo:id` da operação); sem o mapa, nenhuma operação tem. */
  compositions?: ReadonlyMap<string, SaleTaxSplit>;
}): FiscalOriginSources<unknown> {
  return {
    priceComposition: async (_tx, _scope, origin) => repositories.compositions?.get(`${origin.kind}:${origin.id.toLowerCase()}`) ?? null,
    sale: (_tx, scope, id) => repositories.sales.get(scope, id),
    party: async (_tx, scope, id) => {
      const party = await repositories.parties.get(scope, id);
      return party && !party.anonymizedAt ? party : null;
    },
    product: (_tx, scope, id) => repositories.catalog.get(scope, id),
    contract: async (_tx, scope, id) => (repositories.contracts ? repositories.contracts.get(scope, id) : null),
    contractBillings: async (_tx, scope, contractId) => (repositories.contracts ? repositories.contracts.listBillings(scope, contractId) : []),
    posSaleChange: async (_tx, _scope, posSaleId) => repositories.posChange?.get(posSaleId.toLowerCase()) ?? 0,
    posSaleStatus: async (_tx, _scope, posSaleId) => repositories.posSales?.get(posSaleId.toLowerCase()) ?? null,
  };
}
