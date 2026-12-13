import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-D6: migração 20261210000560_f4_certificados_e_segredos.sql (teste estático; o efeito no banco fica em
 * f4-certificados.integration.test.ts, banco descartável dz23_f4_d6).
 *   1. public.fiscal_certificates: SÓ metadados do A1 (CNPJ, titular, emissor, série, validade, impressão digital
 *      SHA-256, cadeia, provedor), só inserção, ligado ao estabelecimento por FK composta; nenhuma coluna de senha ou
 *      arquivo.
 *   2. public.fiscal_certificate_expiry_alerts: um alerta por (certificado, 30/15/7/1 dias), só inserção.
 *   3. public.fiscal_establishment_secrets: CSC da NFC-e cifrado (envelope AES-256-GCM da cripto de
 *      integration_connections), um por (estabelecimento, tipo); UPDATE só do envelope e do identificador.
 *   4. RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id, sem DELETE, GRANT mínimo a dz23_app, bloco final.
 *   5. down/ recusa com dado e desfaz tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000560_f4_certificados_e_segredos.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

const TABLES = ['fiscal_certificates', 'fiscal_certificate_expiry_alerts', 'fiscal_establishment_secrets'] as const;

describe('F4-D6: migração dos certificados e segredos fiscais (estático)', () => {
  it('existe com o down/, ordena depois da C1 (e da D4) e confere o papel e as dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000400_f4_regras_e_calculos.sql').toBe(true);
    expect(name > '20261210000550').toBe(true);
    expect(name < '20261210000600').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_MIGRATION_ROLE:%'");
    expect(code).toMatch(/to_regclass\(dependency\)/u);
    expect(code).toContain("'public.company_establishments'");
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('fiscal_certificates guarda só metadados, ligado ao estabelecimento, com regras no banco', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_certificates (', '\n);');
    for (const column of ['id uuid NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL', 'establishment_id uuid NOT NULL',
      'provider_id text NOT NULL', 'provider_certificate_ref text', 'cnpj text NOT NULL', 'subject text NOT NULL', 'issuer text NOT NULL',
      'serial_number text NOT NULL', 'not_before timestamp with time zone NOT NULL', 'not_after timestamp with time zone NOT NULL',
      'sha256_fingerprint text NOT NULL', 'chain_status text NOT NULL', 'chain_length integer NOT NULL', 'root_subject text',
      'request_sha256 text NOT NULL', 'created_at timestamp with time zone DEFAULT now() NOT NULL', 'created_by text NOT NULL']) {
      expect(table, column).toContain(column);
    }
    expect(table).not.toMatch(/\b(?:senha|password|pfx|base64|chave_privada|private_key|updated_at)\b/u);
    expect(table).toContain('CONSTRAINT fiscal_certificates_tenant_company_id_key UNIQUE (tenant_id, company_id, id)');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, establishment_id) REFERENCES public.company_establishments(tenant_id, company_id, id)');
    expect(table).toContain("CHECK (provider_id = ANY (ARRAY['focus_nfe'::text, 'open_notas_br'::text]))");
    expect(table).toContain('CHECK (dz23_private.f4_cnpj_normalized(cnpj) IS NOT DISTINCT FROM cnpj)');
    expect(table).toContain("CHECK (sha256_fingerprint ~ '^[0-9a-f]{64}$'::text)");
    expect(table).toContain('CHECK (not_after > not_before)');
    expect(table).toContain("CHECK (chain_status = ANY (ARRAY['autoassinado'::text, 'completa'::text, 'incompleta'::text]))");
  });

  it('alertas: um por (certificado, limiar 30/15/7/1), só inserção', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_certificate_expiry_alerts (', '\n);');
    expect(table).toContain('CONSTRAINT fiscal_certificate_expiry_alerts_once_key UNIQUE (tenant_id, company_id, certificate_id, threshold_days)');
    expect(table).toContain('CHECK (threshold_days = ANY (ARRAY[30, 15, 7, 1]))');
    expect(table).toContain('FOREIGN KEY (tenant_id, company_id, certificate_id) REFERENCES public.fiscal_certificates(tenant_id, company_id, id)');
  });

  it('segredos: CSC só como envelope AES-256-GCM, um por (estabelecimento, tipo), UPDATE só do envelope', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_establishment_secrets (', '\n);');
    expect(table).toContain('credential_envelope jsonb NOT NULL');
    expect(table).toContain("CHECK (kind = 'nfce_csc'::text)");
    expect(table).toContain("credential_envelope ?& ARRAY['version'::text, 'algorithm'::text, 'keyId'::text, 'salt'::text, 'iv'::text, 'ciphertext'::text, 'authTag'::text]");
    expect(table).toContain("(credential_envelope ->> 'algorithm'::text) = 'AES-256-GCM'::text");
    expect(table).toContain('CONSTRAINT fiscal_establishment_secrets_kind_key UNIQUE (tenant_id, company_id, establishment_id, kind)');
    expect(table).not.toMatch(/\bcsc text|plain|senha/u);
    const update = /GRANT UPDATE \(([^)]+)\) ON TABLE public\.fiscal_establishment_secrets TO dz23_app;/u.exec(code)?.[1] ?? '';
    expect(update.split(',').map((column) => column.trim())).toEqual(['public_ref', 'credential_envelope', 'key_id', 'updated_by']);
    expect(code).toContain('CREATE TRIGGER trg_fiscal_establishment_secrets_guard BEFORE UPDATE ON public.fiscal_establishment_secrets');
  });

  it('RLS ligado e forçado nas três, políticas da empresa da transação, sem DELETE, só inserção onde cabe', () => {
    for (const table of TABLES) {
      expect(code, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code, table).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(code, table).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(code, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator`);
      expect(code, table).not.toMatch(new RegExp(`GRANT[^;]*DELETE[^;]*${table}`, 'u'));
    }
    expect(code).toContain("(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))");
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_certificates TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_certificate_expiry_alerts TO dz23_app;');
    expect(code).toContain('CREATE POLICY fiscal_establishment_secrets_app_update ON public.fiscal_establishment_secrets FOR UPDATE TO dz23_app');
    expect(code).not.toMatch(/fiscal_certificates_app_update|fiscal_certificate_expiry_alerts_app_update/u);
    for (const table of ['fiscal_certificates', 'fiscal_certificate_expiry_alerts']) {
      expect(code, table).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table} FOR EACH ROW EXECUTE FUNCTION dz23_private.f4_certificates_reject_mutation();`);
    }
  });

  it('bloco final confere RLS, políticas, privilégios, gatilhos, funções e o dono de toda SECURITY DEFINER', () => {
    const check = block(code, 'DO $f4d6_check$', '$f4d6_check$;');
    for (const marker of ['DZ23_F4_CERTIFICADOS_RLS_MISSING', 'DZ23_F4_CERTIFICADOS_POLICY_MISSING', 'DZ23_F4_CERTIFICADOS_PRIVILEGE',
      'DZ23_F4_CERTIFICADOS_TRIGGER_MISSING', 'DZ23_F4_CERTIFICADOS_FUNCTION_UNSAFE', 'DZ23_F4_CERTIFICADOS_SECURITY_DEFINER_OWNER']) {
      expect(check, marker).toContain(marker);
    }
    expect(check).toContain("n.nspname IN ('public', 'dz23_private', 'dz23_api')");
    expect(code).not.toContain('SECURITY DEFINER\n');
  });

  it('down/ recusa com dado e desfaz tabelas e funções', () => {
    expect(down).toContain("RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_MIGRATION_ROLE:%'");
    const guard = down.indexOf("RAISE EXCEPTION 'DZ23_F4_CERTIFICADOS_DOWN_HAS_ROWS:%'");
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(down.indexOf('DROP TABLE public.fiscal_certificate_expiry_alerts;'));
    for (const statement of ['DROP TABLE public.fiscal_certificate_expiry_alerts;', 'DROP TABLE public.fiscal_establishment_secrets;',
      'DROP TABLE public.fiscal_certificates;', 'DROP FUNCTION dz23_private.f4_certificates_reject_mutation();',
      'DROP FUNCTION dz23_private.fiscal_establishment_secrets_guard();']) {
      expect(down, statement).toContain(statement);
    }
  });
});
