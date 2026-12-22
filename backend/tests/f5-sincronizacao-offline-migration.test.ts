import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F5-D6: migração 20261213001000_f5_sincronizacao_offline.sql (teste estático; o efeito no banco fica em
 * f5-sincronizacao-offline.integration.test.ts, banco descartável dz23_f5_d6). ADR-0008 §2.6, §2.7, §2.9 e §8; plano Tarefa D6:
 *   1. public.pos_devices (aparelho → terminal; active; last_heartbeat_at; pending_count; oldest_sold_at);
 *   2. public.pos_offline_sales (UNIQUE (tenant, empresa, aparelho, client_sale_id), fingerprint, sold_at, received_at, state,
 *      conflicts jsonb, late_sync, payload jsonb SEM dado de cartão, sale_id, resolved_at/resolved_by) — nunca apagada;
 *   3. public.pos_sales.sold_at (timestamptz nulo: data real da venda offline);
 *   4. bloco padrão F5: papel, dependências, lock_timeout, search_path vazio, RLS ENABLE + FORCE, REVOKE + GRANT mínimo, funções
 *      com search_path=pg_catalog, ON CONFLICT com alvo no serviço, conferência final; down/ com a guarda e TUDO no MESMO DO.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213001000_f5_sincronizacao_offline.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const table = (tableName: string) => code.slice(code.indexOf(`CREATE TABLE public.${tableName} (`), code.indexOf(');', code.indexOf(`CREATE TABLE public.${tableName} (`)));

describe('F5-D6: migração da sincronização offline do PDV (estático)', () => {
  it('ordena depois da C5 (000900) e antes da E4 (001050); bloco padrão F5', () => {
    expect(name > '20261213000900').toBe(true);
    expect(name < '20261213001050').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DEPENDENCY_MISSING:%'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/\bCONCURRENTLY\b/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('pos_devices: aparelho único por empresa, terminal com FK composta, contadores com CHECK, sem coluna de segredo', () => {
    const devices = table('pos_devices');
    expect(devices).toContain('CONSTRAINT pos_devices_device_key UNIQUE (tenant_id, company_id, device_id)');
    expect(devices).toContain('CONSTRAINT pos_devices_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(devices).toContain('FOREIGN KEY (tenant_id, company_id, terminal_id)\n      REFERENCES public.pos_terminals (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(devices).toContain('pending_count integer DEFAULT 0 NOT NULL');
    expect(devices).toContain('CHECK ((pending_count >= 0) AND (pending_count <= 100000))');
    expect(devices).toContain('last_heartbeat_at timestamp with time zone');
    expect(devices).toContain('oldest_sold_at timestamp with time zone');
    expect(devices).toContain('active boolean DEFAULT true NOT NULL');
    expect(devices).not.toMatch(/token|secret|password|senha/iu);
  });

  it('pos_offline_sales: UNIQUE (tenant, empresa, aparelho, venda), estados, conflitos, late_sync, payload sem cartão, sale_id com FK', () => {
    const sales = table('pos_offline_sales');
    expect(sales).toContain('CONSTRAINT pos_offline_sales_client_sale_key UNIQUE (tenant_id, company_id, device_id, client_sale_id)');
    expect(sales).toContain("CHECK ((state = ANY (ARRAY['aceita'::text, 'pendencia_estoque'::text, 'recusada'::text])))");
    expect(sales).toContain("CHECK ((fingerprint ~ '^[0-9a-f]{64}$'::text))");
    expect(sales).toContain("CHECK ((pg_catalog.jsonb_typeof(conflicts) = 'array'::text))");
    expect(sales).toContain('late_sync boolean DEFAULT false NOT NULL');
    expect(sales).toContain('sold_at timestamp with time zone NOT NULL');
    expect(sales).toContain('received_at timestamp with time zone DEFAULT pg_catalog.now() NOT NULL');
    expect(sales).toContain("(pg_catalog.jsonb_typeof(payload) = 'object'::text) AND (NOT dz23_private.f5_contains_card_number((payload)::text))");
    expect(sales).toContain('FOREIGN KEY (tenant_id, company_id, sale_id)\n      REFERENCES public.pos_sales (tenant_id, company_id, id) ON DELETE RESTRICT');
    // Recusada: com motivo e sem venda; aceita/pendência: com venda.
    expect(sales).toContain("((state = 'recusada'::text) AND (sale_id IS NULL) AND (reason_code IS NOT NULL))");
    expect(sales).toContain("((state <> 'recusada'::text) AND (sale_id IS NOT NULL))");
    expect(sales).toContain("CHECK (((resolved_at IS NULL) AND (resolved_by IS NULL) AND (resolution IS NULL))");
  });

  it('FIX-O6 A-04: os CHECK de ator exigem o ator NÃO NULO (btrim(NULL) <> \'\' vira NULL e o CHECK passaria)', () => {
    const devices = table('pos_devices');
    const sales = table('pos_offline_sales');
    expect(devices).toContain("((NOT active) AND (deactivated_at IS NOT NULL) AND (deactivated_by IS NOT NULL) AND (pg_catalog.btrim(deactivated_by) <> ''))");
    expect(sales).toContain("((resolved_at IS NOT NULL) AND (resolved_by IS NOT NULL) AND (pg_catalog.btrim(resolved_by) <> '')");
    // Nenhum btrim de ator sem a guarda de NULL logo antes.
    for (const column of ['deactivated_by', 'resolved_by']) {
      expect(code.split(`pg_catalog.btrim(${column})`).length - 1, column).toBe(code.split(`(${column} IS NOT NULL) AND (pg_catalog.btrim(${column})`).length - 1);
    }
  });

  it('pos_sales.sold_at: coluna nula (venda online) com comentário', () => {
    expect(code).toContain('ALTER TABLE public.pos_sales ADD COLUMN sold_at timestamp with time zone;');
    expect(code).toContain("COMMENT ON COLUMN public.pos_sales.sold_at IS");
  });

  it('gatilhos: unidade do aparelho = a do terminal; venda offline só-inserção salvo a resolução (pendência → aceita); nada é apagado', () => {
    expect(code).toContain('CREATE TRIGGER trg_pos_devices_scope BEFORE INSERT OR UPDATE ON public.pos_devices');
    expect(code).toContain('CREATE TRIGGER trg_pos_devices_no_delete BEFORE DELETE ON public.pos_devices');
    expect(code).toContain('CREATE TRIGGER trg_pos_offline_sales_guard BEFORE UPDATE ON public.pos_offline_sales');
    expect(code).toContain('CREATE TRIGGER trg_pos_offline_sales_no_delete BEFORE DELETE ON public.pos_offline_sales');
    const guard = code.slice(code.indexOf('CREATE FUNCTION dz23_private.f5_pos_offline_sales_guard()'), code.indexOf('$guard$;'));
    for (const column of ['payload', 'fingerprint', 'client_sale_id', 'device_id', 'sold_at', 'received_at', 'sale_id', 'conflicts', 'late_sync']) {
      expect(guard, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    expect(guard).toContain("OLD.state = 'pendencia_estoque'");
    expect(code).toMatch(/SET search_path TO 'pg_catalog'/u);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
  });

  it('RLS ENABLE + FORCE com políticas por empresa e unidade; REVOKE ALL; GRANT mínimo (sem DELETE; UPDATE só nas colunas que mudam)', () => {
    for (const tableName of ['pos_devices', 'pos_offline_sales']) {
      expect(code).toContain(`ALTER TABLE public.${tableName} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${tableName} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${tableName} FROM PUBLIC;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${tableName} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${tableName} TO dz23_app;`);
      expect(code).toContain(`CREATE POLICY ${tableName}_app_select ON public.${tableName} FOR SELECT TO dz23_app`);
      expect(code).toContain(`CREATE POLICY ${tableName}_migrator ON public.${tableName} TO dz23_migrator USING (true) WITH CHECK (true);`);
    }
    expect(code).toContain('GRANT UPDATE (terminal_id, active, last_heartbeat_at, pending_count, oldest_sold_at, deactivated_at, deactivated_by, updated_at, updated_by) ON TABLE public.pos_devices TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (state, resolved_at, resolved_by, resolution, updated_at, updated_by) ON TABLE public.pos_offline_sales TO dz23_app;');
    expect(code).toContain("current_setting('dz23.business_unit_ids'::text, true)");
    expect(code).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
  });

  it('conferência final: RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e a coluna nova', () => {
    const final = code.slice(code.indexOf('DO $f5d6_check$'));
    for (const piece of ['relrowsecurity', 'relforcerowsecurity', "'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'", 'trg_pos_offline_sales_guard', 'trg_pos_devices_scope',
      "'search_path=pg_catalog' = ANY (p.proconfig)", 'aclexplode', 'pos_sales', 'sold_at', 'pos_offline_sales_client_sale_key']) {
      expect(final, piece).toContain(piece);
    }
  });

  it('down/: marcador da transação, papel e transação conferidos ANTES de tudo, recusa com venda offline ou aparelho gravado, e TUDO no MESMO DO', () => {
    expect(downCode).toContain("SELECT pg_catalog.set_config('dz23.f5_down_xid', pg_catalog.txid_current()::text, true);");
    const body = downCode.slice(downCode.indexOf('DO $f5d6_down$'), downCode.indexOf('$f5d6_down$;'));
    const role = body.indexOf("IF CURRENT_USER <> 'dz23_migrator'");
    const transaction = body.indexOf('IF pg_catalog.txid_current_if_assigned() IS NULL');
    const refuse = body.indexOf("RAISE EXCEPTION 'DZ23_F5_SINCRONIZACAO_OFFLINE_DOWN_COM_DADOS:%'");
    const firstDrop = body.indexOf('DROP ');
    expect(role).toBeGreaterThan(0);
    expect(transaction).toBeGreaterThan(role);
    expect(refuse).toBeGreaterThan(transaction);
    expect(firstDrop).toBeGreaterThan(refuse);
    for (const drop of ['DROP TABLE IF EXISTS public.pos_offline_sales', 'DROP TABLE IF EXISTS public.pos_devices', 'DROP COLUMN IF EXISTS sold_at',
      'DROP FUNCTION IF EXISTS dz23_private.f5_pos_offline_sales_guard()', 'DROP FUNCTION IF EXISTS dz23_private.f5_pos_devices_scope()']) {
      expect(body, drop).toContain(drop);
    }
    expect(downCode.slice(downCode.indexOf('$f5d6_down$;') + '$f5d6_down$;'.length).trim()).toBe('SET LOCAL search_path TO DEFAULT;');
  });
});
