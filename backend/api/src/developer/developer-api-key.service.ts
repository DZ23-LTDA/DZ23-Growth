import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

import type { DeveloperApiKeyRepository } from './developer-api-key.repository.js';
import type {
  DeveloperApiKeyAuditEvent,
  DeveloperApiKeyEnvironment,
  DeveloperApiKeyPermission,
  DeveloperApiKeyPrincipal,
  DeveloperApiKeyRecord,
  DeveloperApiKeyScope,
} from './developer-api-key.types.js';

export class DeveloperApiKeyError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode: number) {
    super(message);
    this.name = 'DeveloperApiKeyError';
  }
}

export class DeveloperApiKeyService {
  private repository: DeveloperApiKeyRepository | undefined;
  private creatorCheck: ((userId: string) => Promise<boolean>) | undefined;
  constructor(private readonly factory: { create(): Promise<DeveloperApiKeyRepository> }) {}

  /** A chave age por quem a criou: enquanto essa pessoa não puder usar o sistema, a chave também não pode. */
  setCreatorCheck(check: (userId: string) => Promise<boolean>): void { this.creatorCheck = check; }

  async list(scope: DeveloperApiKeyScope): Promise<DeveloperApiKeyRecord[]> { return (await this.repo()).list(scope); }

  async create(input: DeveloperApiKeyScope & {
    actorId: string; requestId: string; name: string; description?: string;
    environment: DeveloperApiKeyEnvironment; permissions: DeveloperApiKeyPermission[];
    expiresAt?: Date; ipAllowlist: string[];
  }): Promise<{ record: DeveloperApiKeyRecord; oneTimeToken: string }> {
    const token = makeToken(input.environment);
    const now = new Date();
    const record: DeveloperApiKeyRecord = {
      id: randomUUID(), tenantId: input.tenantId, companyId: input.companyId,
      name: input.name, ...(input.description ? { description: input.description } : {}),
      environment: input.environment, prefix: token.prefix, maskedToken: token.masked,
      tokenDigest: digest(token.full), permissions: [...input.permissions], ipAllowlist: normalizeAllowlist(input.ipAllowlist),
      active: true, ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdBy: input.actorId, updatedBy: input.actorId, createdAt: now, updatedAt: now,
    };
    const created = await (await this.repo()).create(record, auditFor(record, input.requestId, 'key.created', 'success', input.actorId));
    return { record: created, oneTimeToken: token.full };
  }

  async update(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string; patch: Partial<Pick<DeveloperApiKeyRecord, 'name' | 'description' | 'permissions' | 'expiresAt' | 'ipAllowlist'>> }): Promise<DeveloperApiKeyRecord | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    const patch = { ...input.patch, ...(input.patch.ipAllowlist ? { ipAllowlist: normalizeAllowlist(input.patch.ipAllowlist) } : {}), updatedBy: input.actorId, updatedAt: new Date() };
    return (await this.repo()).update({ scope: input, id: input.id, patch, audit: auditFor(current, input.requestId, 'key.updated', 'success', input.actorId) });
  }

  /** `active` = o estado pedido; sem ele, inverte (clientes antigos). */
  async toggle(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string; active?: boolean | undefined; byOwner?: boolean }): Promise<DeveloperApiKeyRecord | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    const active = input.active ?? !current.active;
    return (await this.repo()).update({ scope: input, id: input.id, patch: { active, ...(active ? releasedBy(current, input.byOwner) : {}), updatedBy: input.actorId, updatedAt: new Date() }, audit: auditFor(current, input.requestId, 'key.toggled', 'success', input.actorId) });
  }

  async rotate(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string; byOwner?: boolean }): Promise<{ record: DeveloperApiKeyRecord; oneTimeToken: string } | undefined> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return undefined;
    const released = releasedBy(current, input.byOwner);
    const token = makeToken(current.environment);
    const record = await (await this.repo()).update({ scope: input, id: input.id, patch: { prefix: token.prefix, maskedToken: token.masked, tokenDigest: digest(token.full), active: true, ...released, createdBy: input.actorId, updatedBy: input.actorId, updatedAt: new Date() }, audit: auditFor(current, input.requestId, 'key.rotated', 'success', input.actorId) });
    return record ? { record, oneTimeToken: token.full } : undefined;
  }

  async revoke(input: DeveloperApiKeyScope & { id: string; actorId: string; requestId: string }): Promise<boolean> {
    const current = await (await this.repo()).findById(input, input.id);
    if (!current) return false;
    const record = await (await this.repo()).update({ scope: input, id: input.id, patch: { active: false, updatedBy: input.actorId, updatedAt: new Date() }, audit: auditFor(current, input.requestId, 'key.revoked', 'success', input.actorId) });
    return Boolean(record);
  }

  /** Desliga as chaves ativas da empresa cujo segredo essa pessoa conhece (criou, ou renovou por último). */
  async revokeCreatedBy(input: DeveloperApiKeyScope & { userId: string; actorId: string; requestId: string }): Promise<number> {
    const keys = (await this.list(input)).filter((key) => key.active && key.createdBy === input.userId);
    for (const key of keys) await this.revoke({ tenantId: input.tenantId, companyId: input.companyId, id: key.id, actorId: input.actorId, requestId: input.requestId });
    return keys.length;
  }

  /** As chaves ativas que a pessoa criou, ou renovou por último, em todas as empresas dela. */
  async listActiveCreatedBy(userId: string): Promise<DeveloperApiKeyRecord[]> { return (await this.repo()).listActiveCreatedBy(userId); }

  /**
   * Desliga as chaves ativas da pessoa em todas as empresas. Na recuperação da conta, cada uma espera o dono da empresa confirmar; na troca da
   * própria senha, ficam ligadas as que ela escolheu manter.
   */
  async suspendAllCreatedBy(input: { userId: string; requestId: string; reason: 'ACCOUNT_RECOVERY' } | { userId: string; requestId: string; reason: 'PASSWORD_CHANGED'; keep: readonly string[] }): Promise<Array<{ name: string; maskedToken: string }>> {
    const repository = await this.repo();
    const keep = new Set(input.reason === 'PASSWORD_CHANGED' ? input.keep : []);
    const keys = (await repository.listActiveCreatedBy(input.userId)).filter((key) => !keep.has(key.id));
    const now = new Date();
    for (const key of keys) {
      await repository.update({
        scope: { tenantId: key.tenantId, companyId: key.companyId },
        id: key.id,
        patch: { active: false, ...(input.reason === 'ACCOUNT_RECOVERY' ? { recoverySuspendedAt: now } : {}), updatedBy: input.userId, updatedAt: now },
        audit: { ...auditFor(key, input.requestId, 'key.revoked', 'success', input.userId), reasonCode: input.reason },
      });
    }
    return keys.map(({ name, maskedToken }) => ({ name, maskedToken }));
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
    if (this.creatorCheck) {
      const allowed = await this.creatorCheck(record.createdBy).catch(() => {
        throw new DeveloperApiKeyError('DEVELOPER_API_KEY_CHECK_UNAVAILABLE', 'API key could not be checked right now. Try again shortly.', 503);
      });
      if (!allowed) return this.deny(record, input, sourceIpHash, 'DEVELOPER_API_KEY_CREATOR_UNPROTECTED');
    }
    const usedAt = new Date();
    await (await this.repo()).recordAuthentication({ record, usedAt, audit: { ...auditFor(record, input.requestId, 'key.authenticated', 'success'), permission: input.permission, sourceIpHash } });
    return { apiKeyId: record.id, tenantId: record.tenantId, companyId: record.companyId, environment: record.environment, permissions: [...record.permissions] };
  }

  async denyChannelScope(input: { principal: DeveloperApiKeyPrincipal; requestId: string; sourceIp: string; channelKey: string; routeScope?: DeveloperApiKeyScope }): Promise<never> {
    await (await this.repo()).recordAudit({ id: randomUUID(), tenantId: input.principal.tenantId, companyId: input.principal.companyId, apiKeyId: input.principal.apiKeyId, action: 'key.denied', outcome: 'denied', reasonCode: 'DEVELOPER_API_KEY_CHANNEL_SCOPE_DENIED', requestId: input.requestId, permission: 'modules:read', sourceIpHash: digest(input.sourceIp || 'unknown'), channelKeyHash: digest(input.channelKey), ...(input.routeScope ? { routeTenantId: input.routeScope.tenantId, routeCompanyId: input.routeScope.companyId } : {}), occurredAt: new Date() });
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

/** A chave suspensa pela recuperação da conta só volta a valer pela mão do dono; religada, a marca sai. */
function releasedBy(record: DeveloperApiKeyRecord, byOwner: boolean | undefined): Pick<DeveloperApiKeyRecord, 'recoverySuspendedAt'> {
  if (record.recoverySuspendedAt && byOwner !== true) {
    throw new DeveloperApiKeyError('DEVELOPER_API_KEY_OWNER_REQUIRED', 'Esta chave foi suspensa quando a conta de quem a criou foi recuperada. Só o dono da empresa pode religá-la.', 403);
  }
  return { recoverySuspendedAt: undefined };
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
