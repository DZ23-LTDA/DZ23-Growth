import { InMemoryInventorySettingsRepository, PostgresInventorySettingsRepository } from './settings.repository.js';
import { DEFAULT_INVENTORY_SETTINGS, EXPIRY_ALERT_DAYS_MAX, EXPIRY_ALERT_DAYS_MIN, InventorySettingsError } from './settings.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../../database/index.js';
import type { InventorySettingsRepository, InventorySettingsValues } from './settings.repository.js';
import type { InventorySettings, InventorySettingsPatch, InventorySettingsScope } from './settings.types.js';

/**
 * FIX-O7 (P-e): regras da configuração do estoque, sem HTTP. Quem pode o quê decide a rota (`plugins/inventory-settings.ts`:
 * estoque ver/editar, empresa inteira — "só os seus" recebe 403 antes de chegar aqui).
 *
 * Gravar: UMA transação da empresa → trava a linha (T1 desta configuração; sem linha, a unicidade da empresa decide quem cria)
 * → confere `expectedVersion` → grava → trilha `inventory.settings.update` na MESMA transação (falhou a trilha, nada fica).
 * Impasse ou falha de serialização do banco → 409 (refazer), nunca 500.
 */
export interface InventorySettingsBackend<Tx = unknown> {
  readonly repository: InventorySettingsRepository<Tx>;
  transaction<T>(scope: InventorySettingsScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  /** Transação de banco para a trilha gravar junto; `undefined` em memória. */
  auditTransaction(tx: Tx): DatabaseTransaction | undefined;
}

export function postgresInventorySettingsBackend(database: DatabaseService): InventorySettingsBackend<DatabaseTransaction> {
  return {
    repository: new PostgresInventorySettingsRepository(),
    transaction: (scope, work) => database.withTenantScope(scope, work),
    auditTransaction: (tx) => tx,
  };
}

export type InMemoryInventorySettingsBackend = InventorySettingsBackend<unknown> & { readonly repository: InMemoryInventorySettingsRepository };

export function inMemoryInventorySettingsBackend(): InMemoryInventorySettingsBackend {
  const repository = new InMemoryInventorySettingsRepository();
  let queue: Promise<unknown> = Promise.resolve();
  return {
    repository,
    // Uma de cada vez, como o FOR UPDATE serializa no Postgres; a falha desfaz a linha.
    transaction: <T>(_scope: InventorySettingsScope, work: (tx: unknown) => Promise<T>): Promise<T> => {
      const run = queue.then(async () => {
        const snapshot = new Map(repository.rows);
        try {
          return await work(undefined);
        } catch (error) {
          repository.rows.clear();
          for (const [key, value] of snapshot) repository.rows.set(key, value);
          throw error;
        }
      });
      queue = run.catch(() => undefined);
      return run;
    },
    auditTransaction: () => undefined,
  };
}

export type InventorySettingsActorContext = {
  scope: InventorySettingsScope;
  actorId: string;
  audit: (event: AuditEvent, transaction: DatabaseTransaction | undefined) => Promise<void>;
};

const CONCURRENCY_SQLSTATES = new Set(['40001', '40P01', '55P03']);

function concurrency(error: unknown): boolean {
  const code = (error as { code?: unknown; cause?: { code?: unknown } } | null)?.code ?? (error as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof code === 'string' && CONCURRENCY_SQLSTATES.has(code);
}

const auditView = (settings: InventorySettingsValues) => ({ reserveOnSalesOrder: settings.reserveOnSalesOrder, expiryAlertDays: settings.expiryAlertDays });

function validPatch(patch: InventorySettingsPatch): InventorySettingsPatch {
  const result: InventorySettingsPatch = {};
  if (patch.reserveOnSalesOrder !== undefined) {
    if (typeof patch.reserveOnSalesOrder !== 'boolean') throw new InventorySettingsError('INVENTORY_SETTINGS_INVALID');
    result.reserveOnSalesOrder = patch.reserveOnSalesOrder;
  }
  if (patch.expiryAlertDays !== undefined) {
    const days = patch.expiryAlertDays;
    if (!Number.isSafeInteger(days) || days < EXPIRY_ALERT_DAYS_MIN || days > EXPIRY_ALERT_DAYS_MAX) throw new InventorySettingsError('INVENTORY_SETTINGS_INVALID');
    result.expiryAlertDays = days;
  }
  if (result.reserveOnSalesOrder === undefined && result.expiryAlertDays === undefined) throw new InventorySettingsError('INVENTORY_SETTINGS_PATCH_EMPTY');
  return result;
}

export class InventorySettingsService<Tx = unknown> {
  constructor(private readonly backend: InventorySettingsBackend<Tx>) {}

  /** A configuração da empresa (sem linha: o padrão, versão 0). */
  async get(scope: InventorySettingsScope): Promise<InventorySettings> {
    return this.backend.transaction(scope, async (tx) => (await this.backend.repository.find(tx, scope)) ?? { ...DEFAULT_INVENTORY_SETTINGS });
  }

  async update(ctx: InventorySettingsActorContext, input: InventorySettingsPatch, expectedVersion: number): Promise<InventorySettings> {
    const patch = validPatch(input);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0) throw new InventorySettingsError('INVENTORY_SETTINGS_INVALID');
    try {
      return await this.backend.transaction(ctx.scope, async (tx) => {
        const current = await this.backend.repository.find(tx, ctx.scope, { lock: true });
        const before = current ?? DEFAULT_INVENTORY_SETTINGS;
        if (before.version !== expectedVersion) throw new InventorySettingsError('INVENTORY_SETTINGS_CONCURRENT_UPDATE');
        const values: InventorySettingsValues = {
          reserveOnSalesOrder: patch.reserveOnSalesOrder ?? before.reserveOnSalesOrder,
          expiryAlertDays: patch.expiryAlertDays ?? before.expiryAlertDays,
        };
        const after = current
          ? await this.backend.repository.update(tx, ctx.scope, values, ctx.actorId)
          : await this.backend.repository.insert(tx, ctx.scope, values, ctx.actorId);
        if (!after) throw new InventorySettingsError('INVENTORY_SETTINGS_CONCURRENT_UPDATE');
        await ctx.audit({
          action: 'inventory.settings.update', resource: 'inventory_settings', recordId: ctx.scope.companyId, scope: ctx.scope,
          summary: `Configurações do estoque alteradas: reservar no pedido de venda ${values.reserveOnSalesOrder ? 'sim' : 'não'}; alerta de validade ${values.expiryAlertDays} dias`,
          before: auditView(before), after: auditView(after),
        }, this.backend.auditTransaction(tx));
        return after;
      });
    } catch (error) {
      if (concurrency(error)) throw new InventorySettingsError('INVENTORY_SETTINGS_CONCURRENT_UPDATE');
      throw error;
    }
  }
}
