/**
 * F7-B4: a rotina `pedidos-das-lojas` (de minuto em minuto, por empresa) e a montagem no Postgres, com os serviços que já existem: Vendas,
 * recebíveis do razão, comissões e o razão de estoque.
 *
 * Também mora aqui a credencial da loja (`createStoreConnections`). Em várias lojas o token de renovação vale uma vez; por isso a renovação:
 *   1. é marcada na linha da loja, travada, ANTES da chamada (um processo por vez);
 *   2. é gravada no cofre ANTES de ser usada;
 *   3. de resultado desconhecido (sem resposta, ou processo morto no meio) não é repetida às cegas: primeiro confere se o acesso atual ainda
 *      vale (R-F7-30). Se a loja recusar a renovação, a pessoa conecta de novo, e os pedidos esperam na fila.
 */
import { AuditTrailService, DrizzleAuditTrailRepository, recordAuditMaybeInForeignTransaction } from '../../audit-trail/index.js';
import { DrizzleCatalogRepository } from '../../catalog/catalog.repository.js';
import { CommissionsService, drizzleCommissionStore } from '../../commissions/index.js';
import { readCompanyTimeZone } from '../../companies/business-time-zone.js';
import { ConfigService } from '../../config/config.service.js';
import { DrizzleDunningRepository } from '../../dunning/dunning.repository.js';
import { createLedgerReceivablesAdapter } from '../../finance/ledger-receivables.adapter.js';
import { DrizzleIntegrationConnectionRepository, IntegrationCredentialCrypto, integrationConnectionRef } from '../../integration-connections/index.js';
import { PostgresStockLedgerRepository, StockLedgerService } from '../../inventory/ledger/index.js';
import { PostgresSalesInventoryReads } from '../../inventory/sales-inventory.adapter.js';
import { createSalesInventoryWithReservations } from '../../inventory/sales-inventory.wiring.js';
import { DrizzlePartiesRepository } from '../../parties/parties.repository.js';
import { SalesService, postgresSalesLookups, postgresSalesStore } from '../../sales/sales.service.js';
import { FinanceJobDegradedError } from '../../scheduler/finance-job-degraded.js';
import { grantFromCredentialSet, grantToCredentialSet, marketplaceIntegrationDefinitions } from '../connection-definitions.js';
import { createMarketplaceProvider } from '../index.js';
import { ItemMappingService, type MarketplaceAudit } from '../item-mapping.service.js';
import { readMarketplaceEnv } from '../marketplace-env.js';
import { MarketplaceError } from '../marketplace.port.js';
import { MARKETPLACES_SIMULATOR_CREDENTIALS } from '../providers/simulador/adapter.js';
import { OrderIntakeService, storeLocationLedger, type StoreConnections } from './order-intake.service.js';
import { DrizzleOrdersRepository } from './orders.repository.js';

import type { AuditRequest, AuditSink } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { IntegrationConnectionRecord, IntegrationConnectionRepository, IntegrationCredentialSet } from '../../integration-connections/index.js';
import type { LedgerSqlClient } from '../../inventory/ledger/index.js';
import type { ReceivablesPort } from '../../sales/sales.ports.js';
import type { OperationsJob } from '../../scheduler/operations-worker.runtime.js';
import type { MarketplaceAccess, MarketplaceId, MarketplaceProvider } from '../marketplace.port.js';
import type { MarketplaceScope, OrdersRepository, StoreRecord } from './orders.repository.js';

/* ------------------------------------------------------------------------------------------------
 * Credencial
 * ---------------------------------------------------------------------------------------------- */

/** Renova antes de vencer; e, passado isto, uma renovação em andamento é de um processo que morreu. */
const EXPIRY_MARGIN_MS = 60_000;
const RENEWAL_LEASE_MS = 2 * 60_000;

export interface StoreConnectionsDeps<Tx> {
  connections: IntegrationConnectionRepository;
  crypto: IntegrationCredentialCrypto;
  repository: Pick<OrdersRepository<Tx>, 'storeById' | 'updateStore'>;
  transaction<T>(scope: MarketplaceScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  provider(store: Pick<StoreRecord, 'marketplace'>): MarketplaceProvider;
  now?: () => Date;
}

export interface StoreCredentials extends StoreConnections {
  notificationSecret(scope: MarketplaceScope, store: StoreRecord): Promise<string>;
  /** Qual loja a empresa conectou, pela credencial: a pessoa não digita o identificador que evita pedido repetido. */
  identity(scope: MarketplaceScope, marketplace: MarketplaceId): Promise<{ connectionId: string; externalStoreId: string | null } | null>;
}

export function createStoreConnections<Tx>(deps: StoreConnectionsDeps<Tx>): StoreCredentials {
  const now = () => deps.now?.() ?? new Date();
  const allowed = new Map(marketplaceIntegrationDefinitions().map((definition) => [definition.id as string, new Set([...(definition.credentialFields ?? []), ...(definition.optionalCredentialFields ?? [])])]));
  const required = () => new MarketplaceError('not_attempted', 'MARKETPLACE_CONNECTION_REQUIRED');
  const refused = () => new MarketplaceError('rejected', 'MARKETPLACE_AUTHORIZATION_REJECTED');
  /** Para só esta loja, por pouco tempo, sem gastar tentativa do pedido. */
  const pending = () => new MarketplaceError('not_attempted', 'MARKETPLACE_UNREACHABLE', { retryable: true });
  const contextOf = (record: IntegrationConnectionRecord) => ({ tenantId: record.tenantId, companyId: record.companyId, providerId: record.providerId, connectionId: record.id });

  async function read(scope: MarketplaceScope, store: Pick<StoreRecord, 'marketplace'>): Promise<{ record: IntegrationConnectionRecord; set: IntegrationCredentialSet; ref: string } | null> {
    const record = await deps.connections.find(scope, store.marketplace);
    if (record?.status !== 'connected' || !deps.crypto.isCredentialSet(record.credential, contextOf(record))) return null;
    return { record, set: deps.crypto.decryptCredentialSet(record.credential, contextOf(record)), ref: integrationConnectionRef(record) };
  }
  const accessOf = (store: StoreRecord, set: IntegrationCredentialSet): MarketplaceAccess => ({ accessToken: set.accessToken ?? '', externalStoreId: set.externalStoreId ?? store.externalStoreId });
  const mark = (scope: MarketplaceScope, store: StoreRecord, patch: Parameters<OrdersRepository<Tx>['updateStore']>[3]) => deps.transaction(scope, (tx) => deps.repository.updateStore(tx, scope, store.id, patch));

  /** `true`: o acesso atual serve. `false`: a loja disse que não serve. Sem resposta clara, espera. */
  async function stillValid(store: StoreRecord, access: MarketplaceAccess): Promise<boolean> {
    const health = await deps.provider(store).healthCheck(access);
    if (health.status === 'ok' || health.status === 'degradado') return true;
    // `healthCheck` nunca lança: o texto dela é o da lista de erros do contrato.
    if (health.message === new MarketplaceError('rejected', 'MARKETPLACE_TOKEN_REJECTED').message) return false;
    throw pending();
  }

  async function renew(scope: MarketplaceScope, store: StoreRecord, staleToken: string): Promise<MarketplaceAccess> {
    const turn = await deps.transaction(scope, async (tx) => {
      const row = await deps.repository.storeById(tx, scope, store.id, true);
      if (!row) throw required();
      const running = row.tokenState === 'renovando' && row.tokenStartedAt !== null && row.tokenStartedAt.getTime() + RENEWAL_LEASE_MS > now().getTime();
      if (!running) await deps.repository.updateStore(tx, scope, store.id, { tokenState: 'renovando', tokenStartedAt: now() });
      return running ? 'outro' as const : row.tokenState;
    });
    const current = await read(scope, store);
    if (!current) {
      if (turn !== 'outro') await mark(scope, store, { tokenState: 'ok', tokenStartedAt: null });
      throw required();
    }
    // Outro processo já trocou: usa o dele.
    if (current.set.accessToken && current.set.accessToken !== staleToken) {
      if (turn !== 'outro') await mark(scope, store, { tokenState: 'ok', tokenStartedAt: null, tokenConnectionRef: null });
      return accessOf(store, current.set);
    }
    if (turn === 'outro') throw pending();
    const doubtful = turn === 'incerta' || turn === 'renovando';
    try {
      if (doubtful && current.set.accessToken && await stillValid(store, accessOf(store, current.set))) {
        await mark(scope, store, { tokenState: 'ok', tokenStartedAt: null });
        return accessOf(store, current.set);
      }
    } catch (error) {
      await mark(scope, store, { tokenState: 'incerta', tokenStartedAt: null });
      throw error;
    }
    let grant;
    try {
      grant = await deps.provider(store).refreshAuthorization({ refreshToken: current.set.refreshToken ?? null });
    } catch (error) {
      if (!(error instanceof MarketplaceError)) {
        await mark(scope, store, { tokenState: 'incerta', tokenStartedAt: null });
        throw error;
      }
      if (error.kind === 'uncertain') {
        await mark(scope, store, { tokenState: 'incerta', tokenStartedAt: null });
        throw pending();
      }
      // Recusada, ou loja sem renovação: só conectando de novo. Limite e loja fora do ar: nada mudou lá.
      const final = error.kind === 'rejected' || !error.retryable;
      await mark(scope, store, { tokenState: final ? 'recusada' : 'ok', tokenStartedAt: null, tokenConnectionRef: final ? current.ref : null });
      throw final ? refused() : error;
    }
    const { expiresAt: _expiresAt, refreshExpiresAt: _refreshExpiresAt, ...kept } = current.set;
    const fields = allowed.get(store.marketplace)!;
    const set = Object.fromEntries(Object.entries({ ...kept, ...grantToCredentialSet(grant) }).filter(([field]) => fields.has(field)));
    await deps.connections.upsert({ ...current.record, credential: deps.crypto.encryptCredentialSet(set, contextOf(current.record)), updatedAt: now() });
    await mark(scope, store, { tokenState: 'ok', tokenStartedAt: null, tokenConnectionRef: null });
    return accessOf(store, set);
  }

  return {
    async access(scope, store) {
      const current = await read(scope, store);
      if (!current) throw required();
      const row = await deps.transaction(scope, (tx) => deps.repository.storeById(tx, scope, store.id));
      if (!row) throw required();
      if (row.tokenState === 'recusada') {
        if (row.tokenConnectionRef === current.ref) throw refused();
        // A pessoa conectou de novo.
        await mark(scope, store, { tokenState: 'ok', tokenConnectionRef: null });
      }
      if (!current.set.accessToken) return renew(scope, store, '');
      const { expiresAt } = grantFromCredentialSet(current.set);
      if (row.tokenState === 'incerta' || (expiresAt !== null && expiresAt.getTime() <= now().getTime() + EXPIRY_MARGIN_MS)) return renew(scope, store, current.set.accessToken);
      return accessOf(store, current.set);
    },
    renew,
    async connected(scope, store) {
      return (await read(scope, store)) !== null;
    },
    async identity(scope, marketplace) {
      const current = await read(scope, { marketplace });
      return current ? { connectionId: current.record.id, externalStoreId: current.set.externalStoreId ?? null } : null;
    },
    async notificationSecret(scope, store) {
      // O segredo do simulador é público e só vale em loopback; produção não cria o simulador.
      if (deps.provider(store).simulated) return MARKETPLACES_SIMULATOR_CREDENTIALS.notificationSecret;
      return (await read(scope, store))?.set.notificationSecret ?? '';
    },
  };
}

/* ------------------------------------------------------------------------------------------------
 * Montagem no Postgres
 * ---------------------------------------------------------------------------------------------- */

const AUDIT_REQUEST: AuditRequest = { id: 'sistema:lojas', ip: undefined, authenticated: false };

/** O comprador já pagou à loja, e quem deve é ela: o título nasce fora da régua, para ninguém ser cobrado de novo. */
function outsideDunning(receivables: ReceivablesPort<DatabaseTransaction>, database: DatabaseService): ReceivablesPort<DatabaseTransaction> {
  const dunning = new DrizzleDunningRepository(database);
  const reads = new PostgresSalesInventoryReads();
  return {
    createForSale: async (tx, input) => {
      const created = await receivables.createForSale(tx, input);
      const scope = await reads.scopeOf(tx);
      for (const id of created.receivableIds) if (!await dunning.setPaused(tx, scope, id, true, 'sistema:lojas')) throw new Error('MARKETPLACE_RECEIVABLE_NOT_PAUSED');
      return created;
    },
    cancelForSale: (tx, input) => receivables.cancelForSale(tx, input),
    statusForSale: (scope, saleId, tx) => receivables.statusForSale(scope, saleId, tx),
    openAmountForParty: (scope, partyId, tx) => receivables.openAmountForParty(scope, partyId, tx),
    transferOwner: (tx, input) => receivables.transferOwner(tx, input),
  };
}

export interface MarketplaceRuntimeOptions {
  database: DatabaseService;
  /** O mesmo segredo das conexões (`JWT_SECRET`, chave `integration-v1`). */
  credentialSecret: string;
  provider(store: Pick<StoreRecord, 'marketplace'>): MarketplaceProvider;
  audit: AuditSink;
  now?: () => Date;
}

export function createMarketplaceRuntime(options: MarketplaceRuntimeOptions) {
  const { database, provider } = options;
  const clock = options.now ? { now: options.now } : {};
  const repository = new DrizzleOrdersRepository(database);
  const transaction = <T>(scope: MarketplaceScope, work: (tx: DatabaseTransaction) => Promise<T>) => database.withTenantScope({ tenantId: scope.tenantId, companyId: scope.companyId }, work);
  const sink = options.audit;
  const audit: MarketplaceAudit<DatabaseTransaction> = (event, tx) => recordAuditMaybeInForeignTransaction(sink, AUDIT_REQUEST, { actorKind: 'user', ...event }, tx);
  const connections = createStoreConnections<DatabaseTransaction>({
    connections: new DrizzleIntegrationConnectionRepository(database), crypto: new IntegrationCredentialCrypto({ secret: options.credentialSecret, keyId: 'integration-v1' }), repository, transaction, provider, ...clock,
  });
  const stock = new PostgresStockLedgerRepository();
  const ledger = new StockLedgerService<LedgerSqlClient>(stock);
  const store = postgresSalesStore(database);
  const lookups = postgresSalesLookups(database);
  const recorded = createLedgerReceivablesAdapter(database, { audit: sink });
  const receivables = outsideDunning(recorded, database);
  const commissions = new CommissionsService(drizzleCommissionStore(database), { receivables: recorded });
  const mappings = new ItemMappingService<DatabaseTransaction>({ repository, transaction, catalog: new DrizzleCatalogRepository(database), audit, ...clock });
  const intake = new OrderIntakeService<DatabaseTransaction>({
    repository, transaction, provider, connections, mappings, audit, ...clock,
    sales: (locationId) => new SalesService<DatabaseTransaction>({
      store, lookups, receivables, commissions,
      inventory: createSalesInventoryWithReservations({ ledger: storeLocationLedger<LedgerSqlClient>(ledger, stock, locationId), audit: (event, tx, context) => audit({ ...event, actorId: context.actorId, actorKind: 'system', scope: context.scope }, tx as DatabaseTransaction) }),
    }),
    locationActive: async (tx, scope, id) => (await stock.loadLocations(tx, scope, [id])).get(id.toLowerCase())?.active === true,
    parties: new DrizzlePartiesRepository(database),
    timeZone: (scope) => transaction(scope, (tx) => readCompanyTimeZone(tx, scope)),
  });
  return { intake, mappings, connections, repository, transaction, provider };
}
export type MarketplaceRuntime = ReturnType<typeof createMarketplaceRuntime>;

/** Pelo ambiente: conexão real, simulador local ou desligado. */
export function marketplaceRuntimeFromConfig(database: DatabaseService, config: ConfigService, sink?: AuditSink): MarketplaceRuntime {
  const env = readMarketplaceEnv(config.env);
  const audit = sink ?? new AuditTrailService({ repository: new DrizzleAuditTrailRepository(database), ipSalt: config.env.AUDIT_IP_SALT, nodeEnv: config.env.NODE_ENV });
  return createMarketplaceRuntime({ database, credentialSecret: config.get('JWT_SECRET'), provider: ({ marketplace }) => createMarketplaceProvider({ store: marketplace, env }), audit });
}

/* ------------------------------------------------------------------------------------------------
 * Rotina
 * ---------------------------------------------------------------------------------------------- */

export const MARKETPLACE_ORDERS_JOB = 'pedidos-das-lojas';
/** Por loja e rodada: uma loja com fila grande não toma a vez das outras. */
const ORDERS_PER_RUN = 100;

export function createMarketplaceOrdersJob(runtime: (database: DatabaseService) => Pick<MarketplaceRuntime, 'intake'>): OperationsJob {
  return {
    name: MARKETPLACE_ORDERS_JOB,
    everyMs: 60_000,
    async run({ database, scope, checkpoint, logger }) {
      const { intake } = runtime(database);
      let processed = 0;
      let failed = 0;
      let broken = 0;
      const stores = (await intake.stores(scope)).filter((store) => store.status === 'ativa');
      for (const store of stores) {
        await checkpoint();
        try {
          if ((await intake.syncOrders(scope, store.id)).failed) failed += 1;
          const result = await intake.processPending(scope, store.id, ORDERS_PER_RUN);
          processed += result.processed;
          failed += result.failed;
        } catch (error) {
          // Uma loja com defeito não para as outras.
          broken += 1;
          failed += 1;
          const code = (error as { code?: unknown } | null)?.code;
          logger.error({ event: 'marketplace_store_failed', storeId: store.id, code: typeof code === 'string' ? code : 'MARKETPLACE_INTERNAL_ERROR' }, 'pedidos da loja: rodada falhou');
        }
      }
      if (broken > 0 && broken === stores.length) throw new FinanceJobDegradedError('MARKETPLACE_ORDERS_FAILED', 'A leitura dos pedidos das lojas falhou nesta empresa; tenta de novo na próxima rodada.');
      return { processed, failed };
    },
  };
}

export const marketplaceOrdersJob: OperationsJob = createMarketplaceOrdersJob((database) => marketplaceRuntimeFromConfig(database, ConfigService.fromEnv()));
