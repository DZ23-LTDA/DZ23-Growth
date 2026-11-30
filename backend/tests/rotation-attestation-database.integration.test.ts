import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { expect, it } from 'vitest';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import { buildTestApp } from './helpers/app.js';
import { secretRotationAttestations } from '../api/src/security/rotation-attestations/rotation-attestation.schema.js';

const databaseUrl = process.env.RLS_DATABASE_INTEGRATION_URL;
const verifierDatabaseUrl = process.env.RLS_ROTATION_VERIFIER_DATABASE_INTEGRATION_URL;
const schedulerDatabaseUrl = process.env.RLS_SCHEDULER_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_ROTATION_VERIFIER_DATABASE_INTEGRATION_URL', 'RLS_SCHEDULER_DATABASE_INTEGRATION_URL']);

describeWithDatabase('PostgreSQL secret rotation ledger', () => {
  it('allows append/read and denies update, delete and truncate to the application role', async () => {
    const context = await buildTestApp({ DATABASE_URL: databaseUrl, SECRET_ROTATION_FINGERPRINT_KEY: 'integration-rotation-hmac-key-at-least-32-bytes' });
    const appRole = new Pool({ connectionString: databaseUrl, max: 1 });
    const verifier = new Pool({ connectionString: verifierDatabaseUrl, max: 1 });
    const scheduler = new Pool({ connectionString: schedulerDatabaseUrl, max: 1 });
    const id = randomUUID();
    const now = new Date();
    // F0-B7: hashes novos a cada execução. Com valores fixos ('e'.repeat(64)...) a segunda rodada no
    // mesmo banco batia no UNIQUE do recibo; a transação ficava aberta e o pool travava (timeout).
    const hex = () => randomBytes(32).toString('hex');
    const providerEventSha = hex();
    const receiptSha = hex();
    try {
      const privileges = await context.database.getClient().execute(sql.raw(`
        SELECT current_user AS role,
          has_table_privilege(current_user, 'secret_rotation_attestations', 'SELECT') AS can_select,
          has_table_privilege(current_user, 'secret_rotation_attestations', 'INSERT') AS can_insert,
          has_table_privilege(current_user, 'secret_rotation_attestations', 'UPDATE') AS can_update,
          has_table_privilege(current_user, 'secret_rotation_attestations', 'DELETE') AS can_delete,
          has_table_privilege(current_user, 'secret_rotation_attestations', 'TRUNCATE') AS can_truncate
      `));
      expect(privileges.rows[0]).toMatchObject({ can_select: true, can_insert: true, can_update: false, can_delete: false, can_truncate: false });

      const verificationPrivileges = await context.database.getClient().execute(sql.raw(`
        SELECT has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'SELECT') AS can_select,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'INSERT') AS can_insert,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'UPDATE') AS can_update,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'DELETE') AS can_delete,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'TRUNCATE') AS can_truncate
      `));
      expect(verificationPrivileges.rows[0]).toMatchObject({ can_select: true, can_insert: false, can_update: false, can_delete: false, can_truncate: false });
      const schedulerPrivileges = await scheduler.query(`
        SELECT has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'INSERT') AS can_insert,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'UPDATE') AS can_update,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'DELETE') AS can_delete,
          has_table_privilege(current_user, 'secret_rotation_provider_verifications', 'TRUNCATE') AS can_truncate
      `);
      expect(schedulerPrivileges.rows[0]).toMatchObject({ can_insert: false, can_update: false, can_delete: false, can_truncate: false });

      await context.database.getClient().insert(secretRotationAttestations).values({
        id, scope: 'core', actorId: randomUUID(), secretFingerprintHmac: 'a'.repeat(64), componentManifest: ['JWT_SECRET'],
        rotatedAt: now, attestedAt: now, expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
        evidenceRef: `audit://rotation/${id}`, evidenceSha256: 'b'.repeat(64),
        revocationEvidenceRef: `audit://revocation/${id}`, revocationEvidenceSha256: 'c'.repeat(64),
        validationState: 'operator_attested', validationEvidenceRef: `audit://validation/${id}`, validationEvidenceSha256: 'd'.repeat(64),
      });
      const selected = await context.database.getClient().select({ id: secretRotationAttestations.id }).from(secretRotationAttestations);
      expect(selected).toContainEqual({ id });
      await expect(appRole.query(`UPDATE secret_rotation_attestations SET validation_state = 'operator_attested' WHERE id = $1::uuid`, [id])).rejects.toMatchObject({ code: '42501' });
      await expect(appRole.query(`DELETE FROM secret_rotation_attestations WHERE id = $1::uuid`, [id])).rejects.toMatchObject({ code: '42501' });
      await expect(appRole.query(
        `INSERT INTO secret_rotation_provider_verifications (id, attestation_id, verifier_id, verification_method, provider_event_sha256, verified_at) VALUES ($1::uuid, $2::uuid, 'forged-app-verifier', 'provider_api', $3, now())`,
        [randomUUID(), id, providerEventSha],
      )).rejects.toMatchObject({ code: '42501' });

      const verificationId = randomUUID();
      const runId = randomUUID();
      const verifierClient = await verifier.connect();
      try {
        await verifierClient.query('BEGIN');
        await verifierClient.query(
          `INSERT INTO secret_rotation_provider_verifications
           (id, attestation_id, verifier_id, verification_method, provider_event_sha256, receipt_sha256,
            receipt_signature, signature_algorithm, signing_key_id, run_id, source_commit, image_digest, verified_at)
           VALUES ($1::uuid, $2::uuid, 'ci-workload-verifier', 'provider_api', $3, $4, $5, 'ECDSA_SHA_256', 'ci-kms-key', $6::uuid, 'abcdef1234567', $7, $8)`,
          [verificationId, id, providerEventSha, receiptSha, Buffer.from('valid-ci-signature-material').toString('base64').repeat(3), runId, `sha256:${'a'.repeat(64)}`, now],
        );
        await verifierClient.query(
          `INSERT INTO secret_rotation_provider_verification_components
           (id, verification_id, component_key, provider_account_hash, evidence_sha256, outcome)
           VALUES ($1::uuid, $2::uuid, 'JWT_SECRET', $3, $4, 'verified')`,
          [randomUUID(), verificationId, hex(), hex()],
        );
        await verifierClient.query('COMMIT');
      } catch (error) {
        await verifierClient.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        verifierClient.release();
      }
      const appVisible = await context.database.getClient().execute(sql.raw(`SELECT id FROM secret_rotation_provider_verifications WHERE id = '${verificationId}'::uuid`));
      expect(appVisible.rows).toHaveLength(1);
      await expect(verifier.query(`UPDATE secret_rotation_provider_verifications SET verifier_id = 'forbidden' WHERE id = $1::uuid`, [verificationId])).rejects.toMatchObject({ code: '42501' });
      await expect(verifier.query(`DELETE FROM secret_rotation_provider_verification_components WHERE verification_id = $1::uuid`, [verificationId])).rejects.toMatchObject({ code: '42501' });
    } finally {
      await appRole.end();
      await verifier.end();
      await scheduler.end();
      await context.close();
    }
  });
});
