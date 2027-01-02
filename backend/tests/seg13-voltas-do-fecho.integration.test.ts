import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';
import { declareRestored } from '../api/src/privacy/retention/erasure-replay.js';
import { confirmPrivacyPurge } from './helpers/purge-confirmation.js';

/*
 * SEG-13: a volta de cada migração do fecho recusa quando perderia o que já foi guardado, e passa quando não há nada a perder. Tudo numa
 * transação desfeita no fim, como dz23_migrator, que não é superusuário.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const down = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/down/${name}.sql`, import.meta.url), 'utf8');

describeWithDatabase('SEG-13: voltas das migrações do fecho', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const [tenant, company] = [randomUUID(), randomUUID()];

  beforeAll(async () => { await admin.connect(); });
  afterAll(async () => { await admin.end(); });
  afterEach(async () => { await admin.query('ROLLBACK'); });
  /** Um banco sem nada do que as voltas protegem, seja qual for a sobra de outro teste. */
  beforeEach(async () => {
    await admin.query('BEGIN');
    await admin.query('ALTER TABLE public.privacy_purge_events DISABLE TRIGGER USER');
    await admin.query('ALTER TABLE dz23_private.privacy_erasures DISABLE TRIGGER USER');
    await admin.query("DELETE FROM public.auth_second_factor_requests WHERE status = 'open'");
    await admin.query("DELETE FROM public.privacy_purge_events WHERE source IN ('workspace_record', 'team_chat_text')");
    await admin.query('DELETE FROM dz23_private.privacy_erasures');
    await admin.query('DELETE FROM public.inbox_number_changes');
    await admin.query('DELETE FROM public.sofia_media_files');
    await admin.query('UPDATE public.developer_api_keys SET recovery_suspended_at = NULL WHERE recovery_suspended_at IS NOT NULL');
    await admin.query('ALTER TABLE dz23_private.privacy_erasures ENABLE TRIGGER USER');
    await admin.query('ALTER TABLE public.privacy_purge_events ENABLE TRIGGER USER');
    await admin.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true)", [tenant, company]);
  });

  async function answeredRequest(table: 'user_totp' | 'account_recovery_codes'): Promise<void> {
    const user = randomUUID();
    await admin.query("INSERT INTO public.users (id, email, name, status) VALUES ($1, $2, 'Pessoa', 'active')", [user, `${user}@example.com`]);
    await admin.query(table === 'user_totp'
      ? "INSERT INTO public.user_totp (user_id, secret_encrypted, confirmed_at, last_used_at) VALUES ($1, decode(repeat('00', 32), 'hex'), now(), now() + interval '1 minute')"
      : "INSERT INTO public.account_recovery_codes (user_id, codes_hash, generated_at, last_used_at) VALUES ($1, '{}', now(), now() + interval '1 minute')", [user]);
    await admin.query("INSERT INTO public.auth_second_factor_requests (id, user_id, origin) VALUES ($1, $2, 'login')", [randomUUID(), user]);
  }
  const purged = (source: string) => async (): Promise<void> => {
    await admin.query("INSERT INTO public.privacy_purge_events (tenant_id, company_id, policy_class, source, source_id, action, retention_until, run_id) VALUES ($1, $2, 'registro_excluido', $5, $3, 'eliminado', '2026-04-01', $4)",
    [tenant, company, randomUUID(), randomUUID(), source]);
  };
  const erased = async (): Promise<void> => {
    const id = randomUUID();
    await admin.query("INSERT INTO public.workspace_records (id, tenant_id, company_id, resource, data, created_by, updated_by) VALUES ($1, $2, $3, 'tasks', '{}', 'dona', 'dona')", [id, tenant, company]);
    await admin.query('UPDATE public.workspace_records SET deleted_at = now() WHERE id = $1', [id]);
  };
  async function changed(): Promise<void> {
    const [queue, contact, conversation] = [randomUUID(), randomUUID(), randomUUID()];
    await admin.query("INSERT INTO public.inbox_queues (id, tenant_id, company_id, name) VALUES ($1, $2, $3, 'Fila')", [queue, tenant, company]);
    await admin.query("INSERT INTO public.inbox_contacts (id, tenant_id, company_id, channel, external_id, display_name) VALUES ($1, $2, $3, 'meta_whatsapp', $4, 'Pessoa')", [contact, tenant, company, `x-${contact}`]);
    await admin.query("INSERT INTO public.inbox_conversations (id, tenant_id, company_id, contact_id, queue_id, channel, customer_name) VALUES ($1, $2, $3, $4, $5, 'meta_whatsapp', 'Pessoa')", [conversation, tenant, company, contact, queue]);
    await admin.query(`INSERT INTO public.inbox_number_changes (id, tenant_id, company_id, conversation_id, changed_by, changed_at, period_from, undo_until, conversations, row_ids)
      VALUES ($1, $2, $3, $4, 'ana', now(), now(), now() + interval '30 days', 1, '{}')`, [randomUUID(), tenant, company, conversation]);
  }

  async function leftCompany(): Promise<void> {
    const id = randomUUID();
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'viewer', 'active')", [id, tenant, randomUUID()]);
    await admin.query("UPDATE public.tenant_memberships SET status = 'revoked' WHERE id = $1", [id]);
  }

  async function changedRole(): Promise<void> {
    const id = randomUUID();
    await admin.query("INSERT INTO public.tenant_memberships (id, tenant_id, user_id, role, status) VALUES ($1, $2, $3, 'manager', 'active')", [id, tenant, randomUUID()]);
    await admin.query("UPDATE public.tenant_memberships SET role = 'viewer' WHERE id = $1", [id]);
  }

  async function received(): Promise<void> {
    const id = randomUUID();
    await admin.query(`INSERT INTO public.tenant_assets (id, tenant_id, company_id, purpose, object_key, filename, mime_type, size_bytes, sha256, status, created_by, created_at)
      VALUES ($1, $2, $3, 'attachment', $4, 'foto.png', 'image/png', 1, repeat('a', 64), 'ready', 'sistema:sofia', now())`, [id, tenant, company, `chave/${id}`]);
    await admin.query("INSERT INTO public.sofia_media_files (id, tenant_id, company_id, provider, message_id, contact_wa_id, created_at, keep_until) VALUES ($1, $2, $3, 'meta_whatsapp', 'wamid.1', '5511988776655', now(), now() + interval '1 day')", [id, tenant, company]);
  }

  async function waitingKey(): Promise<void> {
    await admin.query(`INSERT INTO public.developer_api_keys (id, tenant_id, company_id, name, environment, prefix, masked_token, token_digest, permissions, ip_allowlist, active, recovery_suspended_at, created_by, updated_by, created_at, updated_at)
      VALUES ($1, $2, $3, 'Loja virtual', 'sandbox', 'dz23_test_', 'dz23_test_ab', $4, '[]', '[]', false, now(), 'ana', 'ana', now(), now())`, [randomUUID(), tenant, company, randomUUID().replace(/-/gu, '').repeat(2)]);
  }

  it.each([
    ['20261229000600_seg_hora_do_ultimo_codigo', 'DZ23_SEG_TOTP_LAST_USED_DOWN_DATA', () => answeredRequest('user_totp')],
    ['20261229000620_seg_eliminacao_registro_excluido', 'DZ23_SEG_ELIMINACAO_DOWN_DATA', purged('workspace_record')],
    ['20261229000660_seg_origem_do_registro', 'DZ23_SEG_ORIGEM_DOWN_DATA', erased],
    ['20261229000670_seg_confirmacao_da_eliminacao', 'DZ23_SEG_CONFIRMACAO_DOWN_DATA', () => confirmPrivacyPurge(admin, true)],
    ['20261229000680_seg_troca_de_numero_desfeita', 'DZ23_SEG_TROCA_DE_NUMERO_DOWN_DATA', changed],
    ['20261229000690_seg_registro_de_apagamentos_sequencia', 'DZ23_SEG_SEQUENCIA_DOWN_DATA', erased],
    ['20261229000700_seg_midia_da_sofia', 'DZ23_SEG_MIDIA_DOWN_DATA', received],
    ['20261229000710_seg_estado_da_recuperacao', 'DZ23_SEG_RECUPERACAO_DOWN_DATA', () => declareRestored(admin)],
    ['20261229000800_seg_hora_do_ultimo_codigo_da_conta', 'DZ23_SEG_ACCOUNT_CODE_LAST_USED_DOWN_DATA', () => answeredRequest('account_recovery_codes')],
    ['20261229000900_seg_eliminacao_texto_da_equipe', 'DZ23_SEG_TEXTO_DOWN_DATA', purged('team_chat_text')],
    ['20261229000910_seg_registro_de_acessos', 'DZ23_SEG_ACESSOS_DOWN_DATA', leftCompany],
    ['20261229000940_seg_chave_de_api_espera_o_dono', 'DZ23_SEG_CHAVE_DOWN_DATA', waitingKey],
    ['20261229000960_seg_registro_de_papeis', 'DZ23_SEG_PAPEIS_DOWN_DATA', changedRole],
  ] as const)('%s: passa sem nada a perder e recusa quando há', async (name, code, fill) => {
    await admin.query('SAVEPOINT vazio');
    await admin.query(down(name));
    await admin.query('ROLLBACK TO SAVEPOINT vazio');
    await fill();
    await expect(admin.query(down(name))).rejects.toThrow(code);
  });
});
