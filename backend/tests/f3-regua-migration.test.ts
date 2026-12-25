import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { DUNNING_CHANNELS } from '../api/src/dunning/channels/channel.port.js';
import { DEFAULT_POLICY_STEPS, DUNNING_DISPATCH_STATUSES, DUNNING_MESSAGE_STATUSES } from '../api/src/dunning/dunning.repository.js';
import { DUNNING_TEMPLATE_KEYS } from '../api/src/dunning/templates.js';

/*
 * F3-E7: a migração 20261203001600 (texto). O comportamento no Postgres está em dunning.integration.test.ts
 * (banco descartável dz23_f3_e7).
 *   - 5 tabelas no bloco padrão da F3 (RLS forçado, políticas por empresa, FK compostas, privilégio mínimo sem
 *     DELETE para o app, UPDATE só nas colunas de andamento);
 *   - mensagem: única por (parcela, passo, canal); só o SHA-256 do corpo (nenhuma coluna de texto/destinatário);
 *   - despacho: no máximo um vivo por cliente, canal e dia (índice único parcial);
 *   - janela 8h–20h no banco; passos de −30 a 120 dias; canais e modelos fechados;
 *   - nova versão de f3_provision_finance_defaults: tudo da 000700 MAIS a régua padrão (os 5 passos do plano),
 *     ids por HKDF; chamada para toda empresa;
 *   - fin_dunning_opt_out_scope (SECURITY DEFINER) devolve só a empresa do token;
 *   - bloco final: confere tudo e o dono (proowner) de toda SECURITY DEFINER dos esquemas da aplicação.
 */
const scripts = resolve(import.meta.dirname, '../api/src/database/migration/scripts');
const name = '20261203001600_f3_regua.sql';
const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(resolve(scripts, name));
const down = read(resolve(scripts, 'down', name));
const b7 = read(resolve(scripts, '20261203000700_f3_dre_gerencial.sql'));
const TABLES = ['fin_dunning_policies', 'fin_dunning_steps', 'fin_dunning_dispatches', 'fin_dunning_messages', 'fin_party_dunning_prefs'] as const;
const list = (values: readonly string[]) => `ARRAY[${values.map((value) => `'${value}'::text`).join(', ')}]`;

function block(text: string, start: string, end: string): string {
  const from = text.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  const to = text.indexOf(end, from + start.length);
  expect(to, end).toBeGreaterThan(from);
  return text.slice(from, to + end.length);
}

describe(`F3-E7: migração ${name}`, () => {
  it('existe, com o padrão do motor: lock_timeout, papel do migrador, dependências, search_path vazio, sem BEGIN/COMMIT', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_F3_REGUA_MIGRATION_ROLE");
    for (const table of ['fin_installments', 'fin_charges', 'parties', 'fin_dre_layouts']) expect(sql, table).toContain(`pg_catalog.to_regclass('public.${table}') IS NULL`);
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/TRUNCATE\s+(TABLE\s+)?public|DROP TABLE|DELETE FROM|BYPASSRLS|PASSWORD|(CREATE|ALTER) ROLE/u);
  });

  it('as 5 tabelas: colunas padrão, FK compostas e RLS forçado com políticas por empresa (sem DELETE para o app)', () => {
    for (const table of TABLES) {
      const create = block(sql, `CREATE TABLE public.${table} (`, '\n);');
      expect(create, table).toContain('tenant_id text NOT NULL');
      expect(create, table).toContain('company_id text NOT NULL');
      expect(create, table).toContain('created_by text NOT NULL');
      expect(create, table).toContain(`CONSTRAINT ${table}_tenant_company_`);
      expect(create, table).not.toMatch(/numeric|double precision|real\b/u);
      expect(sql).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(sql).toContain(`CREATE POLICY ${table}_app_select ON public.${table}`);
      expect(sql).toContain(`CREATE POLICY ${table}_migrator ON public.${table}`);
      expect(sql).not.toContain(`CREATE POLICY ${table}_app_delete`);
      expect(sql).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(sql).not.toMatch(/GRANT [^;]*DELETE[^;]*TO dz23_app/u);
    expect(sql).not.toContain('CREATE POLICY fin_dunning_policies_app_insert');
    expect(sql).toContain("current_setting('dz23.tenant_id'::text, true)");
    expect(sql).toContain("current_setting('dz23.company_id'::text, true)");
    const messages = block(sql, 'CREATE TABLE public.fin_dunning_messages (', '\n);');
    expect(messages).toContain('FOREIGN KEY (tenant_id, company_id, installment_id) REFERENCES public.fin_installments(tenant_id, company_id, id)');
    expect(messages).toContain('FOREIGN KEY (tenant_id, company_id, step_id) REFERENCES public.fin_dunning_steps(tenant_id, company_id, id)');
    expect(messages).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
    expect(messages).toContain('FOREIGN KEY (tenant_id, company_id, dispatch_id) REFERENCES public.fin_dunning_dispatches(tenant_id, company_id, id)');
    expect(block(sql, 'CREATE TABLE public.fin_party_dunning_prefs (', '\n);')).toContain('FOREIGN KEY (tenant_id, company_id, party_id) REFERENCES public.parties(tenant_id, company_id, id)');
  });

  it('mensagem: única por (parcela, passo, canal); estados do plano; só o hash do corpo, nenhum texto nem destinatário guardado', () => {
    const create = block(sql, 'CREATE TABLE public.fin_dunning_messages (', '\n);');
    expect(create).toContain('CONSTRAINT fin_dunning_messages_installment_step_channel_key UNIQUE (installment_id, step_id, channel)');
    expect(create).toContain(`status = ANY (${list(DUNNING_MESSAGE_STATUSES)})`);
    expect(create).toContain(`channel = ANY (${list(DUNNING_CHANNELS)})`);
    expect(create).toContain("body_sha256 ~ '^[0-9a-f]{64}$'::text");
    expect(create).toContain('attempts BETWEEN 0 AND 3');
    expect(create).not.toMatch(/\b(body|text|recipient|to_address|destination|contact|email|phone)\b text/u);
    expect(create).toMatch(/status <> 'enviada'::text\) OR \(sent_at IS NOT NULL AND provider_message_id IS NOT NULL AND body_sha256 IS NOT NULL/u);
    expect(create).toMatch(/status <> 'pulada'::text\) OR \(skip_reason IS NOT NULL/u);
  });

  it('despacho: um vivo por cliente, canal e dia; janela 8h–20h; passos de −30 a 120 com canais e modelos fechados', () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_dunning_dispatches_one_per_day ON public\.fin_dunning_dispatches USING btree \(tenant_id, company_id, party_id, channel, local_date\)\s+WHERE \(status = ANY \(ARRAY\['enviando'::text, 'enviada'::text, 'incerta'::text\]\)\);/u);
    expect(block(sql, 'CREATE TABLE public.fin_dunning_dispatches (', '\n);')).toContain(`status = ANY (${list(DUNNING_DISPATCH_STATUSES)})`);
    const policies = block(sql, 'CREATE TABLE public.fin_dunning_policies (', '\n);');
    expect(policies).toContain("quiet_start time without time zone DEFAULT '08:00:00'::time without time zone NOT NULL");
    expect(policies).toContain("quiet_end time without time zone DEFAULT '20:00:00'::time without time zone NOT NULL");
    expect(policies).toContain("quiet_start >= '08:00:00'::time without time zone AND quiet_end <= '20:00:00'::time without time zone AND quiet_start < quiet_end");
    expect(policies).toContain('allow_sunday boolean DEFAULT false NOT NULL');
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_dunning_policies_one_default ON public\.fin_dunning_policies USING btree \(tenant_id, company_id\) WHERE is_default;/u);
    const steps = block(sql, 'CREATE TABLE public.fin_dunning_steps (', '\n);');
    expect(steps).toContain('offset_days BETWEEN (-30) AND 120');
    expect(steps).toContain(`channels <@ ${list(DUNNING_CHANNELS)}`);
    expect(steps).toContain(`template_key = ANY (${list(DUNNING_TEMPLATE_KEYS)})`);
    expect(sql).toMatch(/CREATE UNIQUE INDEX fin_dunning_steps_live_offset ON public\.fin_dunning_steps USING btree \(tenant_id, company_id, policy_id, offset_days\) WHERE \(removed_at IS NULL\);/u);
  });

  it('privilégio mínimo: UPDATE só nas colunas de andamento (identidade, parcela, passo, cliente e autoria nunca)', () => {
    for (const table of ['fin_dunning_messages', 'fin_dunning_dispatches', 'fin_dunning_steps', 'fin_dunning_policies', 'fin_party_dunning_prefs']) {
      const update = block(sql, `GRANT UPDATE (`, `ON TABLE public.${table} TO dz23_app;`).split('GRANT UPDATE (').at(-1)!;
      for (const column of ['id', 'tenant_id', 'company_id', 'created_by', 'created_at', 'installment_id', 'step_id', 'party_id', 'policy_id', 'offset_days', 'is_default']) {
        expect(update, `${table}.${column}`).not.toMatch(new RegExp(`(^|[ ,(])${column}[,)]`, 'u'));
      }
    }
  });

  it('nova versão da função de padrões: tudo da 000700 MAIS a régua padrão (os 5 passos), ids por HKDF', () => {
    const fn = block(sql, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    const previous = block(b7, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    // Tudo o que a versão anterior fazia, igual (até o fim do bloco do DRE).
    const previousBody = block(previous, 'BEGIN\n', '    ORDER BY line.line_position;\n  END IF;');
    expect(fn).toContain(previousBody);
    expect(fn).toContain("dz23_private.deterministic_uuid('dz23:f3:dunning-default-policy:v1', ARRAY[p_tenant_id, p_company_id])");
    expect(fn).toContain("dz23_private.deterministic_uuid('dz23:f3:dunning-default-step:v1', ARRAY[p_tenant_id, p_company_id, step.offset_days::text])");
    expect(fn).not.toContain('current_setting');
    const steps = [...fn.matchAll(/\((\d+), (-?\d+), ARRAY\[([^\]]+)\]::text\[\], '([a-z_]+)'\)/gu)].map((match) => ({
      position: Number(match[1]), offsetDays: Number(match[2]), channels: [...match[3]!.matchAll(/'([a-z]+)'/gu)].map((item) => item[1]), templateKey: match[4],
    }));
    expect(steps).toEqual(DEFAULT_POLICY_STEPS.map(({ position, offsetDays, channels, templateKey }) => ({ position, offsetDays, channels, templateKey })));
    expect(sql).toContain('ALTER FUNCTION dz23_private.f3_provision_finance_defaults(text, text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.f3_provision_finance_defaults(text, text) TO dz23_app;');
    expect(sql).toMatch(/PERFORM dz23_private\.f3_provision_finance_defaults\(company\.tenant_id, company\.id::text\)\s+FROM public\.companies AS company;/u);
  });

  it('link "não quero mais receber": função SECURITY DEFINER devolve só a empresa; EXECUTE só para o app', () => {
    const fn = block(sql, 'CREATE FUNCTION dz23_private.fin_dunning_opt_out_scope(p_token_hash text) RETURNS TABLE(tenant_id text, company_id text)', '$scope$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("p_token_hash ~ '^[0-9a-f]{64}$'");
    expect(sql).toContain('ALTER FUNCTION dz23_private.fin_dunning_opt_out_scope(text) OWNER TO dz23_migrator;');
    expect(sql).toContain('REVOKE ALL ON FUNCTION dz23_private.fin_dunning_opt_out_scope(text) FROM PUBLIC;');
    expect(sql).toContain('GRANT EXECUTE ON FUNCTION dz23_private.fin_dunning_opt_out_scope(text) TO dz23_app;');
  });

  it('bloco final: RLS, políticas, privilégios, gatilhos, funções (dono, search_path, ACL) e dono de TODA SECURITY DEFINER', () => {
    const check = block(sql, 'DO $f3e7_check$', '$f3e7_check$;');
    for (const code of ['RLS_MISSING', 'POLICY_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING', 'FUNCTION_UNSAFE', 'FUNCTION_PUBLIC', 'DEFAULTS_MISSING', 'SECURITY_DEFINER_OWNER']) {
      expect(check, code).toContain(`DZ23_F3_REGUA_${code}`);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(check).toContain('p.proowner IS DISTINCT FROM v_migrator');
  });

  it('down/: só à mão, como dz23_migrator; volta a função da 000700 e apaga as 5 tabelas e as funções novas', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    for (const table of TABLES) expect(down).toContain(`DROP TABLE public.${table};`);
    expect(down).toContain('DROP FUNCTION dz23_private.fin_dunning_opt_out_scope(text);');
    const restored = block(down, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;');
    expect(restored).toBe(block(b7, 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void', '$provision$;'));
    expect(down).not.toMatch(/^\s*(BEGIN|COMMIT)\s*;/imu);
    // F3-FIX5: com preferência de não contato gravada (saída ou canais), recusa ANTES de qualquer DROP e pede para exportar.
    expect(down).toMatch(/PERFORM 1 FROM public\.fin_party_dunning_prefs AS pr\s+WHERE pr\.opted_out OR pr\.channels IS NOT NULL/u);
    expect(down.indexOf('DZ23_F3_REGUA_DOWN_HAS_PREFS')).toBeGreaterThan(0);
    expect(down.indexOf('DZ23_F3_REGUA_DOWN_HAS_PREFS')).toBeLessThan(down.indexOf('DROP '));
  });

  it('F6-FIX-ABERTURA-FUSO: a 20261222000899 é esta função com só o dia trocado (fuso da empresa), e o down dela devolve esta, igual', () => {
    const START = 'CREATE OR REPLACE FUNCTION dz23_private.f3_provision_finance_defaults(p_tenant_id text, p_company_id text) RETURNS void';
    const next = '20261222000899_f6_abertura_da_conta_no_fuso.sql';
    const here = block(sql, START, '$provision$;');
    const there = block(read(resolve(scripts, next)), START, '$provision$;');
    const lines = (text: string) => text.split('\n').filter((line) => !line.trim().startsWith('--'));
    const [old, current] = [lines(here), lines(there)];
    expect(old.filter((line) => !current.includes(line))).toEqual(["  v_today date := pg_catalog.timezone('America/Sao_Paulo', pg_catalog.now())::date;"]);
    expect(current.filter((line) => !old.includes(line)).filter((line) => line !== '')).toEqual([
      '  v_today date;',
      '  SELECT (pg_catalog.now() AT TIME ZONE company.timezone)::date INTO STRICT v_today',
      '    FROM public.companies AS company',
      '   WHERE company.id::text = p_company_id AND company.tenant_id = p_tenant_id;',
    ]);
    expect(block(read(resolve(scripts, 'down', next)), START, '$provision$;')).toBe(here);
  });
});
