import { and, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm';

import { companies, companyMemberships, tenantMemberships } from '../../membership/index.js';
import { billingOnboardingRequests, workspaces } from './provisioning.schema.js';
import { assignMemberPresetProfile, provisionCompanyAccessPresets } from '../../access-control/access.repository.js';
import { provisionFinanceDefaults } from '../../finance/setup/setup.repository.js';

import type { DatabaseService } from '../../database/index.js';
import type { DatabaseClient } from '../../database/connection/client.js';
import type { MembershipRole } from '../../membership/index.js';
import type {
  BillingOnboardingRecord,
  BillingProvisioningRepository,
  FirstAccessClaim,
  FirstAccessOutcome,
  ProvisioningRecordRef,
} from './provisioning.types.js';
import type { BillingOnboardingRequestRow } from './provisioning.schema.js';

export class DrizzleBillingProvisioningRepository implements BillingProvisioningRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly transactionClient?: DatabaseClient,
  ) {}

  inDatabase(database: DatabaseService): BillingProvisioningRepository {
    return new DrizzleBillingProvisioningRepository(database, database.getClient());
  }

  async withProvisioningLock<T>(
    input: { ownerEmail: string; checkoutSessionId: string },
    handler: (repository: BillingProvisioningRepository) => Promise<T>,
  ): Promise<T> {
    if (this.transactionClient) {
      return handler(this);
    }

    return this.database.transactions().run(async ({ client }) => {
      const db = client as DatabaseClient;
      await db.execute(sql`select pg_advisory_xact_lock(hashtext(${provisioningLockKey(input.ownerEmail)}))`);
      return handler(new DrizzleBillingProvisioningRepository(this.database, db));
    });
  }

  async findTenantBySlug(slug: string): Promise<ProvisioningRecordRef | undefined> {
    const result = await this.client().execute(sql`
      SELECT id, slug, name, status
      FROM find_provisioning_tenant_by_slug(${slug})
    `);
    const row = result.rows[0] as { id: string; slug: string; name: string; status: string } | undefined;
    return row ? tenantRef(row) : undefined;
  }

  async createTenant(input: { slug: string; name: string }): Promise<ProvisioningRecordRef> {
    const id = crypto.randomUUID();
    const result = await this.client().execute(sql`
      SELECT id, slug, name, status
      FROM create_provisioning_tenant(${id}::uuid, ${input.slug}, ${input.name})
    `);
    const row = result.rows[0] as { id: string; slug: string; name: string; status: string } | undefined;
    return tenantRef(required(row, 'TENANT_CREATE_FAILED'));
  }

  async findCompanyBySlug(tenantId: string, slug: string): Promise<ProvisioningRecordRef | undefined> {
    const [row] = await this.withTenantReadScope(tenantId, async (client) => client
      .select()
      .from(companies)
      .where(and(eq(companies.tenantId, tenantId), eq(companies.slug, slug)))
      .limit(1));
    return row ? companyRef(row) : undefined;
  }

  async createCompany(input: { tenantId: string; slug: string; name: string }): Promise<ProvisioningRecordRef> {
    const companyId = crypto.randomUUID();
    // F1-C3: a empresa nasce com os 8 perfis prontos, na mesma transação e no mesmo escopo.
    const [row] = await this.withTenantScope(input.tenantId, companyId, async (client) => {
      const inserted = await client
        .insert(companies)
        .values({
          id: companyId,
          tenantId: input.tenantId,
          slug: input.slug,
          name: input.name,
          status: 'active',
        })
        .returning();
      // F3-B1: padrões do financeiro (categorias, "Caixa da empresa", configurações) na mesma transação.
      await provisionFinanceDefaults(client, { tenantId: input.tenantId, companyId });
      await provisionCompanyAccessPresets(client, { tenantId: input.tenantId, companyId });
      return inserted;
    });
    return companyRef(required(row, 'COMPANY_CREATE_FAILED'));
  }

  async findUserByEmail(email: string): Promise<ProvisioningRecordRef | undefined> {
    const result = await this.client().execute(sql`
      SELECT id, name, status
      FROM lookup_user_by_email(${email})
    `);
    const row = result.rows[0] as { id: string; name: string; status: string } | undefined;
    return row ? userRef(row) : undefined;
  }

  async createPendingUser(input: { email: string; name: string }): Promise<ProvisioningRecordRef> {
    const result = await this.client().execute(sql`
      SELECT id, name, status
      FROM create_pending_user(
        ${crypto.randomUUID()}::uuid,
        ${input.email},
        ${input.name}
      )
    `);
    const row = result.rows[0] as { id: string; name: string; status: string } | undefined;
    return userRef(required(row, 'USER_CREATE_FAILED'));
  }

  async activateUser(userId: string): Promise<void> {
    const result = await this.client().execute(sql`
      SELECT id FROM activate_pending_user(${userId}::uuid)
    `);
    required(result.rows[0], 'USER_ACTIVATION_FAILED');
  }

  async restrictActiveMembershipsTo(input: { tenantId: string; companyId: string; userId: string }): Promise<void> {
    await this.client().execute(sql`
      SELECT restrict_active_memberships_to(
        ${input.userId},
        ${input.tenantId},
        ${input.companyId}
      )
    `);
  }

  async ensureTenantMembership(input: { tenantId: string; userId: string; role: MembershipRole }): Promise<void> {
    await this.withTenantReadScope(input.tenantId, async (client) => {
      const [existing] = await client.select().from(tenantMemberships).where(and(
        eq(tenantMemberships.tenantId, input.tenantId),
        eq(tenantMemberships.userId, input.userId),
      )).limit(1);
      if (existing) {
        await client.update(tenantMemberships).set({
          role: input.role,
          status: 'active',
          updatedAt: new Date(),
        }).where(and(
          eq(tenantMemberships.id, existing.id),
          eq(tenantMemberships.tenantId, input.tenantId),
          eq(tenantMemberships.userId, input.userId),
        ));
        return;
      }
      await client.insert(tenantMemberships).values({
        id: crypto.randomUUID(),
        tenantId: input.tenantId,
        userId: input.userId,
        role: input.role,
        status: 'active',
      });
    });
  }

  async ensureCompanyMembership(input: { tenantId: string; companyId: string; userId: string; role: MembershipRole }): Promise<void> {
    await this.withTenantScope(input.tenantId, input.companyId, async (client) => {
      const [existing] = await client.select().from(companyMemberships).where(and(
        eq(companyMemberships.tenantId, input.tenantId),
        eq(companyMemberships.companyId, input.companyId),
        eq(companyMemberships.userId, input.userId),
      )).limit(1);
      if (existing) {
        await client.update(companyMemberships).set({
          role: input.role,
          status: 'active',
          updatedAt: new Date(),
        }).where(and(
          eq(companyMemberships.id, existing.id),
          eq(companyMemberships.tenantId, input.tenantId),
          eq(companyMemberships.companyId, input.companyId),
          eq(companyMemberships.userId, input.userId),
        ));
        await assignMemberPresetProfile(client, { ...input, tenantRole: input.role, companyRole: input.role });
        return;
      }
      await client.insert(companyMemberships).values({
        id: crypto.randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId,
        userId: input.userId,
        role: input.role,
        status: 'active',
      });
      // F1-C3: o vínculo novo aponta para o perfil pronto do papel.
      await assignMemberPresetProfile(client, { ...input, tenantRole: input.role, companyRole: input.role });
    });
  }

  async ensureWorkspace(input: { tenantId: string; companyId: string; slug: string; name: string }): Promise<ProvisioningRecordRef> {
    return this.withTenantScope(input.tenantId, input.companyId, async (client) => {
      const [existing] = await client.select().from(workspaces).where(and(
        eq(workspaces.tenantId, input.tenantId),
        eq(workspaces.companyId, input.companyId),
      )).limit(1);
      if (existing) {
        return workspaceRef(existing);
      }
      const [row] = await client.insert(workspaces).values({
        id: crypto.randomUUID(),
        tenantId: input.tenantId,
        companyId: input.companyId,
        slug: input.slug,
        name: input.name,
        status: 'active',
        metadata: {},
      }).returning();
      return workspaceRef(required(row, 'WORKSPACE_CREATE_FAILED'));
    });
  }

  async getOnboardingByCheckoutSession(checkoutSessionId: string): Promise<BillingOnboardingRecord | undefined> {
    const [row] = await this.withOnboardingKeys({ checkoutSessionId }, (client) => client.select().from(billingOnboardingRequests).where(
      eq(billingOnboardingRequests.checkoutSessionId, checkoutSessionId),
    ).limit(1));
    return row ? onboardingFromRow(row) : undefined;
  }

  async getOpenOnboardingByOwnerEmail(ownerEmail: string): Promise<BillingOnboardingRecord | undefined> {
    const [row] = await this.withOnboardingKeys({ ownerEmail }, (client) => client.select().from(billingOnboardingRequests).where(and(
      eq(billingOnboardingRequests.ownerEmail, ownerEmail),
      inArray(billingOnboardingRequests.status, openOnboardingStatuses),
    )).limit(1));
    return row ? onboardingFromRow(row) : undefined;
  }

  async getOnboardingBySetupTokenHash(setupTokenHash: string): Promise<BillingOnboardingRecord | undefined> {
    const [row] = await this.withOnboardingKeys({ setupTokenHash }, (client) => client.select().from(billingOnboardingRequests).where(
      eq(billingOnboardingRequests.setupTokenHash, setupTokenHash),
    ).limit(1));
    return row ? onboardingFromRow(row) : undefined;
  }

  async saveOnboardingRequest(record: BillingOnboardingRecord): Promise<BillingOnboardingRecord> {
    const values = onboardingToInsert(record);
    const [row] = await this.withOnboardingKeys({ checkoutSessionId: record.checkoutSessionId }, async (client) => {
      const [existing] = await client.select().from(billingOnboardingRequests).where(
        eq(billingOnboardingRequests.checkoutSessionId, record.checkoutSessionId),
      ).limit(1);
      return existing
        ? client.update(billingOnboardingRequests).set({
          ...values,
          id: existing.id,
          updatedAt: new Date(),
        }).where(eq(billingOnboardingRequests.id, existing.id)).returning()
        : client.insert(billingOnboardingRequests).values(values).returning();
    });
    return onboardingFromRow(required(row, 'ONBOARDING_SAVE_FAILED'));
  }

  async claimFirstAccessEmail(input: FirstAccessClaim): Promise<BillingOnboardingRecord | undefined> {
    const { emailStatus, updatedAt } = billingOnboardingRequests;
    const [row] = await this.withTenantScope(input.tenantId, input.companyId, (client) => client.update(billingOnboardingRequests).set({
      setupTokenHash: input.setupTokenHash,
      setupTokenExpiresAt: input.setupTokenExpiresAt,
      emailStatus: 'sending',
      updatedAt: input.now,
    }).where(and(
      eq(billingOnboardingRequests.id, input.id),
      eq(billingOnboardingRequests.tenantId, input.tenantId),
      eq(billingOnboardingRequests.companyId, input.companyId),
      inArray(billingOnboardingRequests.status, openOnboardingStatuses),
      isNull(billingOnboardingRequests.setupTokenConsumedAt),
      or(isNull(emailStatus), eq(emailStatus, 'failed'), and(eq(emailStatus, 'sending'), lt(updatedAt, input.staleBefore))),
    )).returning());
    return row ? onboardingFromRow(row) : undefined;
  }

  async finishFirstAccessEmail(input: FirstAccessOutcome): Promise<void> {
    await this.withTenantScope(input.tenantId, input.companyId, (client) => client.update(billingOnboardingRequests).set({
      status: sql`CASE WHEN ${billingOnboardingRequests.status} = 'completed' THEN 'completed' ELSE ${onboardingStatusOf[input.emailStatus]} END`,
      emailStatus: input.emailStatus,
      errorCode: input.errorCode ?? null,
      updatedAt: input.now,
    }).where(and(
      eq(billingOnboardingRequests.id, input.id),
      eq(billingOnboardingRequests.tenantId, input.tenantId),
      eq(billingOnboardingRequests.companyId, input.companyId),
      eq(billingOnboardingRequests.setupTokenHash, input.setupTokenHash),
    )));
  }

  async markOnboardingCompleted(input: { id: string; tenantId: string; companyId: string; consumedAt: Date }): Promise<void> {
    const [updated] = await this.withTenantScope(input.tenantId, input.companyId, (client) => client.update(billingOnboardingRequests).set({
      status: 'completed',
      setupTokenConsumedAt: input.consumedAt,
      updatedAt: input.consumedAt,
    }).where(and(
      eq(billingOnboardingRequests.id, input.id),
      eq(billingOnboardingRequests.tenantId, input.tenantId),
      eq(billingOnboardingRequests.companyId, input.companyId),
      inArray(billingOnboardingRequests.status, openOnboardingStatuses),
      isNull(billingOnboardingRequests.setupTokenConsumedAt),
    )).returning({ id: billingOnboardingRequests.id }));
    required(updated, 'ONBOARDING_COMPLETE_FAILED');
  }

  async getLatestOnboardingByCompany(input: {
    tenantId: string;
    companyId: string;
  }): Promise<BillingOnboardingRecord | undefined> {
    const [row] = await this.withTenantScope(input.tenantId, input.companyId, (client) => client.select().from(billingOnboardingRequests).where(and(
      eq(billingOnboardingRequests.tenantId, input.tenantId),
      eq(billingOnboardingRequests.companyId, input.companyId),
    )).orderBy(desc(billingOnboardingRequests.createdAt)).limit(1));
    return row ? onboardingFromRow(row) : undefined;
  }

  async markProfileOnboardingCompleted(input: {
    id: string;
    tenantId: string;
    companyId: string;
    actorId: string;
    completedAt: Date;
  }): Promise<BillingOnboardingRecord> {
    return this.withTenantScope(input.tenantId, input.companyId, async (client) => {
      const [updated] = await client.update(billingOnboardingRequests).set({
        profileOnboardingCompletedAt: input.completedAt,
        profileOnboardingCompletedBy: input.actorId,
        updatedAt: input.completedAt,
      }).where(and(
        eq(billingOnboardingRequests.id, input.id),
        eq(billingOnboardingRequests.tenantId, input.tenantId),
        eq(billingOnboardingRequests.companyId, input.companyId),
        isNull(billingOnboardingRequests.profileOnboardingCompletedAt),
      )).returning();
      if (updated) return onboardingFromRow(updated);
      const [current] = await client.select().from(billingOnboardingRequests)
        .where(and(
          eq(billingOnboardingRequests.id, input.id),
          eq(billingOnboardingRequests.tenantId, input.tenantId),
          eq(billingOnboardingRequests.companyId, input.companyId),
        ))
        .limit(1);
      return onboardingFromRow(required(current, 'PROFILE_ONBOARDING_COMPLETE_FAILED'));
    });
  }

  private client(): DatabaseClient {
    return this.transactionClient ?? this.database.getClient();
  }

  // F0-C4: o cadastro do checkout existe antes do inquilino (tenant_id nulo). A política RLS só
  // mostra a linha cuja chave (sessão do checkout, hash do token de configuração ou e-mail do
  // dono) está na transação; depois do provisionamento vale o escopo de inquilino/empresa.
  private async withOnboardingKeys<T>(
    keys: { checkoutSessionId?: string; setupTokenHash?: string; ownerEmail?: string },
    handler: (client: DatabaseClient) => Promise<T>,
  ): Promise<T> {
    const apply = (client: DatabaseClient, values: typeof keys) => client.execute(sql`
      SELECT
        set_config('dz23.onboarding_checkout_session_id', ${values.checkoutSessionId ?? ''}, true),
        set_config('dz23.onboarding_setup_token_hash', ${values.setupTokenHash ?? ''}, true),
        set_config('dz23.onboarding_owner_email', ${values.ownerEmail ?? ''}, true)
    `);
    if (this.transactionClient) {
      // F0-C4b item 7: a transação do provisionamento continua depois desta busca; as chaves
      // não podem ficar valendo para as próximas consultas dela (nem quando a busca falha).
      await apply(this.transactionClient, keys);
      let result: T;
      try {
        result = await handler(this.transactionClient);
      } catch (error) {
        // F0-B7 (auditoria Qwen da C4b): com a transação abortada, zerar as GUCs também falha;
        // a causa que sobe é a original, não a da limpeza.
        await apply(this.transactionClient, {}).catch(() => undefined);
        throw error;
      }
      await apply(this.transactionClient, {});
      return result;
    }
    return this.database.getClient().transaction(async (transaction) => {
      const client = transaction as unknown as DatabaseClient;
      await apply(client, keys);
      return handler(client);
    });
  }

  private async withTenantReadScope<T>(
    tenantId: string,
    handler: (client: DatabaseClient) => Promise<T>,
  ): Promise<T> {
    if (this.transactionClient) {
      await this.transactionClient.execute(sql`
        SELECT
          set_config('dz23.tenant_id', ${tenantId}, true),
          set_config('dz23.company_id', '', true),
          set_config('dz23.business_unit_ids', '', true)
      `);
      return handler(this.transactionClient);
    }
    return this.database.withTenantReadScope(
      tenantId,
      async (client) => handler(client as unknown as DatabaseClient),
    );
  }

  private async withTenantScope<T>(
    tenantId: string,
    companyId: string,
    handler: (client: DatabaseClient) => Promise<T>,
  ): Promise<T> {
    if (this.transactionClient) {
      await this.transactionClient.execute(sql`
        SELECT
          set_config('dz23.tenant_id', ${tenantId}, true),
          set_config('dz23.company_id', ${companyId}, true),
          set_config('dz23.business_unit_ids', '', true)
      `);
      return handler(this.transactionClient);
    }
    return this.database.withTenantScope(
      { tenantId, companyId },
      async (client) => handler(client as unknown as DatabaseClient),
    );
  }
}

export class InMemoryBillingProvisioningRepository implements BillingProvisioningRepository {
  readonly tenants = new Map<string, ProvisioningRecordRef>();
  readonly companies = new Map<string, ProvisioningRecordRef>();
  readonly users = new Map<string, ProvisioningRecordRef>();
  readonly workspaces = new Map<string, ProvisioningRecordRef>();
  readonly onboarding = new Map<string, BillingOnboardingRecord>();
  readonly tenantMemberships = new Map<string, { tenantId: string; userId: string; role: MembershipRole }>();
  readonly companyMemberships = new Map<string, { tenantId: string; companyId: string; userId: string; role: MembershipRole }>();

  inDatabase(): BillingProvisioningRepository {
    return this;
  }

  async withProvisioningLock<T>(
    _input: { ownerEmail: string; checkoutSessionId: string },
    handler: (repository: BillingProvisioningRepository) => Promise<T>,
  ): Promise<T> {
    return handler(this);
  }
  async findTenantBySlug(slug: string) { return this.tenants.get(slug); }
  async createTenant(input: { slug: string; name: string }) {
    const record = { id: crypto.randomUUID(), slug: input.slug, name: input.name, status: 'active' };
    this.tenants.set(input.slug, record);
    return record;
  }
  async findCompanyBySlug(tenantId: string, slug: string) { return this.companies.get(`${tenantId}:${slug}`); }
  async createCompany(input: { tenantId: string; slug: string; name: string }) {
    const record = { id: crypto.randomUUID(), tenantId: input.tenantId, slug: input.slug, name: input.name, status: 'active' };
    this.companies.set(`${input.tenantId}:${input.slug}`, record);
    return record;
  }
  async findUserByEmail(email: string) { return this.users.get(email); }
  async createPendingUser(input: { email: string; name: string }) {
    const record = { id: crypto.randomUUID(), name: input.name, status: 'pending' };
    this.users.set(input.email, record);
    return record;
  }
  async activateUser(userId: string) {
    for (const [email, user] of this.users.entries()) {
      if (user.id === userId) this.users.set(email, { ...user, status: 'active' });
    }
  }
  async restrictActiveMembershipsTo(input: { tenantId: string; companyId: string; userId: string }) {
    for (const [key, membership] of this.tenantMemberships.entries()) {
      if (membership.userId === input.userId && membership.tenantId !== input.tenantId) {
        this.tenantMemberships.delete(key);
      }
    }
    for (const [key, membership] of this.companyMemberships.entries()) {
      if (membership.userId === input.userId && membership.companyId !== input.companyId) {
        this.companyMemberships.delete(key);
      }
    }
  }
  async ensureTenantMembership(input: { tenantId: string; userId: string; role: MembershipRole }) {
    this.tenantMemberships.set(`${input.tenantId}:${input.userId}`, input);
  }
  async ensureCompanyMembership(input: { tenantId: string; companyId: string; userId: string; role: MembershipRole }) {
    this.companyMemberships.set(`${input.tenantId}:${input.companyId}:${input.userId}`, input);
  }
  async ensureWorkspace(input: { tenantId: string; companyId: string; slug: string; name: string }) {
    const key = `${input.tenantId}:${input.companyId}`;
    const existing = this.workspaces.get(key);
    if (existing) return existing;
    const record = { id: crypto.randomUUID(), tenantId: input.tenantId, slug: input.slug, name: input.name, status: 'active' };
    this.workspaces.set(key, record);
    return record;
  }
  async getOnboardingByCheckoutSession(checkoutSessionId: string) { return this.onboarding.get(checkoutSessionId); }
  async getOpenOnboardingByOwnerEmail(ownerEmail: string) {
    return [...this.onboarding.values()].find((record) =>
      record.ownerEmail === ownerEmail && openOnboardingStatuses.includes(record.status));
  }
  async getOnboardingBySetupTokenHash(setupTokenHash: string) {
    return [...this.onboarding.values()].find((record) => record.setupTokenHash === setupTokenHash);
  }
  async saveOnboardingRequest(record: BillingOnboardingRecord) {
    this.onboarding.set(record.checkoutSessionId, record);
    return record;
  }
  async claimFirstAccessEmail(input: FirstAccessClaim) {
    const [key, record] = [...this.onboarding.entries()].find(([, item]) => item.id === input.id) ?? [];
    const due = record && openOnboardingStatuses.includes(record.status) && !record.setupTokenConsumedAt
      && (!record.emailStatus || record.emailStatus === 'failed' || (record.emailStatus === 'sending' && new Date(record.updatedAt) < input.staleBefore));
    if (!key || !due) return undefined;
    const claimed: BillingOnboardingRecord = {
      ...record, setupTokenHash: input.setupTokenHash, setupTokenExpiresAt: input.setupTokenExpiresAt.toISOString(), emailStatus: 'sending', updatedAt: input.now.toISOString(),
    };
    this.onboarding.set(key, claimed);
    return claimed;
  }

  async finishFirstAccessEmail(input: FirstAccessOutcome) {
    for (const [key, { errorCode: _previous, ...record }] of this.onboarding.entries()) {
      if (record.id !== input.id || record.setupTokenHash !== input.setupTokenHash) continue;
      this.onboarding.set(key, {
        ...record, status: record.status === 'completed' ? 'completed' : onboardingStatusOf[input.emailStatus], emailStatus: input.emailStatus,
        ...(input.errorCode ? { errorCode: input.errorCode } : {}), updatedAt: input.now.toISOString(),
      });
    }
  }

  async markOnboardingCompleted(input: { id: string; tenantId: string; companyId: string; consumedAt: Date }) {
    for (const [key, record] of this.onboarding.entries()) {
      if (record.id === input.id && record.tenantId === input.tenantId && record.companyId === input.companyId && openOnboardingStatuses.includes(record.status) && !record.setupTokenConsumedAt) {
        this.onboarding.set(key, { ...record, status: 'completed', setupTokenConsumedAt: input.consumedAt.toISOString() });
        return;
      }
    }
    throw new BillingProvisioningRepositoryError('ONBOARDING_COMPLETE_FAILED', 'Não encontramos este cadastro.');
  }
  async getLatestOnboardingByCompany(input: { tenantId: string; companyId: string }) {
    return [...this.onboarding.values()]
      .filter((record) => record.tenantId === input.tenantId && record.companyId === input.companyId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))[0];
  }
  async markProfileOnboardingCompleted(input: { id: string; tenantId: string; companyId: string; actorId: string; completedAt: Date }) {
    for (const [key, record] of this.onboarding.entries()) {
      if (record.id !== input.id || record.tenantId !== input.tenantId || record.companyId !== input.companyId) continue;
      if (record.profileOnboardingCompletedAt) return record;
      const completed = {
        ...record,
        profileOnboardingCompletedAt: input.completedAt.toISOString(),
        profileOnboardingCompletedBy: input.actorId,
        updatedAt: input.completedAt.toISOString(),
      };
      this.onboarding.set(key, completed);
      return completed;
    }
    throw new BillingProvisioningRepositoryError(
      'PROFILE_ONBOARDING_COMPLETE_FAILED',
      'Não encontramos o cadastro do perfil.',
    );
  }
}

const openOnboardingStatuses: BillingOnboardingRecord['status'][] = [
  'pending',
  'provisioned',
  'email_sent',
  'email_skipped',
];

/** O banco só aceita estes estados; o e-mail que falhou aparece em `email_status` e `error_code`, e o cadastro segue aberto para novo envio. */
const onboardingStatusOf = { sent: 'email_sent', skipped: 'email_skipped', failed: 'provisioned' } as const;

function provisioningLockKey(ownerEmail: string): string {
  return `billing-provisioning:${ownerEmail.trim().toLowerCase()}`;
}

function tenantRef(row: { id: string; slug: string; name: string; status: string }): ProvisioningRecordRef {
  return { id: row.id, slug: row.slug, name: row.name, status: row.status };
}

function companyRef(row: { id: string; tenantId: string; slug: string; name: string; status: string }): ProvisioningRecordRef {
  return { id: row.id, tenantId: row.tenantId, slug: row.slug, name: row.name, status: row.status };
}

function userRef(row: { id: string; name: string; status: string }): ProvisioningRecordRef {
  return { id: row.id, name: row.name, status: row.status };
}

function workspaceRef(row: { id: string; tenantId: string; slug: string; name: string; status: string }): ProvisioningRecordRef {
  return { id: row.id, tenantId: row.tenantId, slug: row.slug, name: row.name, status: row.status };
}

function onboardingFromRow(row: BillingOnboardingRequestRow): BillingOnboardingRecord {
  return {
    id: row.id,
    checkoutSessionId: row.checkoutSessionId,
    ...(row.stripeCustomerId ? { stripeCustomerId: row.stripeCustomerId } : {}),
    ...(row.stripeSubscriptionId ? { stripeSubscriptionId: row.stripeSubscriptionId } : {}),
    ownerEmail: row.ownerEmail,
    ownerName: row.ownerName,
    companyName: row.companyName,
    tenantSlug: row.tenantSlug,
    companySlug: row.companySlug,
    planCode: row.planCode as BillingOnboardingRecord['planCode'],
    interval: row.interval as BillingOnboardingRecord['interval'],
    status: row.status as BillingOnboardingRecord['status'],
    ...(row.tenantId ? { tenantId: row.tenantId } : {}),
    ...(row.companyId ? { companyId: row.companyId } : {}),
    ...(row.userId ? { userId: row.userId } : {}),
    ...(row.workspaceId ? { workspaceId: row.workspaceId } : {}),
    ...(row.setupTokenHash ? { setupTokenHash: row.setupTokenHash } : {}),
    ...(row.setupTokenExpiresAt ? { setupTokenExpiresAt: row.setupTokenExpiresAt.toISOString() } : {}),
    ...(row.setupTokenConsumedAt ? { setupTokenConsumedAt: row.setupTokenConsumedAt.toISOString() } : {}),
    ...(row.profileOnboardingCompletedAt
      ? { profileOnboardingCompletedAt: row.profileOnboardingCompletedAt.toISOString() }
      : {}),
    ...(row.profileOnboardingCompletedBy
      ? { profileOnboardingCompletedBy: row.profileOnboardingCompletedBy }
      : {}),
    ...(row.emailStatus ? { emailStatus: row.emailStatus } : {}),
    ...(row.errorCode ? { errorCode: row.errorCode } : {}),
    ...(row.errorMessage ? { errorMessage: row.errorMessage } : {}),
    metadata: isRecord(row.metadata) ? row.metadata : {},
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function onboardingToInsert(record: BillingOnboardingRecord): typeof billingOnboardingRequests.$inferInsert {
  return {
    id: record.id,
    checkoutSessionId: record.checkoutSessionId,
    stripeCustomerId: record.stripeCustomerId,
    stripeSubscriptionId: record.stripeSubscriptionId,
    ownerEmail: record.ownerEmail,
    ownerName: record.ownerName,
    companyName: record.companyName,
    tenantSlug: record.tenantSlug,
    companySlug: record.companySlug,
    planCode: record.planCode,
    interval: record.interval,
    status: record.status,
    tenantId: record.tenantId,
    companyId: record.companyId,
    userId: record.userId,
    workspaceId: record.workspaceId,
    setupTokenHash: record.setupTokenHash,
    setupTokenExpiresAt: record.setupTokenExpiresAt ? new Date(record.setupTokenExpiresAt) : undefined,
    setupTokenConsumedAt: record.setupTokenConsumedAt ? new Date(record.setupTokenConsumedAt) : undefined,
    profileOnboardingCompletedAt: record.profileOnboardingCompletedAt
      ? new Date(record.profileOnboardingCompletedAt)
      : undefined,
    profileOnboardingCompletedBy: record.profileOnboardingCompletedBy,
    emailStatus: record.emailStatus,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    metadata: record.metadata,
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
  };
}

function required<T>(row: T | undefined, code: string): T {
  if (!row) throw new BillingProvisioningRepositoryError(code, 'Não foi possível gravar o cadastro. Tente de novo em instantes.');
  return row;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export class BillingProvisioningRepositoryError extends Error {
  constructor(readonly code: string, message: string, readonly statusCode = 500) {
    super(message);
    this.name = 'BillingProvisioningRepositoryError';
  }
}
