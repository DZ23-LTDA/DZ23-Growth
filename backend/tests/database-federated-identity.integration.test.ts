import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { googleAuthIdentities } from '../api/src/auth/google/google-auth.schema.js';
import { buildTestApp } from './helpers/app.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const schedulerDatabaseUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const migrationDatabaseUrl = process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);

// F0-E1 (DEC-54): a identidade Apple (app de celular) saiu; o assunto divergente continua sendo
// provado com um assunto qualquer diferente do Google.
describeWithDatabase('federated identity subject RLS', () => {
  it('supports new and existing Google logins while denying a divergent subject', async () => {
    const context = await buildTestApp({
      DATABASE_URL: databaseUrl,
      DATABASE_SCHEDULER_URL: schedulerDatabaseUrl,
      DATABASE_CONNECTION_TIMEOUT: '5000',
      DATABASE_STATEMENT_TIMEOUT: '5000',
    });
    const ownerPool = new Pool({ connectionString: migrationDatabaseUrl });
    const owner = await ownerPool.connect();
    const googleUserId = randomUUID();
    const otherUserId = randomUUID();
    const googleIdentityId = randomUUID();
    const googleSubject = `google-${randomUUID()}`;
    const otherSubject = `other-${randomUUID()}`;
    try {
      await owner.query(
        `INSERT INTO users(id, email, name, status) VALUES ($1::uuid, $2, 'Google RLS', 'active'), ($3::uuid, $4, 'Other RLS', 'active')`,
        [googleUserId, `${googleUserId}@example.invalid`, otherUserId, `${otherUserId}@example.invalid`],
      );

      const newGoogle = await context.database.withFederatedSubject(googleSubject, async (tx) => {
        await tx.insert(googleAuthIdentities).values({
          id: googleIdentityId, userId: googleUserId, subject: googleSubject,
          email: `${googleUserId}@example.invalid`, lastLoginAt: new Date(),
        }).execute();
        return tx.select().from(googleAuthIdentities)
          .where(eq(googleAuthIdentities.subject, googleSubject)).execute();
      });
      expect(newGoogle).toHaveLength(1);

      const existingGoogle = await context.database.withFederatedSubject(googleSubject, async (tx) => {
        await tx.update(googleAuthIdentities).set({ lastLoginAt: new Date() })
          .where(eq(googleAuthIdentities.id, googleIdentityId)).execute();
        return tx.select().from(googleAuthIdentities)
          .where(eq(googleAuthIdentities.subject, googleSubject)).execute();
      });
      expect(existingGoogle[0]).toMatchObject({ id: googleIdentityId, userId: googleUserId });

      await expect(context.database.withFederatedSubject(otherSubject, (tx) =>
        tx.insert(googleAuthIdentities).values({
          id: randomUUID(), userId: otherUserId, subject: googleSubject,
          email: `${otherUserId}@example.invalid`, lastLoginAt: new Date(),
        }).execute(),
      )).rejects.toMatchObject({ cause: { code: '42501' } });
      await expect(context.database.withFederatedSubject(otherSubject, (tx) =>
        tx.select().from(googleAuthIdentities)
          .where(eq(googleAuthIdentities.subject, googleSubject)).execute(),
      )).resolves.toEqual([]);
      await expect(context.database.getClient().select().from(googleAuthIdentities)
        .where(eq(googleAuthIdentities.subject, googleSubject)).execute()).resolves.toEqual([]);
    } finally {
      await owner.query('DELETE FROM google_auth_identities WHERE id = $1::uuid', [googleIdentityId]).catch(() => undefined);
      await owner.query('DELETE FROM users WHERE id IN ($1::uuid, $2::uuid)', [googleUserId, otherUserId]).catch(() => undefined);
      owner.release();
      await ownerPool.end();
      await context.close();
    }
  });
});
