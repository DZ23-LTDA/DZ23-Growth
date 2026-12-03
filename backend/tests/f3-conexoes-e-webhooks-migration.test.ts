import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

/*
 * F3-D3: a migração 20261203000500 (texto). O comportamento no Postgres está em
 * bank-connections.integration.test.ts (banco descartável dz23_f3_d3).
 *   - fin_bank_connections (conexão e consentimento) e fin_bank_connection_accounts (conta do provedor →
 *     conta do cadastro) no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas,
 *     privilégio mínimo sem DELETE/TRUNCATE, guarda que vale até para o dono);
 *   - provider_webhook_events: só inserção (exceto situação), o app só LÊ as da própria empresa; gravar
 *     e fechar o evento só pelas funções SECURITY DEFINER (dono dz23_migrator, search_path fixo, EXECUTE
 *     só para dz23_app);
 *   - FK composta fin_bank_transactions.connection_id → fin_bank_connections (pendência da D1);
 *   - bloco final falha fechado, com o dono de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203000500_f3_conexoes_e_webhooks.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const COMPANY_TABLES = ['fin_bank_connections', 'fin_bank_connection_accounts'] as const;
const DEFINERS = [
  'dz23_private.record_provider_webhook_event(text, text, text)',
  'dz23_private.finish_provider_webhook_event(text, text, text, text)',
  'dz23_private.f3_open_finance_webhook_targets(text, text, text)',
] as const;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-D3: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_CONEXOES_MIGRATION_ROLE");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_CONEXOES_DEPENDENCY_MISSING");
    expect(sql).toContain("pg_catalog.to_regclass('public.fin_bank_transactions') IS NULL");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE|LANGUAGE \w+ SECURITY DEFINER/u);
    expect(sql).not.toMatch(/\b(real|double precision|float|numeric)\b/u);
  });

  it('conexão e conta ligada: colunas padrão, UNIQUE (tenant_id, company_id, id), RLS forçado e políticas por empresa, sem DELETE', () => {
    for (const table of COMPANY_TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      for (const column of ['id uuid DEFAULT gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
        'created_at timestamp with time zone DEFAULT now() NOT NULL', 'updated_at timestamp with time zone DEFAULT now() NOT NULL', 'created_by text NOT NULL', 'updated_by text']) {
        expect(create, `${table}: ${column}`).toContain(column);
      }
      expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_id_key UNIQUE (tenant_id, company_id, id)`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      for (const policy of ['app_select', 'app_insert', 'app_update', 'migrator']) {
        expect(sql, `${table}_${policy}`).toContain(`CREATE POLICY ${table}_${policy} ON public.${table}`);
      }
      expect(sql, table).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(sql, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(sql, table).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
    }
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
  });

  it('conexão: provedor e item únicos, situação fechada, consentimento guardado (quem, quando, até quando, revogado), state só por hash', () => {
    const create = block(sql, 'CREATE TABLE public.fin_bank_connections (', '\n);');
    expect(create).toContain('CONSTRAINT fin_bank_connections_provider_item_key UNIQUE (provider, provider_item_id)');
    expect(create).toContain("provider = ANY (ARRAY['simulador'::text, 'polp'::text])");
    expect(create).toContain("status = ANY (ARRAY['pendente'::text, 'ativa'::text, 'expirada'::text, 'erro'::text, 'revogada'::text])");
    for (const column of ['consent_granted_at timestamp with time zone', 'consent_granted_by text', 'consent_expires_at timestamp with time zone',
      'consent_revoked_at timestamp with time zone', 'consent_revoked_by text', 'consent_expiring_notified_at timestamp with time zone',
      'institution_name text', 'last_sync_at timestamp with time zone', 'last_success_at timestamp with time zone', 'last_error_code text',
      'last_error_at timestamp with time zone', 'sync_requested_at timestamp with time zone', 'sync_cursor jsonb', 'connect_nonce_sha256 text',
      "provider_accounts jsonb DEFAULT '[]'::jsonb NOT NULL"]) {
      expect(create, column).toContain(column);
    }
    expect(create).toContain("connect_nonce_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(create).toContain("CHECK ((status <> 'pendente'::text) OR (provider_item_id IS NULL AND connect_nonce_sha256 IS NOT NULL AND connect_expires_at IS NOT NULL))");
    expect(create).toContain("CHECK ((status <> ALL (ARRAY['ativa'::text, 'expirada'::text, 'erro'::text])) OR (provider_item_id IS NOT NULL AND consent_granted_at IS NOT NULL AND consent_granted_by IS NOT NULL))");
    expect(create).toContain("CHECK ((status = 'revogada'::text) = (consent_revoked_at IS NOT NULL))");
    expect(create).not.toMatch(/\bcpf\b|\bcnpj\b|holder|document/u);
    expect(sql).toContain('GRANT UPDATE (provider_item_id, status, institution_name, provider_accounts, connect_nonce_sha256, connect_expires_at, consent_granted_at, consent_granted_by, consent_expires_at, consent_expiring_notified_at, consent_revoked_at, consent_revoked_by, last_sync_at, last_success_at, last_error_code, last_error_at, sync_requested_at, sync_cursor, updated_by) ON TABLE public.fin_bank_connections TO dz23_app;');
  });

  it('conta ligada: FK compostas para a conexão e a conta do cadastro; uma ligação ativa por conta do cadastro e por conta do provedor', () => {
    const create = block(sql, 'CREATE TABLE public.fin_bank_connection_accounts (', '\n);');
    expect(create).toContain('CONSTRAINT fin_bank_connection_accounts_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.fin_bank_connections(tenant_id, company_id, id)');
    expect(create).toContain('CONSTRAINT fin_bank_connection_accounts_bank_account_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id) REFERENCES public.fin_bank_accounts(tenant_id, company_id, id)');
    expect(create).toContain('CHECK ((unlinked_at IS NULL) = (unlinked_by IS NULL))');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_bank_connection_accounts_active_bank_account_key ON public.fin_bank_connection_accounts USING btree (tenant_id, company_id, bank_account_id) WHERE (unlinked_at IS NULL);');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_bank_connection_accounts_active_provider_account_key ON public.fin_bank_connection_accounts USING btree (tenant_id, company_id, connection_id, provider_account_id) WHERE (unlinked_at IS NULL);');
    expect(sql).toContain('GRANT UPDATE (unlinked_at, unlinked_by, updated_by) ON TABLE public.fin_bank_connection_accounts TO dz23_app;');
  });

  it('extrato: FK composta de connection_id (pendência da D1) e da dupla (conexão, conta) ligada; índice', () => {
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_connection_fkey FOREIGN KEY (tenant_id, company_id, connection_id) REFERENCES public.fin_bank_connections(tenant_id, company_id, id);');
    expect(sql).toContain('CONSTRAINT fin_bank_connection_accounts_pair_key UNIQUE (tenant_id, company_id, connection_id, bank_account_id)');
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_connection_account_fkey FOREIGN KEY (tenant_id, company_id, connection_id, bank_account_id) REFERENCES public.fin_bank_connection_accounts(tenant_id, company_id, connection_id, bank_account_id);');
    expect(sql).toContain('CREATE INDEX fin_bank_transactions_connection_idx ON public.fin_bank_transactions USING btree (tenant_id, company_id, connection_id) WHERE (connection_id IS NOT NULL);');
  });

  it('extrato: provável duplicata entre arquivo e Open Finance (duplicate_of na MESMA conta, uma por linha, imutável)', () => {
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD COLUMN duplicate_of uuid;');
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_account_id_key UNIQUE (tenant_id, company_id, bank_account_id, id);');
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_duplicate_fkey FOREIGN KEY (tenant_id, company_id, bank_account_id, duplicate_of) REFERENCES public.fin_bank_transactions(tenant_id, company_id, bank_account_id, id);');
    expect(sql).toContain('ALTER TABLE public.fin_bank_transactions ADD CONSTRAINT fin_bank_transactions_duplicate_check CHECK ((duplicate_of IS NULL) OR (duplicate_of <> id));');
    expect(sql).toContain('CREATE UNIQUE INDEX fin_bank_transactions_duplicate_key ON public.fin_bank_transactions USING btree (tenant_id, company_id, duplicate_of) WHERE (duplicate_of IS NOT NULL);');
    const guard = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.fin_bank_transaction_guard()', '$guard$;');
    expect(guard).toContain('NEW.duplicate_of IS DISTINCT FROM OLD.duplicate_of');
    expect(guard).toContain('NEW.amount_cents IS DISTINCT FROM OLD.amount_cents');
  });

  it('eventos de aviso: único por (provedor, evento), sem empresa ao receber, o app só LÊ as da própria empresa; gravar só pela função', () => {
    const create = block(sql, 'CREATE TABLE public.provider_webhook_events (', '\n);');
    expect(create).toContain('CONSTRAINT provider_webhook_events_provider_event_key UNIQUE (provider, event_id)');
    expect(create).toContain('tenant_id text,');
    expect(create).toContain('company_id text,');
    expect(create).toContain("status = ANY (ARRAY['recebido'::text, 'processado'::text, 'ignorado'::text, 'falhou'::text])");
    expect(create).toContain("payload_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(create).toContain('CHECK ((tenant_id IS NULL) = (company_id IS NULL))');
    expect(create).not.toMatch(/payload jsonb|body|raw/u);
    expect(sql).toContain('ALTER TABLE public.provider_webhook_events FORCE ROW LEVEL SECURITY;');
    expect(sql).toContain('CREATE POLICY provider_webhook_events_app_select ON public.provider_webhook_events FOR SELECT TO dz23_app');
    expect(sql).not.toMatch(/CREATE POLICY provider_webhook_events_app_(insert|update|delete)/u);
    expect(sql).toContain('GRANT SELECT ON TABLE public.provider_webhook_events TO dz23_app;');
    expect(sql).not.toMatch(/GRANT [^;]*(INSERT|UPDATE)[^;]*ON TABLE public\.provider_webhook_events/u);
  });

  it('funções SECURITY DEFINER: dono dz23_migrator, search_path = pg_catalog, sem PUBLIC, EXECUTE só para dz23_app', () => {
    for (const signature of DEFINERS) {
      const fn = signature.slice(0, signature.indexOf('('));
      const body = block(sql, `CREATE FUNCTION ${fn}(`, '$;');
      expect(body, signature).toContain('SECURITY DEFINER');
      expect(body, signature).toContain('SET search_path = pg_catalog');
      expect(sql, signature).toContain(`ALTER FUNCTION ${signature} OWNER TO dz23_migrator;`);
      expect(sql, signature).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
      expect(sql, signature).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO dz23_app;`);
      expect(sql, signature).not.toMatch(new RegExp(`GRANT EXECUTE ON FUNCTION ${signature.replace(/[\\^$.*+?()[\]{}|]/gu, '\\$&')} TO [^;]*dz23_scheduler`, 'u'));
    }
    const record = block(sql, 'CREATE FUNCTION dz23_private.record_provider_webhook_event(', '$;');
    expect(record).toContain('ON CONFLICT (provider, event_id) DO NOTHING');
    expect(record).toContain("AND event.status = 'falhou'");
    expect(record).toContain('AND event.payload_sha256 = p_sha256');
    const finish = block(sql, 'CREATE FUNCTION dz23_private.finish_provider_webhook_event(', '$;');
    expect(finish).toContain("pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(finish).toContain("AND event.status = 'recebido'");
    const targets = block(sql, 'CREATE FUNCTION dz23_private.f3_open_finance_webhook_targets(', '$;');
    expect(targets).toContain("connection.status = ANY (ARRAY['ativa', 'expirada', 'erro'])");
    expect(targets).toContain('link.unlinked_at IS NULL');
  });

  it('lista de empresas do worker (antecipada da B8): finance_worker_companies() SECURITY DEFINER, só dz23_scheduler, empresas ativas, só ids', () => {
    const signature = 'dz23_private.finance_worker_companies()';
    const body = block(sql, 'CREATE FUNCTION dz23_private.finance_worker_companies()', '$;');
    expect(body).toContain('RETURNS TABLE (tenant_id text, company_id text)');
    expect(body).toContain('SECURITY DEFINER');
    expect(body).toContain('SET search_path = pg_catalog');
    expect(body).toContain('STABLE');
    expect(body).toContain('FROM public.companies AS company');
    expect(body).toContain("WHERE company.status = 'active'");
    expect(body).not.toMatch(/\bcompany\.(name|slug)\b/u);
    expect(sql).toContain(`ALTER FUNCTION ${signature} OWNER TO dz23_migrator;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
    expect(sql).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM dz23_app;`);
    expect(sql).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO dz23_scheduler;`);
    expect(sql).not.toMatch(/GRANT EXECUTE ON FUNCTION dz23_private\.finance_worker_companies\(\) TO [^;]*dz23_app/u);
    // Bloco final: dono, search_path, SECURITY DEFINER e EXECUTE só para dz23_scheduler (e o dono).
    const check = block(sql, 'DO $f3d3_check$', '$f3d3_check$;');
    expect(check).toContain("'dz23_private.finance_worker_companies()'::pg_catalog.regprocedure");
    expect(check).toContain("'DZ23_F3_CONEXOES_WORKER_COMPANIES_UNSAFE");
    expect(check).toContain("'DZ23_F3_CONEXOES_WORKER_COMPANIES_PRIVILEGE");
    expect(check).toContain("pg_catalog.has_function_privilege('dz23_app', 'dz23_private.finance_worker_companies()', 'EXECUTE')");
    expect(down).toContain(`DROP FUNCTION ${signature};`);
  });

  it('guardas (SECURITY INVOKER): conexão revogada não volta, item e consentimento não mudam depois de gravados; evento só muda a situação e nunca é apagado', () => {
    const connection = block(sql, 'CREATE FUNCTION dz23_private.fin_bank_connection_guard()', '$guard$;');
    const account = block(sql, 'CREATE FUNCTION dz23_private.fin_bank_connection_account_guard()', '$guard$;');
    const event = block(sql, 'CREATE FUNCTION dz23_private.provider_webhook_event_guard()', '$guard$;');
    for (const [fn, codes] of [[connection, ['BANK_CONNECTION_IMMUTABLE', 'BANK_CONNECTION_REVOKED', 'BANK_CONNECTION_STATUS_INVALID']], [account, ['BANK_CONNECTION_ACCOUNT_IMMUTABLE']], [event, ['PROVIDER_WEBHOOK_EVENT_IMMUTABLE']]] as const) {
      expect(fn).toContain("SET search_path TO 'pg_catalog'");
      expect(fn).not.toContain('SECURITY DEFINER');
      for (const code of codes) expect(fn, code).toContain(`HINT = 'DZ23_${code}'`);
    }
    expect(connection).toContain("OLD.status = 'revogada'");
    expect(connection).toContain('NEW.updated_at := pg_catalog.now();');
    expect(event).toContain("TG_OP = 'DELETE'");
    expect(sql).toContain('CREATE TRIGGER trg_fin_bank_connections_guard BEFORE INSERT OR UPDATE ON public.fin_bank_connections FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_connection_guard();');
    expect(sql).toContain('CREATE TRIGGER trg_fin_bank_connection_accounts_guard BEFORE INSERT OR UPDATE ON public.fin_bank_connection_accounts FOR EACH ROW EXECUTE FUNCTION dz23_private.fin_bank_connection_account_guard();');
    expect(sql).toContain('CREATE TRIGGER trg_provider_webhook_events_guard BEFORE UPDATE OR DELETE ON public.provider_webhook_events FOR EACH ROW EXECUTE FUNCTION dz23_private.provider_webhook_event_guard();');
  });

  it('bloco final falha fechado: RLS, políticas, privilégios, gatilhos, FK, funções e dono de toda SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3d3_check$', '$f3d3_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'APP_ACCESS_MISSING', 'TRIGGER_MISSING', 'FK_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PRIVILEGE', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`'DZ23_F3_CONEXOES_${code}`);
    }
    expect(check).toContain("WHERE p.prosecdef AND n.nspname IN ('public', 'dz23_private', 'dz23_api')");
  });

  it('down: tira a FK do extrato e apaga as tabelas e funções desta migração, sem tocar no resto', () => {
    expect(down.length).toBeGreaterThan(0);
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down).toContain('ALTER TABLE public.fin_bank_transactions DROP CONSTRAINT fin_bank_transactions_connection_fkey;');
    for (const statement of ['DROP TABLE public.fin_bank_connection_accounts;', 'DROP TABLE public.fin_bank_connections;', 'DROP TABLE public.provider_webhook_events;']) {
      expect(down, statement).toContain(statement);
    }
    expect(down.indexOf('DROP CONSTRAINT fin_bank_transactions_connection_fkey')).toBeLessThan(down.indexOf('DROP TABLE public.fin_bank_connections;'));
    expect(down.indexOf('DROP TABLE public.fin_bank_connection_accounts;')).toBeLessThan(down.indexOf('DROP TABLE public.fin_bank_connections;'));
    for (const signature of DEFINERS) expect(down, signature).toContain(`DROP FUNCTION ${signature};`);
    expect(down).not.toMatch(/DROP TABLE public\.(fin_bank_accounts|fin_bank_transactions|fin_statement_imports)/u);
  });
});
