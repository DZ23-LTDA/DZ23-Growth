/**
 * F7-A5: a mesma guarda em memória, para testes e desenvolvimento sem banco. Uma família por vez e tudo ou nada, como a
 * transação do Postgres. Nunca em produção (`createOAuthRepository` recusa).
 */
import { scopeDenial } from './scope-situation.js';

import type { NewConnection } from '../connection-permissions/index.js';
import type { OAuthFamily, OAuthGrantSummary, OAuthRepository } from './oauth.repository.js';
import type { OAuthDenial, ScopeSituation } from './scope-situation.js';
import type { OAuthAuditEvent, OAuthClientRecord, OAuthCodeRecord, OAuthGrantRecord, OAuthScope, OAuthTokenRecord } from './types.js';

interface State {
  clients: OAuthClientRecord[];
  grants: OAuthGrantRecord[];
  codes: OAuthCodeRecord[];
  tokens: OAuthTokenRecord[];
  events: OAuthAuditEvent[];
}

const sameScope = (left: OAuthScope, right: OAuthScope) => left.tenantId === right.tenantId && left.companyId === right.companyId;

export class InMemoryOAuthRepository implements OAuthRepository {
  state: State = { clients: [], grants: [], codes: [], tokens: [], events: [] };
  /** Sem banco não há vínculo para ler: o teste diz quem saiu. */
  personActive: (scope: OAuthScope, userId: string) => boolean = () => true;
  /** Situação da empresa e da conta: idem. */
  situation: (scope: OAuthScope) => ScopeSituation = () => ({ company: 'active', account: 'active' });
  /** F7-K2: o que cada conexão nasceu podendo, e as pausadas. */
  readonly connections: NewConnection[] = [];
  readonly paused = new Set<string>();
  private queue: Promise<unknown> = Promise.resolve();

  async findClient(scope: OAuthScope, clientId: string): Promise<OAuthClientRecord | undefined> {
    return copy(this.state.clients.find((client) => sameScope(client, scope) && client.clientId === clientId));
  }

  async createClient(client: OAuthClientRecord, event: OAuthAuditEvent): Promise<void> {
    this.state.clients.push(structuredClone(client));
    this.state.events.push({ ...event });
  }

  async disableClient(scope: OAuthScope, id: string, input: Parameters<OAuthRepository['disableClient']>[2]): Promise<boolean> {
    const client = this.state.clients.find((item) => sameScope(item, scope) && item.id === id);
    if (!client) return false;
    client.disabledAt ??= input.at;
    this.state.events.push(input.event(client));
    for (const grant of this.state.grants) if (sameScope(grant, scope) && grant.clientRef === id && !grant.revokedAt) await input.revoke(this.family(grant, client));
    return true;
  }

  async authorize({ client, grant, code, event, connection }: Parameters<OAuthRepository['authorize']>[0]): Promise<boolean> {
    let stored = this.state.clients.find((item) => sameScope(item, client) && item.clientId === client.clientId);
    if (stored?.disabledAt || (!stored && client.kind === 'cadastrado')) return false;
    if (!stored) this.state.clients.push(stored = structuredClone(client));
    else if (client.kind === 'cimd') Object.assign(stored, { name: client.name, redirectUris: [...client.redirectUris], refreshAllowed: client.refreshAllowed });
    this.state.grants.push({ ...structuredClone(grant), clientRef: stored.id });
    this.state.codes.push(structuredClone(code));
    this.state.events.push({ ...event });
    if (connection) {
      await connection.audit();
      this.connections.push(structuredClone(connection.record));
    }
    return true;
  }

  async connectionPaused(_scope: OAuthScope, connectionId: string): Promise<boolean> {
    return this.paused.has(connectionId);
  }

  async findCode(codeHash: string): Promise<OAuthCodeRecord | undefined> {
    return copy(this.state.codes.find((code) => code.codeHash === codeHash));
  }

  async findToken(tokenHash: string): Promise<OAuthTokenRecord | undefined> {
    return copy(this.state.tokens.find((token) => token.tokenHash === tokenHash));
  }

  async listGrants(scope: OAuthScope, userId?: string): Promise<OAuthGrantSummary[]> {
    return this.state.grants
      .filter((grant) => sameScope(grant, scope) && !grant.revokedAt && grant.lastUsedAt && (userId === undefined || grant.userId === userId))
      .sort((left, right) => right.lastUsedAt!.getTime() - left.lastUsedAt!.getTime())
      .map((grant) => ({ grant: structuredClone(grant), clientName: this.state.clients.find((client) => client.id === grant.clientRef)!.name }));
  }

  async scopeActive(scope: OAuthScope): Promise<boolean> {
    return await this.scopeDenial(scope) === null;
  }

  async scopeDenial(scope: OAuthScope): Promise<OAuthDenial | null> {
    return scopeDenial(this.situation(scope));
  }

  withFamily<T>(scope: OAuthScope, grantId: string, work: (family: OAuthFamily) => Promise<T>): Promise<T | undefined> {
    const run = async () => {
      const before = structuredClone(this.state);
      const grant = this.state.grants.find((item) => sameScope(item, scope) && item.id === grantId);
      const client = grant && this.state.clients.find((item) => item.id === grant.clientRef);
      if (!grant || !client) return undefined;
      try {
        return await work(this.family(grant, client));
      } catch (error) {
        this.state = before;
        throw error;
      }
    };
    const result = this.queue.then(run);
    this.queue = result.catch(() => undefined);
    return result;
  }

  private family(grant: OAuthGrantRecord, client: OAuthClientRecord): OAuthFamily {
    const { codes, tokens, events } = this.state;
    const family = tokens.filter((token) => token.familyId === grant.id);
    const revokeWhere = (at: Date, matches: (token: OAuthTokenRecord) => boolean) => {
      for (const token of family) if (!token.revokedAt && matches(token)) token.revokedAt = at;
    };
    const denial = (): OAuthDenial | null => (this.personActive(grant, grant.userId) ? scopeDenial(this.situation(grant)) : { ends: true, reason: 'pessoa_sem_acesso' });
    return {
      grant: structuredClone(grant),
      client: structuredClone(client),
      personActive: async () => denial() === null,
      denial: async () => denial(),
      lastRefusal: async () => {
        const last = events.filter((event) => event.grantId === grant.id).at(-1);
        return last?.outcome === 'recusado' ? last.reasonCode : null;
      },
      code: async (codeHash) => copy(codes.find((code) => code.grantId === grant.id && code.codeHash === codeHash)),
      token: async (tokenHash) => copy(family.find((token) => token.tokenHash === tokenHash)),
      markCodeUsed: async (codeId, at) => { mark(codes.find((code) => code.id === codeId), at); },
      markRefreshUsed: async (tokenId, at) => { mark(family.find((token) => token.id === tokenId && !token.revokedAt), at); },
      revokeAccessTokens: async (at) => revokeWhere(at, (token) => token.kind === 'acesso'),
      revokeToken: async (tokenId, at) => revokeWhere(at, (token) => token.id === tokenId),
      insertToken: async (token) => { tokens.push(structuredClone(token)); },
      touch: async (at) => { grant.lastUsedAt = at; },
      revoke: async (at) => { grant.revokedAt ??= at; revokeWhere(at, () => true); },
      audit: async (event) => { events.push({ ...event }); },
    };
  }
}

function mark(record: { usedAt: Date | null } | undefined, at: Date): void {
  if (!record || record.usedAt) throw new Error('OAUTH_STATE_CONFLICT');
  record.usedAt = at;
}

function copy<T>(value: T | undefined): T | undefined {
  return value === undefined ? undefined : structuredClone(value);
}
