/**
 * FIX-O9 (item 10): RNTRC do transportador POR ESTABELECIMENTO (coluna `rntrc` de `public.transport_carrier_settings`,
 * migração 20261210001440).
 *
 * - Formato: o TRNTRC do leiaute (8 dígitos), a mesma regra que o MDF-e e o CT-e já conferem (`RNTRC_PATTERN` da frota:
 *   `mdfeModalRodoviario_v3.00.xsd`, `TRNTRC`). É o registro público da ANTT, não segredo: vai à trilha (antes/depois).
 * - Ler: configurações fiscais (ver); gravar: configurações fiscais (editar), na MESMA transação da trilha
 *   (`fiscal_setup.carrier.rntrc`). O mesmo valor de novo não grava nem registra nada.
 * - Quem lê: a emissão pela Focus (`router.ts`, dependência `carrier`, só nos modelos de transporte) usa o RNTRC do cadastro
 *   do estabelecimento; sem ele, continua o da conexão da Focus (compatibilidade com o cadastro antigo, global da empresa).
 * - Portão do CT-e e do MDF-e (FIX-O10, item 5; FIX-O11): o `rntrc_configured` diz se o EMISSOR (open_notas_br) tem o número
 *   no cofre dele (ONB-073) — o tradutor do open_notas_br manda `rodo` vazio, NÃO leva o RNTRC do cadastro. Pelo open_notas_br
 *   só o cofre vale; pela Focus valem o cadastro do DZ23 (`rntrcRegistered`) ou o RNTRC da conexão da Focus, e o cofre do
 *   open_notas_br não conta (`rntrcSatisfied`).
 */
import { sql } from 'drizzle-orm';

import { RNTRC_PATTERN } from '../fleet/fleet.types.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { DocumentKind, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalEmitterChoice } from '../providers/router.js';

export type CarrierScope = { tenantId: string; companyId: string };
export const CARRIER_RNTRC_ACTION = 'fiscal_setup.carrier.rntrc';

export interface CarrierSettingsView {
  establishmentId: string;
  /** RNTRC do transportador no cadastro do DZ23 (8 dígitos) ou `null`. */
  rntrc: string | null;
  /** O emissor (open_notas_br) declarou ter o RNTRC no cofre dele (ONB-073). */
  rntrcConfiguredAtEmitter: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
}

const ERRORS = {
  FISCAL_ESTABLISHMENT_NOT_FOUND: { status: 404, message: 'Estabelecimento não encontrado nesta empresa. Confira em Configurações fiscais.' },
  FISCAL_CARRIER_RNTRC_INVALID: { status: 422, message: 'RNTRC inválido: são 8 dígitos (registro do transportador na ANTT), sem pontos nem espaços.' },
} as const;

export type CarrierSettingsErrorCode = keyof typeof ERRORS;
export const CARRIER_SETTINGS_ERROR_CODES = Object.keys(ERRORS) as CarrierSettingsErrorCode[];
export const carrierSettingsErrorStatus = (code: CarrierSettingsErrorCode): number => ERRORS[code].status;

export class CarrierSettingsError extends Error {
  readonly expose = true;
  readonly statusCode: number;

  constructor(readonly code: CarrierSettingsErrorCode) {
    super(ERRORS[code].message);
    this.name = 'CarrierSettingsError';
    this.statusCode = ERRORS[code].status;
  }
}

export interface CarrierSettingsStore<Tx = unknown> {
  transaction<T>(scope: CarrierScope, work: (tx: Tx) => Promise<T>): Promise<T>;
  establishmentExists(tx: Tx, scope: CarrierScope, establishmentId: string): Promise<boolean>;
  find(tx: Tx, scope: CarrierScope, establishmentId: string, options?: { lock?: boolean }): Promise<CarrierSettingsView | null>;
  saveRntrc(tx: Tx, scope: CarrierScope, input: { establishmentId: string; rntrc: string | null; actorId: string }): Promise<CarrierSettingsView>;
}

export interface CarrierActorContext<Tx = unknown> {
  scope: CarrierScope;
  actorId: string;
  audit(event: AuditEvent, tx: Tx): Promise<void>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const empty = (establishmentId: string): CarrierSettingsView => ({ establishmentId, rntrc: null, rntrcConfiguredAtEmitter: false, updatedAt: null, updatedBy: null });

export class CarrierSettingsService<Tx = unknown> {
  constructor(private readonly store: CarrierSettingsStore<Tx>) {}

  async view(scope: CarrierScope, establishmentId: string): Promise<CarrierSettingsView> {
    const id = establishmentId.toLowerCase();
    return this.store.transaction(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, id);
      return (await this.store.find(tx, scope, id)) ?? empty(id);
    });
  }

  async setRntrc(ctx: CarrierActorContext<Tx>, establishmentId: string, rntrc: string | null): Promise<{ settings: CarrierSettingsView; changed: boolean }> {
    if (rntrc !== null && (typeof rntrc !== 'string' || !RNTRC_PATTERN.test(rntrc))) throw new CarrierSettingsError('FISCAL_CARRIER_RNTRC_INVALID');
    const id = establishmentId.toLowerCase();
    return this.store.transaction(ctx.scope, async (tx) => {
      await this.assertEstablishment(tx, ctx.scope, id);
      const before = (await this.store.find(tx, ctx.scope, id, { lock: true })) ?? empty(id);
      if (before.rntrc === rntrc) return { settings: before, changed: false };
      const settings = await this.store.saveRntrc(tx, ctx.scope, { establishmentId: id, rntrc, actorId: ctx.actorId });
      await ctx.audit({
        action: CARRIER_RNTRC_ACTION, resource: 'transport_carrier_settings', recordId: id, scope: ctx.scope,
        summary: rntrc === null ? 'RNTRC do transportador removido do estabelecimento' : 'RNTRC do transportador gravado no estabelecimento',
        before: { rntrc: before.rntrc }, after: { rntrc },
      }, tx);
      return { settings, changed: true };
    });
  }

  private async assertEstablishment(tx: Tx, scope: CarrierScope, id: string): Promise<void> {
    if (!UUID.test(id) || !(await this.store.establishmentExists(tx, scope, id))) throw new CarrierSettingsError('FISCAL_ESTABLISHMENT_NOT_FOUND');
  }
}

/**
 * Para o roteador: o RNTRC do cadastro do estabelecimento, ou `null` quando o estabelecimento não tem (aí vale o da conexão).
 * FIX-O10 (3): falha de leitura NÃO vira `null`: o erro propaga e a emissão/consulta do transporte para (falha fechada).
 */
export function carrierRntrcLookup<Tx>(store: CarrierSettingsStore<Tx>): { rntrc(scope: CarrierScope, establishmentId: string): Promise<string | null> } {
  return {
    async rntrc(scope, establishmentId) {
      if (!UUID.test(establishmentId)) return null;
      const found = await store.transaction(scope, (tx) => store.find(tx, scope, establishmentId.toLowerCase()));
      return found?.rntrc ?? null;
    },
  };
}

/** O que o portão do CT-e/MDF-e sabe do transportador: cofre do emissor e cadastro do DZ23 (sim/não; o número não vem). */
export interface CarrierRntrcFlags {
  /** O open_notas_br declarou ter o RNTRC no cofre dele (ONB-073). */
  rntrcConfigured: boolean;
  /** O RNTRC está no cadastro do estabelecimento no DZ23 (só a Focus o usa). */
  rntrcRegistered?: boolean;
  /** FIX-O11: a conexão da Focus da empresa tem RNTRC (reserva da Focus; só sim/não, lido na hora pelo portão). */
  focusConnectionRntrc?: boolean;
}

/**
 * O RNTRC do transportador está disponível para o emissor ESCOLHIDO? (FIX-O10 item 5; FIX-O11: mede o que o emissor usa)
 * - open_notas_br (ou qualquer outro): só o cofre dele (o tradutor manda `rodo` vazio);
 * - Focus: o cadastro do estabelecimento OU o RNTRC da conexão da Focus (a ordem do `withCarrier` do roteador); o cofre do
 *   open_notas_br NÃO conta (a Focus não o lê).
 */
export function rntrcSatisfied(carrier: CarrierRntrcFlags, emitter: FiscalProviderId): boolean {
  if (emitter === 'focus_nfe') return carrier.rntrcRegistered === true || carrier.focusConnectionRntrc === true;
  return carrier.rntrcConfigured;
}

/**
 * FIX-O10 (5) + FIX-O11: o emissor que decide o portão e o que ele sabe do transportador. Sem como saber o emissor, vale o
 * padrão (open_notas_br, DEC-69) — falha fechada. Pela Focus sem cadastro, pergunta à conexão da Focus (só sim/não); sem
 * como perguntar, a conexão não conta.
 */
export async function rntrcGateFor(
  carrier: CarrierRntrcFlags, choice: FiscalEmitterChoice | undefined, scope: CarrierScope, establishmentId: string, type: DocumentKind,
): Promise<{ provider: FiscalProviderId; carrier: CarrierRntrcFlags }> {
  if (!choice) return { provider: 'open_notas_br', carrier };
  const provider = await choice.providerFor(scope, establishmentId, type);
  if (provider !== 'focus_nfe' || carrier.rntrcRegistered === true || !choice.focusConnectionHasRntrc) return { provider, carrier };
  return { provider, carrier: { ...carrier, focusConnectionRntrc: (await choice.focusConnectionHasRntrc(scope)) === true } };
}

/* ------------------------------------------------------------------------------------------------ Postgres */

type CarrierRow = { establishment_id: string; rntrc: string | null; rntrc_configured: boolean; updated_at: Date | string | null; updated_by: string | null };
const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
const viewOf = (row: CarrierRow): CarrierSettingsView => ({
  establishmentId: row.establishment_id, rntrc: row.rntrc, rntrcConfiguredAtEmitter: row.rntrc_configured === true, updatedAt: iso(row.updated_at), updatedBy: row.updated_by,
});

export function postgresCarrierSettingsStore(database: { withTenantScope<T>(scope: CarrierScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }): CarrierSettingsStore<DatabaseTransaction> {
  const select = sql`SELECT c.establishment_id::text AS establishment_id, c.rntrc, c.rntrc_configured, c.updated_at, c.updated_by FROM public.transport_carrier_settings AS c`;
  return {
    transaction: (scope, work) => database.withTenantScope(scope, work),
    async establishmentExists(tx, scope, establishmentId) {
      const result = await tx.execute(sql`SELECT 1 FROM public.company_establishments AS e
        WHERE e.tenant_id = ${scope.tenantId} AND e.company_id = ${scope.companyId} AND e.id = ${establishmentId}::uuid LIMIT 1`);
      return result.rows.length > 0;
    },
    async find(tx, scope, establishmentId, options = {}) {
      const result = await tx.execute(sql`${select}
        WHERE c.tenant_id = ${scope.tenantId} AND c.company_id = ${scope.companyId} AND c.establishment_id = ${establishmentId}::uuid
        LIMIT 1 ${options.lock ? sql`FOR UPDATE` : sql``}`);
      const row = result.rows[0] as CarrierRow | undefined;
      return row ? viewOf(row) : null;
    },
    async saveRntrc(tx, scope, input) {
      const result = await tx.execute(sql`INSERT INTO public.transport_carrier_settings AS c (tenant_id, company_id, establishment_id, rntrc, created_by, updated_by, updated_at)
        VALUES (${scope.tenantId}, ${scope.companyId}, ${input.establishmentId}::uuid, ${input.rntrc}, ${input.actorId}, ${input.actorId}, pg_catalog.now())
        ON CONFLICT (tenant_id, company_id, establishment_id)
        DO UPDATE SET rntrc = EXCLUDED.rntrc, updated_by = EXCLUDED.updated_by, updated_at = pg_catalog.now()
        RETURNING c.establishment_id::text AS establishment_id, c.rntrc, c.rntrc_configured, c.updated_at, c.updated_by`);
      return viewOf(result.rows[0] as CarrierRow);
    },
  };
}

/* ------------------------------------------------------------------------------------------------ memória */

export function inMemoryCarrierSettingsStore(options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());
  const establishments = new Set<string>();
  const rows = new Map<string, CarrierSettingsView>();
  const key = (scope: CarrierScope, id: string) => `${scope.tenantId}|${scope.companyId}|${id.toLowerCase()}`;
  const store: CarrierSettingsStore<undefined> & {
    seedEstablishment(scope: CarrierScope, id: string): void;
    seedEmitterConfigured(scope: CarrierScope, id: string): void;
  } = {
    transaction: (_scope, work) => work(undefined),
    async establishmentExists(_tx, scope, id) {
      return establishments.has(key(scope, id));
    },
    async find(_tx, scope, id) {
      const row = rows.get(key(scope, id));
      return row ? { ...row } : null;
    },
    async saveRntrc(_tx, scope, input) {
      const current = rows.get(key(scope, input.establishmentId)) ?? empty(input.establishmentId);
      const saved = { ...current, rntrc: input.rntrc, updatedAt: now().toISOString(), updatedBy: input.actorId };
      rows.set(key(scope, input.establishmentId), saved);
      return { ...saved };
    },
    seedEstablishment(scope, id) {
      establishments.add(key(scope, id));
    },
    seedEmitterConfigured(scope, id) {
      rows.set(key(scope, id), { ...(rows.get(key(scope, id)) ?? empty(id.toLowerCase())), rntrcConfiguredAtEmitter: true });
    },
  };
  return store;
}
