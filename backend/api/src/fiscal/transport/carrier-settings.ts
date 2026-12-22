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
 * - JUNCAO-R27-W1: o contrato publicado do open_notas_br exige o RNTRC no pedido e o emissor de verdade nunca declara cofre nenhum; o
 *   roteador põe o do cadastro no pedido, então `rntrcRegistered` libera o portão também por ele.
 * - Portão do CT-e e do MDF-e (FIX-O10, item 5; FIX-O11; FIX-O15/R-F4-31), sem o cadastro: o "tem no cofre" é lido NA HORA das capacidades do emissor
 *   (`/v2/capacidades`, `transportador.rntrcConfigurado[<CNPJ do estabelecimento>]`, pedido ONB-T29: `liveOpenNotasRntrc`);
 *   ausente, erro ou outro emissor = não configurado. Pela Focus valem o cadastro do DZ23 (`rntrcRegistered`) ou o RNTRC da
 *   conexão da Focus, e o cofre do open_notas_br não conta (`rntrcSatisfied`).
 * - A coluna `rntrc_configured` (migração 20261210000620) NÃO é mais lida (FIX-O15): ninguém a gravava e ela seria uma segunda
 *   fonte da verdade. Fica no banco sem uso (sem migração destrutiva); a tela e o portão só confiam no emissor.
 */
import { sql } from 'drizzle-orm';

import { RNTRC_PATTERN } from '../fleet/fleet.types.js';
import { EMITTER_UNAVAILABLE, capabilityErrorCode } from '../providers/capability-error-code.js';
import { emitterChoiceFromProfiles } from '../providers/router.js';

import type { AuditEvent } from '../../audit-trail/index.js';
import type { DatabaseTransaction } from '../../database/index.js';
import type { EmitterDeclaration } from '../providers/capability-error-code.js';
import type { DocumentKind, FiscalProviderId } from '../providers/fiscal-provider.port.js';
import type { FiscalEmitterChoice, FiscalProviderConnections, FiscalRoutingProfiles } from '../providers/router.js';

export type CarrierScope = { tenantId: string; companyId: string };
export const CARRIER_RNTRC_ACTION = 'fiscal_setup.carrier.rntrc';

export interface CarrierSettingsView {
  establishmentId: string;
  /** RNTRC do transportador no cadastro do DZ23 (8 dígitos) ou `null`. */
  rntrc: string | null;
  /** O emissor (open_notas_br) declara AGORA ter o RNTRC no cofre dele (ONB-073/ONB-T29; lido na hora, fora da transação). */
  rntrcConfiguredAtEmitter: boolean;
  /**
   * FIX-O16 (item 1): não foi possível perguntar ao emissor agora (fora do ar ou conexão recusada); a tela mostra "não foi possível
   * confirmar agora" em vez de "não". Quem é perguntado é o emissor do CT-e do estabelecimento (item 3).
   */
  rntrcEmitterUnavailable: boolean;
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
const empty = (establishmentId: string): CarrierSettingsView => ({
  establishmentId, rntrc: null, rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: false, updatedAt: null, updatedBy: null,
});

export interface CarrierSettingsOptions {
  /**
   * FIX-O15: o open_notas_br declara o RNTRC deste estabelecimento no cofre? (`liveOpenNotasRntrc`). Sem ele: "não".
   * FIX-O16: `EMITTER_UNAVAILABLE` = não foi possível perguntar agora.
   */
  emitterRntrc?(scope: CarrierScope, establishmentId: string): Promise<EmitterDeclaration>;
}

export class CarrierSettingsService<Tx = unknown> {
  constructor(private readonly store: CarrierSettingsStore<Tx>, private readonly options: CarrierSettingsOptions = {}) {}

  async view(scope: CarrierScope, establishmentId: string): Promise<CarrierSettingsView> {
    const id = establishmentId.toLowerCase();
    const settings = await this.store.transaction(scope, async (tx) => {
      await this.assertEstablishment(tx, scope, id);
      return (await this.store.find(tx, scope, id)) ?? empty(id);
    });
    return this.withEmitter(scope, settings);
  }

  /** FIX-O15: o "tem no cofre" vem do emissor, lido depois de fechar a transação (nunca da coluna). */
  private async withEmitter(scope: CarrierScope, settings: CarrierSettingsView): Promise<CarrierSettingsView> {
    const declared = this.options.emitterRntrc ? await this.options.emitterRntrc(scope, settings.establishmentId) : false;
    return { ...settings, rntrcConfiguredAtEmitter: declared === true, rntrcEmitterUnavailable: declared === EMITTER_UNAVAILABLE };
  }

  async setRntrc(ctx: CarrierActorContext<Tx>, establishmentId: string, rntrc: string | null): Promise<{ settings: CarrierSettingsView; changed: boolean }> {
    if (rntrc !== null && (typeof rntrc !== 'string' || !RNTRC_PATTERN.test(rntrc))) throw new CarrierSettingsError('FISCAL_CARRIER_RNTRC_INVALID');
    const id = establishmentId.toLowerCase();
    const result = await this.store.transaction(ctx.scope, async (tx) => {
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
    return { settings: await this.withEmitter(ctx.scope, result.settings), changed: result.changed };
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
  /**
   * O open_notas_br declarou ter o RNTRC no cofre dele (ONB-073). FIX-O15: quem preenche é o portão (`rntrcGateFor`), com o que
   * o emissor declara NA HORA; a origem lida do banco traz sempre `false` (a coluna não é mais lida).
   */
  rntrcConfigured: boolean;
  /** O RNTRC está no cadastro do estabelecimento no DZ23 (vai no pedido pelos dois emissores). */
  rntrcRegistered?: boolean;
  /** FIX-O11: a conexão da Focus da empresa tem RNTRC (reserva da Focus; só sim/não, lido na hora pelo portão). */
  focusConnectionRntrc?: boolean;
}

/**
 * O RNTRC do transportador está disponível para o emissor ESCOLHIDO? (FIX-O10 item 5; FIX-O11: mede o que o emissor usa)
 * - open_notas_br (ou qualquer outro): o cadastro do estabelecimento, que vai no pedido (JUNCAO-R27-W1), ou o cofre que ele declarar;
 * - Focus: o cadastro do estabelecimento OU o RNTRC da conexão da Focus (a ordem do `withCarrier` do roteador); o cofre do
 *   open_notas_br NÃO conta (a Focus não o lê).
 */
export function rntrcSatisfied(carrier: CarrierRntrcFlags, emitter: FiscalProviderId): boolean {
  if (emitter === 'focus_nfe') return carrier.rntrcRegistered === true || carrier.focusConnectionRntrc === true;
  return carrier.rntrcRegistered === true || carrier.rntrcConfigured;
}

/**
 * O resultado do portão: o emissor escolhido e o que ele sabe do transportador. FIX-O16: `emitterUnavailable` = pelo open_notas_br a
 * pergunta ao emissor falhou — continua bloqueando (não configurado), mas a recusa tem código e mensagem próprios.
 */
export interface RntrcGate {
  provider: FiscalProviderId;
  carrier: CarrierRntrcFlags;
  emitterUnavailable?: true;
}

/**
 * FIX-O10 (5) + FIX-O11: o emissor que decide o portão e o que ele sabe do transportador. Sem como saber o emissor, vale o
 * padrão (open_notas_br, DEC-69) — falha fechada. Pela Focus sem cadastro, pergunta à conexão da Focus (só sim/não); sem
 * como perguntar, a conexão não conta.
 */
export async function rntrcGateFor(
  carrier: CarrierRntrcFlags, choice: FiscalEmitterChoice | undefined, scope: CarrierScope, establishmentId: string, type: DocumentKind,
  preflight?: { openNotasRntrcConfigured?: EmitterDeclaration },
): Promise<RntrcGate> {
  if (!choice) return { provider: 'open_notas_br', carrier };
  const provider = await choice.providerFor(scope, establishmentId, type);
  if (provider !== 'focus_nfe') {
    // FIX-O15 (R-F4-31): pelo open_notas_br o "tem no cofre" é o que o emissor declara — lido antes da transação (preflight da
    // emissão) ou agora; o que veio na origem não conta. Sem leitor (montagem de teste sem emissor): fica o da origem.
    // FIX-O16: "indisponível" fica falha fechada (não configurado) e marcado, para a recusa dizer "não foi possível confirmar agora".
    const declared = preflight?.openNotasRntrcConfigured !== undefined
      ? preflight.openNotasRntrcConfigured
      : choice.openNotasRntrcConfigured ? await choice.openNotasRntrcConfigured(scope, establishmentId, type) : undefined;
    if (declared === undefined) return { provider, carrier };
    const flags = { ...carrier, rntrcConfigured: declared === true };
    return declared === EMITTER_UNAVAILABLE ? { provider, carrier: flags, emitterUnavailable: true } : { provider, carrier: flags };
  }
  if (carrier.rntrcRegistered === true || !choice.focusConnectionHasRntrc) return { provider, carrier };
  return { provider, carrier: { ...carrier, focusConnectionRntrc: (await choice.focusConnectionHasRntrc(scope)) === true } };
}

/** O que o leitor precisa do roteador de emissores (`FiscalProviderRouter.forIssue`): o emissor do modelo e o contexto dele. */
export interface RntrcEmitterRouter {
  forIssue(scope: CarrierScope, input: { type: DocumentKind; establishmentId: string; cityIbge: null }): Promise<{ providerId: string; client: unknown; context: unknown }>;
}

interface LiveCarrierCapabilitiesReader {
  loadCapabilities(context: unknown): Promise<{ carrierRntrcConfigured?: boolean }>;
}

const readsCarrierCapabilities = (client: unknown): client is LiveCarrierCapabilitiesReader =>
  typeof client === 'object' && client !== null && typeof (client as { loadCapabilities?: unknown }).loadCapabilities === 'function';


/**
 * F4-FIX-O15 (R-F4-31; pedido ONB-T29): o open_notas_br declara ter o RNTRC do transportador no cofre para o estabelecimento?
 * Lê `/v2/capacidades` do emissor do modelo pelo roteador (como a DC-e da M9). Só sim/não: o número nunca vem. Outro emissor ou
 * campo ausente = `false` (não declarado). FIX-O16: roteador que recusa ou emissor fora do ar = `EMITTER_UNAVAILABLE` — o portão
 * continua bloqueando (falha fechada), com mensagem própria; o erro vira aviso no log só com o código.
 */
export function liveOpenNotasRntrc(
  router: RntrcEmitterRouter, log: { warn?(payload: { code: string; type: DocumentKind }): void } = {},
): (scope: CarrierScope, establishmentId: string, type: DocumentKind) => Promise<EmitterDeclaration> {
  return async (scope, establishmentId, type) => {
    try {
      const route = await router.forIssue(scope, { type, establishmentId, cityIbge: null });
      if (route.providerId !== 'open_notas_br' || !readsCarrierCapabilities(route.client)) return false;
      return (await route.client.loadCapabilities(route.context)).carrierRntrcConfigured === true;
    } catch (error) {
      log.warn?.({ code: capabilityErrorCode(error), type });
      return EMITTER_UNAVAILABLE;
    }
  };
}

/**
 * FIX-O15: a escolha do emissor do CT-e/MDF-e montada na subida — o MESMO perfil e as MESMAS conexões do roteador (FIX-O10/O11)
 * e o leitor do cofre do open_notas_br pelas capacidades (ONB-T29). Usada pela emissão (`app.ts`) e pela prévia do MDF-e.
 */
export function transportEmitterChoice(
  runtime: { profiles: FiscalRoutingProfiles; connections: FiscalProviderConnections; router: RntrcEmitterRouter },
  log: { warn?(payload: { code: string; type: DocumentKind }): void } = {},
): FiscalEmitterChoice {
  return emitterChoiceFromProfiles(runtime.profiles, runtime.connections, liveOpenNotasRntrc(runtime.router, log));
}

/* ------------------------------------------------------------------------------------------------ Postgres */

type CarrierRow = { establishment_id: string; rntrc: string | null; updated_at: Date | string | null; updated_by: string | null };
const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString());
const viewOf = (row: CarrierRow): CarrierSettingsView => ({
  // FIX-O15: o "tem no cofre" não vem do banco (`CarrierSettingsService` pergunta ao emissor).
  establishmentId: row.establishment_id, rntrc: row.rntrc, rntrcConfiguredAtEmitter: false, rntrcEmitterUnavailable: false,
  updatedAt: iso(row.updated_at), updatedBy: row.updated_by,
});

export function postgresCarrierSettingsStore(database: { withTenantScope<T>(scope: CarrierScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> }): CarrierSettingsStore<DatabaseTransaction> {
  const select = sql`SELECT c.establishment_id::text AS establishment_id, c.rntrc, c.updated_at, c.updated_by FROM public.transport_carrier_settings AS c`;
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
        RETURNING c.establishment_id::text AS establishment_id, c.rntrc, c.updated_at, c.updated_by`);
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
  };
  return store;
}
