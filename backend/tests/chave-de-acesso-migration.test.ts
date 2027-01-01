import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * Migração da chave de acesso e dos códigos de recuperação da conta. Conferência estática do SQL; o efeito no banco real está em
 * chave-de-acesso.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261229000500_chave_de_acesso_e_codigos_da_conta.sql';
const read = (path: string) => readFileSync(new URL(path, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
const sql = read(name);
const down = read(`down/${name}`);
const scope = "((user_id)::text = pg_catalog.current_setting('dz23.credential_user_id'::text, true))";

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, sem mexer em dado', () => {
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
  });

  it('códigos só como hash, no máximo 10, com RLS forçado por pessoa e privilégio mínimo', () => {
    expect(sql).toContain('cardinality(codes_hash) <= 10');
    expect(sql).toContain('ALTER TABLE public.account_recovery_codes FORCE ROW LEVEL SECURITY;');
    for (const action of ['select', 'insert', 'update', 'delete']) {
      expect(sql).toContain(`CREATE POLICY account_recovery_codes_app_${action} ON public.account_recovery_codes FOR ${action.toUpperCase()} TO dz23_app`);
    }
    expect(sql.split(scope).length - 1).toBe(5); // select, insert, update (USING e WITH CHECK) e delete
    expect(sql).toContain('REVOKE ALL ON TABLE public.account_recovery_codes FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;');
    expect([...sql.matchAll(/^GRANT /gmu)]).toHaveLength(1);
    for (const code of ['DZ23_CHAVE_APP_PRIVILEGE', 'DZ23_CHAVE_PUBLIC_ACCESS', 'DZ23_CHAVE_RUNTIME_ACCESS', 'DZ23_CHAVE_RLS_MISSING']) expect(sql).toContain(code);
  });

  it('a identidade Google só pode ser lida pela própria pessoa, sem nova permissão de gravar', () => {
    expect([...sql.matchAll(/^CREATE POLICY \S+ ON public\.google_auth_identities FOR (\w+)/gmu)].map((match) => match[1])).toEqual(['SELECT']);
  });

  it('a volta recusa apagar códigos que ainda valem e desfaz tudo o que a ida criou', () => {
    expect(down).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(down.indexOf('DZ23_CHAVE_CODIGOS_EM_USO')).toBeLessThan(down.indexOf('DROP TABLE public.account_recovery_codes;'));
    for (const statement of ['DROP POLICY google_auth_identities_own_select', 'DROP COLUMN session_id', 'DROP TABLE public.account_recovery_codes;']) expect(down).toContain(statement);
  });
});

const suspension = '20261229000510_chave_de_acesso_suspensa_e_aviso.sql';

describe(`migração ${suspension}`, () => {
  const up = read(suspension);
  const back = read(`down/${suspension}`);

  it('roda na transação do motor, como migrador, sem mexer em dado: toda coluna nova aceita vazio', () => {
    expect(up).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(up).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE|GRANT)\b/imu);
    expect([...up.matchAll(/ADD COLUMN (\w+) ([^;]+);/gu)].map((match) => match[1])).toEqual(['suspended_at', 'origin', 'notice_event', 'notice_device']);
    expect(up).not.toMatch(/ADD COLUMN[^;]*NOT NULL/u);
  });

  it('só o desafio da entrada existe sem pessoa; aviso só com evento e aparelho curtos', () => {
    expect(up).toContain("CHECK (user_id IS NOT NULL OR purpose = 'authentication'::text)");
    expect(up).toContain('pg_catalog.char_length(notice_event) BETWEEN 1 AND 60');
    expect(up).toContain('pg_catalog.char_length(notice_device) BETWEEN 1 AND 80');
  });

  it('a volta exige transação e recusa enquanto houver chave suspensa', () => {
    expect(back).toContain('DZ23_CHAVE_DOWN_NOT_IN_TRANSACTION');
    expect(back.indexOf('DZ23_CHAVE_SUSPENSA_EM_USO')).toBeLessThan(back.indexOf('DROP COLUMN suspended_at'));
    for (const column of ['suspended_at', 'origin', 'notice_event', 'notice_device']) expect(back).toContain(`DROP COLUMN ${column}`);
  });
});

const inDatabase = '20261229000520_chave_de_acesso_suspensao_no_banco.sql';

describe(`migração ${inDatabase}`, () => {
  const up = read(inDatabase);
  const back = read(`down/${inDatabase}`);
  const functions = ['passkey_suspended_use', 'passkeys_suspend_on_password_link', 'passkey_registered_after_password_link'];
  const triggers = [
    'trg_user_passkeys_suspended_use', 'trg_auth_password_reset_tokens_suspend_passkeys', 'trg_billing_onboarding_requests_suspend_passkeys', 'trg_user_passkeys_after_password_link',
  ];

  it('roda na transação do motor, como migrador, sem dar acesso novo a ninguém', () => {
    expect(up).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(up).toContain("SET LOCAL lock_timeout = '5s';");
    expect(up).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(up).not.toMatch(/\bGRANT\b|SECURITY DEFINER/u);
    expect([...up.matchAll(/^CREATE FUNCTION dz23_private\.(\w+)\(\) RETURNS trigger\n {4}LANGUAGE plpgsql\n {4}SET search_path TO 'pg_catalog'$/gmu)].map((match) => match[1])).toEqual(functions);
    for (const name of functions) {
      expect(up).toContain(`ALTER FUNCTION dz23_private.${name}() OWNER TO dz23_migrator;`);
      expect(up).toContain(`REVOKE ALL ON FUNCTION dz23_private.${name}() FROM PUBLIC;`);
    }
  });

  it('os gatilhos existem antes de a ida suspender as chaves anteriores à última troca de senha por link', () => {
    expect([...up.matchAll(/^CREATE TRIGGER (\w+)/gmu)].map((match) => match[1])).toEqual(triggers);
    const suspend = up.indexOf('UPDATE public.user_passkeys AS passkey SET suspended_at = pg_catalog.now()');
    expect(suspend).toBeGreaterThan(up.lastIndexOf('CREATE TRIGGER'));
    expect(up.slice(suspend)).toContain('link.consumed_at >= passkey.created_at');
    expect(up.slice(suspend)).toContain('request.setup_token_consumed_at >= passkey.created_at');
    expect(up).not.toMatch(/^(DELETE|INSERT|TRUNCATE)\b/imu);
  });

  it('a volta exige transação, tira tudo o que a ida criou sem reativar chave e vem antes da volta da anterior', () => {
    expect(back).toContain('DZ23_CHAVE_DOWN_NOT_IN_TRANSACTION');
    for (const name of triggers) expect(back).toContain(`DROP TRIGGER ${name} ON public.`);
    for (const name of functions) expect(back.indexOf(`DROP FUNCTION dz23_private.${name}();`)).toBeGreaterThan(back.lastIndexOf('DROP TRIGGER'));
    expect(back).not.toMatch(/^\s*(UPDATE|DELETE)\b/imu);
    const previous = read(`down/${suspension}`);
    expect(previous.indexOf('DZ23_CHAVE_DOWN_ORDER')).toBeGreaterThan(0);
    expect(previous.indexOf('DZ23_CHAVE_DOWN_ORDER')).toBeLessThan(previous.indexOf('DROP COLUMN suspended_at'));
  });
});
