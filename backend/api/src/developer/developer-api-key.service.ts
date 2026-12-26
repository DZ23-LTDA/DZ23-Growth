import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import type { DeveloperApiKeyChange, DeveloperApiKeyRepository } from './developer-api-key.repository.js';
import type { DatabaseTransaction } from '../database/index.js';
import type {
  DeveloperApiKeyAuditEvent,
  DeveloperApiKeyEnvironment,
  DeveloperApiKeyPermission,
  DeveloperApiKeyPrincipal,
  DeveloperApiKeyRecord,
  DeveloperApiKeyScope,
  DeveloperApiKeyUsageKind,
} from './developer-api-key.types.js';

export class DeveloperApiKeyError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'DeveloperApiKeyError';
  }
}

/** Janela em que o uso da chave não é gravado de novo. */
const USE_RECORD_INTERVAL_MS = 60_000;

/** R-F7-67: grava na trilha, na transação da mudança, quem respondia pela chave e quem passou a responder. */
export type RecordResponsibleChange = (change: DeveloperApiKeyChange, transaction?: DatabaseTransaction) => Promise<void>;

export class DeveloperApiKeyService {
  private repository: DeveloperApiKeyRepository | undefined;
  constructor(private readonly factory: { create(): Promise<DeveloperApiKeyRepository> }) {}

  async list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]> { return (await this.repo()).list(scope); }

  async create(input: DeveloperApiKeyScope & {
    actorId: string; requestId: string; name: string; description?: string;
    environment: DeveloperApiKeyEnvironment; permissions: DeveloperApiKeyPermission[];
    expiresAt?: Date; ipAllowlist: string[];
    /** Sem dizer, é assistente: o limite menor. */
    usageKind?: DeveloperApiKeyUsageKind;
    /** F7-K2: grava o que a conexão pode, na transação da chave. */
    connection?: (record: DeveloperApiKeyRecord, transaction?: DatabaseTransaction) => Promise<void>;
  }): Promise<{ record: DeveloperApiKeyRecord; oneTimeToken: string }> {
    const token = makeToken(input.environment);
    const now = new Date();
    const record: DeveloperApiKeyRecord = {
      id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId,
      name: input.name, ...(input.description ? { description: input.description } : {}),
      environment: input.environment, prefix: token.prefix, maskedToken: token.masked,
      tokenDigest: digest(token.full), permissions: [...input.permissions], ipAllowlist: normalizeAllowlist(input.ipAllowlist),
      active: true, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdBy: input.actorId, secretHeldBy: input.actorId, usageKind: input.usageKind ?? 'ia', updatedBy: input.actorId, createdAt: now, updatedAt: now,
    };
    const created = await (await this.repo()).create(record, auditFor(record, input.requestId, 'key.created', 'success', input.actorId), async (transaction) => { await input.connection?.(record, transaction); });
    return { record: created, oneTimeToken: token.full };
  }

  /**
   * Só quem tem o segredo muda o que a chave pode; outra pessoa gira a chave antes (R-F7-75). Conferido com a linha presa: um giro ao mesmo tempo
   * não deixa passar. R-F7-67: quem muda responde pela chave; os outros campos não trocam o responsável.
   */
  async update(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string; recordResponsible?: RecordResponsibleChange; patch: Partial<Pick<DeveloperApiKeyRecord, 'name' | 'description' | 'permissions' | 'expiresAt' | 'ipAllowlist'>> }): Promise<DeveloperApiKeyRecord | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    const patch = { ...input.patch, ...(input.patch.ipAllowlist ? { ipAllowlist: normalizeAllowlist(input.patch.ipAllowlist) } : {}), updatedBy: input.actorId, updatedAt: new Date() };
    const { permissions } = input.patch;
    return (await this.repo()).update({
      scope: input, id: input.id, audit: auditFor(current, input.requestId, 'key.updated', 'success', input.actorId), withChange: responsibleGuard(input.recordResponsible),
      patch: (locked) => {
        if (!permissions || samePermissions(permissions, locked.permissions)) return patch;
        if (locked.secretHeldBy !== input.actorId) {
          throw new DeveloperApiKeyError('DEVELOPER_API_KEY_ROTATE_REQUIRED', 'O segredo desta chave está com outra pessoa. Para mudar o que a chave pode, gere antes um segredo novo para ela: o antigo deixa de valer.', 409);
        }
        return { ...patch, createdBy: input.actorId };
      },
    });
  }

  async toggle(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string }): Promise<DeveloperApiKeyRecord | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    return (await this.repo()).update({ scope: input, id: input.id, patch: (locked) => ({ active: !locked.active, updatedBy: input.actorId, updatedAt: new Date() }), audit: auditFor(current, input.requestId, 'key.toggled', 'success', input.actorId) });
  }

  /** R-F7-67: o segredo novo sai para quem girou, então a chave passa a valer pelo acesso dessa pessoa. */
  async rotate(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string; recordResponsible?: RecordResponsibleChange }): Promise<{ record: DeveloperApiKeyRecord; oneTimeToken: string } | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    const token = makeToken(current.environment);
    const record = await (await this.repo()).update({ scope: input, id: input.id, patch: () => ({ prefix: token.prefix, maskedToken: token.masked, tokenDigest: digest(token.full), active: true, createdBy: input.actorId, secretHeldBy: input.actorId, updatedBy: input.actorId, updatedAt: new Date() }), audit: auditFor(current, input.requestId, 'key.rotated', 'success', input.actorId), withChange: responsibleGuard(input.recordResponsible) });
    return record ? { record, oneTimeToken: token.full } : undefined;
  }

  async revoke(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string }): Promise<boolean> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return false;
    const record = await (await this.repo()).update({ scope: input, id: input.id, patch: () => ({ active: false, updatedBy: input.actorId, updatedAt: new Date() }), audit: auditFor(current, input.requestId, 'key.revoked', 'success', input.actorId) });
    return Boolean(record);
  }

  async authenticate(input: { token?: string; sourceIp: string; permission: DeveloperApiKeyPermission; requestId: string }): Promise<DeveloperApiKeyPrincipal> {
    const token = input.token?.trim();
    const sourceIpHash = digest(input.sourceIp || 'unknown');
    if (!token) return this.denyUnknown(input.requestId, sourceIpHash, 'DEVELOPER_API_KEY_REQUIRED', input.permission);
    const record = await (await this.repo()).findByDigest(digest(token));
    if (!record || !safeDigestEqual(record.tokenDigest, digest(token))) return this.denyUnknown(input.requestId, sourceIpHash, 'DEVELOPER_API_KEY_INVALID', input.permission);
    if (!record.active) return this.deny(record, input, sourceIpHash, 'DEVELOPER_API_KEY_REVOKED');
    if (record.expiresAt && record.expiresAt.getTime() <= Date.now()) return this.deny(record, input, sourceIpHash, 'DEVELOPER_API_KEY_EXPIRED');
    if (!record.permissions.includes(input.permission)) return this.deny(record, input, sourceIpHash, 'DEVELOPER_API_KEY_PERMISSION_DENIED');
    if (!ipAllowed(input.sourceIp, record.ipAllowlist)) return this.deny(record, input, sourceIpHash, 'DEVELOPER_API_KEY_IP_DENIED');
    const usedAt = new Date();
    await (await this.repo()).recordAuthentication({ record, usedAt, audit: { ...auditFor(record, input.requestId, 'key.authenticated', 'success'), permission: input.permission, sourceIpHash } });
    return { apiKeyId: record.id, tenantId: record.tenantId, companyId: record.companyId, environment: record.environment, permissions: [...record.permissions] };
  }

  /** F7-C2 (R-F7-63): as chaves valem por quem responde por elas (`createdBy`: quem criou, ou quem girou ou mudou as permissões por último). A tela avisa quantas param antes de a pessoa sair da empresa (F7-D6). */
  async countActiveByCreator(scope: DeveloperApiKeyScope, createdBy: string): Promise<number> {
    return (await this.repo()).countActiveByCreator(scope, createdBy, new Date());
  }

  /** API v1: acha a chave pelo resumo. Só localiza: quem chama confere `refusalOf`, a pessoa e o perfil. */
  async identify(token: string): Promise<DeveloperApiKeyRecord | undefined> {
    const tokenDigest = digest(token);
    const record = await (await this.repo()).findByDigest(tokenDigest);
    return record && safeDigestEqual(record.tokenDigest, tokenDigest) ? record : undefined;
  }

  /** API v1: por que a chave em si não serve agora; `null` = serve. */
  refusalOf(record: DeveloperApiKeyRecord, sourceIp: string, now: Date): 'revogada' | 'vencida' | 'endereco' | null {
    if (!record.active) return 'revogada';
    if (record.expiresAt && record.expiresAt.getTime() <= now.getTime()) return 'vencida';
    return ipAllowed(sourceIp, record.ipAllowlist) ? null : 'endereco';
  }

  /** API v1: a recusa na trilha. Sem `record`, a chave não existe e a linha não leva empresa. */
  async recordRefusal(input: { record: DeveloperApiKeyRecord | undefined; code: string; permission: DeveloperApiKeyPermission | undefined; sourceIp: string; requestId: string }): Promise<void> {
    const common = { reasonCode: input.code, ...(input.permission ? { permission: input.permission } : {}), sourceIpHash: digest(input.sourceIp || 'unknown') };
    await (await this.repo()).recordAudit(input.record
      ? { ...auditFor(input.record, input.requestId, 'key.denied', 'denied'), ...common }
      : { id: randomUUID(), action: 'key.denied', outcome: 'denied', requestId: input.requestId, occurredAt: new Date(), ...common });
  }

  /** API v1: "usada pela última vez" e a linha de uso na trilha, no máximo uma vez por minuto para não gravar a cada chamada. */
  async recordUse(input: { record: DeveloperApiKeyRecord; permission: DeveloperApiKeyPermission; sourceIp: string; requestId: string; now: Date }): Promise<void> {
    const { record, now } = input;
    if (record.lastUsedAt && now.getTime() - record.lastUsedAt.getTime() < USE_RECORD_INTERVAL_MS) return;
    await (await this.repo()).recordAuthentication({
      record, usedAt: now, audit: { ...auditFor(record, input.requestId, 'key.authenticated', 'success'), permission: input.permission, sourceIpHash: digest(input.sourceIp || 'unknown') },
    });
  }

  async denyChannelScope(input: { principal: DeveloperApiKeyPrincipal; requestId: string; sourceIp: string; channelKey: string; routeScope?: DeveloperApiKeyScope }): Promise<never> {
    await (await this.repo()).recordAudit({ id: randomUUID(), tenantId: input.principal.tenantId, companyId: input.principal.companyId, apiKeyId: input.principal.apiKeyId, action: 'key.denied', outcome: 'denied', reasonCode: 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED', requestId: input.requestId, permission: 'sofia:message', sourceIpHash: digest(input.sourceIp || 'unknown'), channelKeyHash: digest(input.channelKey), ...(input.routeScope ? { routeTenantId: input.routeScope.tenantId, routeCompanyId: input.routeScope.companyId } : {}), occurredAt: new Date() });
    throw new DeveloperApiKeyError('DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED', 'API key cannot access this channel.', 403);
  }

  async shutdown(): Promise<void> { await this.repository?.shutdown(); this.repository = undefined; }

  private async deny(record: DeveloperApiKeyRecord, input: { requestId: string; permission: DeveloperApiKeyPermission }, sourceIpHash: string, code: string): Promise<never> {
    await (await this.repo()).recordAudit({ ...auditFor(record, input.requestId, 'key.denied', 'denied'), reasonCode: code, permission: input.permission, sourceIpHash });
    throw new DeveloperApiKeyError(code, 'API key authorization denied.', 403);
  }

  private async denyUnknown(requestId: string, sourceIpHash: string, code: string, permission: DeveloperApiKeyPermission): Promise<never> {
    await (await this.repo()).recordAudit({ id: randomUUID(), action: 'key.denied', outcome: 'denied', reasonCode: code, requestId, permission, sourceIpHash, occurredAt: new Date() });
    throw new DeveloperApiKeyError(code, 'API key authentication failed.', 401);
  }

  private async repo(): Promise<DeveloperApiKeyRepository> { return this.repository ??= await this.factory.create(); }
}

/** Sem quem grave a trilha, a troca de responsável não acontece. */
function responsibleGuard(record: RecordResponsibleChange | undefined): RecordResponsibleChange {
  return async (change, transaction) => {
    if (change.before.createdBy === change.after.createdBy) return;
    if (!record) throw new Error('DEVELOPER_API_KEY_RESPONSIBLE_AUDIT_REQUIRED');
    await record(change, transaction);
  };
}

function samePermissions(left: readonly DeveloperApiKeyPermission[], right: readonly DeveloperApiKeyPermission[]): boolean {
  const [a, b] = [new Set(left), new Set(right)];
  return a.size === b.size && [...a].every((permission) => b.has(permission));
}

function auditFor(record: DeveloperApiKeyRecord, requestId: string, action: DeveloperApiKeyAuditEvent['action'], outcome: DeveloperApiKeyAuditEvent['outcome'], actorId?: string): DeveloperApiKeyAuditEvent {
  return { id: randomUUID(), tenantId: record.tenantId, companyId: record.companyId, apiKeyId: record.id, ...(actorId ? { actorId } : {}), action, outcome, requestId, occurredAt: new Date() };
}

function makeToken(environment: DeveloperApiKeyEnvironment) { const prefix = environment === 'production' ? 'dz23_live_' : 'dz23_test_'; const body = randomBytes(32).toString('base64url'); return { full: `${prefix}${body}`, prefix, masked: `${prefix}${'•'.repeat(20)}${body.slice(-4)}` }; }
function digest(value: string): string { return createHash('sha256').update(value).digest('hex'); }
function safeDigestEqual(left: string, right: string): boolean { const a = Buffer.from(left); const b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }

function normalizeAllowlist(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean).map((value) => {
    const [address, prefix] = value.split('/');
    const family = address ? isIP(address) : 0;
    if (!family || (prefix !== undefined && (family !== 4 || !/^\d{1,2}$/u.test(prefix) || Number(prefix) > 32))) throw new DeveloperApiKeyError('DEVELOPER_API_KEY_IP_ALLOWLIST_INVALID', 'IP allowlist contains an invalid address or supported IPv4 CIDR.', 400);
    return prefix === undefined ? address! : `${address}/${Number(prefix)}`;
  }))];
}

function ipAllowed(sourceIp: string, allowlist: string[]): boolean {
  if (allowlist.length === 0) return true;
  const normalized = sourceIp.replace(/^::ffff:/u, '');
  return allowlist.some((entry) => entry.includes('/') ? cidrContains(entry, normalized) : entry === normalized || entry === sourceIp);
}

function cidrContains(cidr: string, address: string): boolean {
  const [network, prefixText] = cidr.split('/');
  if (!network || !prefixText || isIP(network) !== 4 || isIP(address) !== 4) return false;
  const prefix = Number(prefixText); const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4(network) & mask) === (ipv4(address) & mask);
}
function ipv4(value: string): number { return value.split('.').reduce((result, part) => ((result << 8) | Number(part)) >>> 0, 0); }
