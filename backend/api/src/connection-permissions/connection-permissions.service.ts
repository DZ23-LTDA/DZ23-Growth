/**
 * F7-K2: o que a pessoa vê e muda numa conexão. Tudo aqui é da tela, com sessão de pessoa (a rota garante).
 *
 * - Ver, desligar e pausar: a própria pessoa ou quem administra a empresa.
 * - Ligar mais funções: só a própria pessoa, até onde o perfil dela vai. Na chave, a pessoa responsável por ela.
 * - Limites, assistentes da empresa e limite da empresa: só quem administra.
 * - Aumentar qualquer poder pede entrada recente (15 minutos). Diminuir vale sempre.
 * O aumento é medido contra a linha travada: duas telas abertas não somam poder sem ninguém ver.
 */
import { PUBLIC_SCOPES } from '../../../shared/src/public-scopes.js';
import { businessDateOf } from '../../../shared/src/business-date.js';
import { readCompanyTimeZone } from '../companies/business-time-zone.js';
import { CATALOG_VERSION } from '../function-catalog/index.js';
import { ensureConnection, isCompanyStopped, readCompanySettings, readConnection, readDayUsage, saveCompanySettings, saveConnection } from './connection-permissions.repository.js';
import { choiceOf, groupOfPair, groupOptions, isConnectionPair, knownPairs, newsFor, offeredPairs, pairsForChoice } from './policy.js';
import { CONNECTION_CHOICES, ConnectionError, DEFAULT_LIMITS, type CompanySettings, type ConnectionCard, type ConnectionPair, type ConnectionPermission, type ConnectionScope, type ConnectionState } from './types.js';
import { databaseNow } from './usage.js';

import type { EffectiveAccess } from '../access-control/access.types.js';
import type { AuditHook } from '../audit-trail/index.js';
import type { DatabaseService, DatabaseTransaction } from '../database/index.js';
import type { CompanySettingsInput, ConnectionChoiceInput, PermissionsInput } from './schema.js';

export const TRUTH_TEXT = 'O DZ23 não tem como saber se foi você ou a IA que confirmou uma ação. O que protege a sua empresa é o que você marcar aqui, os limites e o histórico. Você pode desligar a qualquer momento.';
export const KEY_TEXT = 'Com uma chave de API, o próprio programa confirma as ações, sem ninguém olhar. Ligue só o que ele precisa.';
const CHOICE_LABELS = { consultar: 'Só consultar', dia_a_dia: 'Dia a dia', tudo: 'Tudo o que você pode' } as const;

export interface ConnectionViewer extends ConnectionScope {
  userId: string;
  /** Dono ou administrador que edita as configurações. */
  admin: boolean;
  access: EffectiveAccess;
  /** Entrou no DZ23 há no máximo 15 minutos. */
  recentSession: boolean;
}

/** As opções de uma conexão, iguais na autorização e na tela dela. */
export function connectionOptions(cards: readonly ConnectionCard[], userId: string, access: EffectiveAccess) {
  const offered = offeredPairs(cards, userId, access);
  return {
    choices: CONNECTION_CHOICES.map((choice) => ({ choice, label: CHOICE_LABELS[choice], allowed: pairsForChoice(choice, offered) })),
    groups: groupOptions(cards, userId, access),
    catalogVersion: CATALOG_VERSION,
  };
}

/** O que a pessoa escolheu ao autorizar. Sem escolha: só consultar. Lança se marcou o que não existe ou o perfil não alcança. */
export function chosenPairs(input: ConnectionChoiceInput | undefined, cards: readonly ConnectionCard[], userId: string, access: EffectiveAccess): ConnectionPair[] {
  const offered = offeredPairs(cards, userId, access);
  if (!input?.allowed) return pairsForChoice(input?.choice ?? 'consultar', offered);
  const pairs = existingPairs(input.allowed, cards);
  if (!pairs.every((pair) => offered.includes(pair))) throw new ConnectionError('CONNECTION_ABOVE_PROFILE');
  return pairs;
}

function existingPairs(wanted: readonly string[], cards: readonly ConnectionCard[]): ConnectionPair[] {
  const known = new Set<string>(knownPairs(cards));
  const pairs = [...new Set(wanted)].sort().filter(isConnectionPair);
  if (pairs.length !== new Set(wanted).size || !pairs.every((pair) => known.has(pair))) throw new ConnectionError('CONNECTION_FUNCTION_UNKNOWN');
  return pairs;
}

/** O que muda e se isso aumenta o poder da conexão. */
export function nextPermission(state: ConnectionState, input: PermissionsInput, viewer: ConnectionViewer, cards: readonly ConnectionCard[], currentVersion = CATALOG_VERSION): { next: ConnectionPermission; increases: boolean } {
  const own = viewer.userId === state.ownerId;
  let allowed = [...state.allowed];
  if (input.choice !== undefined || input.allowed !== undefined) {
    // Quem não é a pessoa da conexão só escolhe entre o que já está ligado.
    const offered = own ? offeredPairs(cards, viewer.userId, viewer.access) : [...state.allowed].sort();
    allowed = input.choice !== undefined ? pairsForChoice(input.choice, offered) : existingPairs(input.allowed ?? [], [...cards]);
    const added = allowed.filter((pair) => !state.allowed.includes(pair));
    if (added.length > 0 && !own) throw new ConnectionError('CONNECTION_OWNER_ONLY');
    if (!added.every((pair) => offered.includes(pair))) throw new ConnectionError('CONNECTION_ABOVE_PROFILE');
  }
  const widened = allowed.some((pair) => !state.allowed.includes(pair));

  // Primeira escolha: a pessoa está vendo o catálogo de agora. Depois, só ela sobe a versão, e com um clique próprio.
  const catalogVersion = input.catalogVersion ?? (state.allowed.length === 0 && allowed.length > 0 ? currentVersion : state.catalogVersion);
  if (catalogVersion > currentVersion || catalogVersion < state.catalogVersion) throw new ConnectionError('CONNECTION_CATALOG_CHANGED');
  const raised = catalogVersion > state.catalogVersion;
  if (raised && !own) throw new ConnectionError('CONNECTION_OWNER_ONLY');

  const limits = { ...state.limits };
  let loosened = false;
  for (const name of Object.keys(DEFAULT_LIMITS) as (keyof typeof limits)[]) {
    const value = input.limits?.[name];
    if (value === undefined || value === limits[name]) continue;
    if (!viewer.admin) throw new ConnectionError('CONNECTION_ADMIN_REQUIRED');
    loosened ||= value > limits[name];
    limits[name] = value;
  }
  return { next: { allowed, catalogVersion, limits }, increases: widened || raised || loosened };
}

export class ConnectionPermissionsService {
  constructor(private readonly deps: { database: Pick<DatabaseService, 'withTenantScope'>; cards: () => readonly ConnectionCard[] }) {}

  view(viewer: ConnectionViewer, id: string) {
    return this.inScope(viewer, async (tx) => this.present(tx, viewer, await this.find(tx, viewer, id, false)));
  }

  change(viewer: ConnectionViewer, id: string, input: PermissionsInput, audit: AuditHook) {
    return this.inScope(viewer, async (tx) => {
      const state = await this.find(tx, viewer, id, true);
      const { next, increases } = nextPermission(state, input, viewer, this.deps.cards());
      if (increases && !viewer.recentSession) throw new ConnectionError('CONNECTION_SESSION_NOT_RECENT');
      await saveConnection(tx, state, { ...next, pausedAt: state.pausedAt, pausedBy: state.pausedBy }, viewer.userId);
      await audit([event(state, 'connection.permissions.update', `Mudou o que a conexão "${state.name}" pode.`, picture(state), picture(next))], tx);
      return this.present(tx, viewer, await this.find(tx, viewer, id, false));
    });
  }

  /** Vale na chamada seguinte, em toda instância, e para o que já estava preparado. */
  pause(viewer: ConnectionViewer, id: string, audit: AuditHook) {
    return this.inScope(viewer, async (tx) => {
      const state = await this.find(tx, viewer, id, true);
      if (!state.pausedAt) {
        const pausedAt = await databaseNow(tx);
        await saveConnection(tx, state, { ...state, pausedAt, pausedBy: viewer.userId }, viewer.userId);
        await audit([event(state, 'connection.pause', `Pausou a conexão "${state.name}".`, { paused: false }, { paused: true })], tx);
      }
      return this.present(tx, viewer, await this.find(tx, viewer, id, false));
    });
  }

  resume(viewer: ConnectionViewer, id: string, audit: AuditHook) {
    return this.inScope(viewer, async (tx) => {
      const state = await this.find(tx, viewer, id, true);
      if (state.pausedAt) {
        // Quem administra pausou: a própria pessoa não desfaz.
        if (state.pausedBy !== viewer.userId && !viewer.admin) throw new ConnectionError('CONNECTION_ADMIN_REQUIRED');
        if (!viewer.recentSession) throw new ConnectionError('CONNECTION_SESSION_NOT_RECENT');
        await saveConnection(tx, state, { ...state, pausedAt: null, pausedBy: null }, viewer.userId);
        await audit([event(state, 'connection.resume', `Retomou a conexão "${state.name}".`, { paused: true }, { paused: false })], tx);
      }
      return this.present(tx, viewer, await this.find(tx, viewer, id, false));
    });
  }

  async companySettings(viewer: ConnectionViewer): Promise<CompanySettings> {
    if (!viewer.admin) throw new ConnectionError('CONNECTION_ADMIN_REQUIRED');
    return this.inScope(viewer, (tx) => readCompanySettings(tx, viewer, false));
  }

  async changeCompanySettings(viewer: ConnectionViewer, input: CompanySettingsInput, audit: AuditHook): Promise<CompanySettings> {
    if (!viewer.admin) throw new ConnectionError('CONNECTION_ADMIN_REQUIRED');
    return this.inScope(viewer, async (tx) => {
      const before = await readCompanySettings(tx, viewer, true);
      const after: CompanySettings = { mcpEnabled: input.mcpEnabled ?? before.mcpEnabled, dayCents: input.dayCents ?? before.dayCents };
      if (((after.mcpEnabled && !before.mcpEnabled) || after.dayCents > before.dayCents) && !viewer.recentSession) throw new ConnectionError('CONNECTION_SESSION_NOT_RECENT');
      await saveCompanySettings(tx, viewer, after, viewer.userId);
      await audit([{ action: 'connection.company.update', resource: 'connection', recordId: viewer.companyId, summary: 'Mudou os assistentes de IA ou o limite do dia da empresa.', before: { ...before }, after: { ...after } }], tx);
      return after;
    });
  }

  private inScope<T>({ tenantId, companyId }: ConnectionScope, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    return this.deps.database.withTenantScope({ tenantId, companyId }, work);
  }

  /** De outra pessoa, desfeita ou inexistente: o mesmo 404. */
  private async find(tx: DatabaseTransaction, viewer: ConnectionViewer, id: string, lock: boolean): Promise<ConnectionState> {
    const visible = (state: ConnectionState | undefined): ConnectionState => {
      if (!state || state.closed || (state.ownerId !== viewer.userId && !viewer.admin)) throw new ConnectionError('CONNECTION_NOT_FOUND');
      return state;
    };
    const seen = visible(await readConnection(tx, viewer, id, false));
    if (!lock) return seen;
    await ensureConnection(tx, seen, viewer.userId);
    return visible(await readConnection(tx, viewer, id, true));
  }

  private async present(tx: DatabaseTransaction, viewer: ConnectionViewer, state: ConnectionState) {
    const cards = this.deps.cards();
    const own = state.ownerId === viewer.userId;
    const company = await readCompanySettings(tx, viewer, false);
    const day = businessDateOf(await databaseNow(tx), await readCompanyTimeZone(tx, viewer));
    const { companyCents, ...used } = await readDayUsage(tx, viewer, state.id, day);
    const offered = own ? offeredPairs(cards, viewer.userId, viewer.access) : [...state.allowed].sort();
    return {
      id: state.id, kind: state.kind, name: state.name, ownerId: state.ownerId, resource: state.resource, configured: state.configured,
      paused: state.pausedAt !== null, pausedAt: state.pausedAt, pausedBy: state.pausedBy,
      choice: state.allowed.length === 0 ? null : choiceOf(state.allowed, offered), allowed: state.allowed, groupsOn: [...new Set(state.allowed.map(groupOfPair))].map((group) => PUBLIC_SCOPES[`grupo:${group}`].label),
      // As opções são da própria pessoa: quem administra não vê o perfil dela por aqui, só desliga.
      options: own ? connectionOptions(cards, viewer.userId, viewer.access) : null,
      catalogVersion: state.catalogVersion, news: newsFor(state, cards).map(({ key, title, groups, area }) => ({ key, title, groups, area })),
      limits: state.limits, usedToday: { day, ...used }, company: { mcpEnabled: company.mcpEnabled, dayCents: company.dayCents, stopped: await isCompanyStopped(tx, viewer), ...(viewer.admin ? { usedTodayCents: companyCents } : {}) },
      can: { addFunctions: own, changeLimits: viewer.admin, resume: state.pausedAt !== null && (viewer.admin || state.pausedBy === viewer.userId) },
      recentSession: viewer.recentSession, truth: TRUTH_TEXT, ...(state.kind === 'chave' ? { warning: KEY_TEXT } : {}),
    };
  }
}

const picture = ({ allowed, catalogVersion, limits }: ConnectionPermission): Record<string, unknown> => ({ allowed: [...allowed], catalogVersion, ...limits });

function event(state: ConnectionState, action: string, summary: string, before: Record<string, unknown>, after: Record<string, unknown>) {
  return { action, resource: 'connection', recordId: state.id, summary, before, after };
}
