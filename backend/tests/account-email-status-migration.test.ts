import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * SEG-13: migrações 20261229000100_seg_email_comprovado_na_credencial.sql e
 * 20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql (teste estático). O efeito das duas no banco está em
 * account-access-ownership.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261229000100_seg_email_comprovado_na_credencial.sql';
const read = (path: string) => {
  const url = new URL(path, scriptsDir);
  if (!existsSync(url)) throw new Error(`arquivo ausente: ${url.pathname}`);
  return readFileSync(url, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe(`migração ${name}`, () => {
  it('roda na transação do motor, como migrador, com lock_timeout curto e search_path vazio', () => {
    const sql = read(name);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("RAISE EXCEPTION 'DZ23_SEG_EMAIL_COMPROVADO_MIGRATION_ROLE:%'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
  });

  it('mexe só na coluna nova, nas chaves de acesso e nas sessões: não toca em senha, não abre privilégio e não desliga proteção', () => {
    for (const text of [read(name), read(`down/${name}`)]) {
      expect(code(text)).not.toMatch(/POLICY|TRUNCATE|DROP TABLE|GRANT |(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE|NO FORCE|password_hash/u);
      expect(new Set([...code(text).matchAll(/ALTER TABLE (\S+)/gu)].map((match) => match[1]))).toEqual(new Set(['public.user_credentials']));
    }
    // A volta só acrescenta no histórico quem já tinha comprovado o e-mail.
    expect(code(read(`down/${name}`))).not.toMatch(/UPDATE|DELETE FROM/u);
    expect([...code(read(`down/${name}`)).matchAll(/INSERT INTO (\S+)/gu)].map((match) => match[1])).toEqual(['public.auth_session_audit_events']);
    const sql = code(read(name));
    expect([...sql.matchAll(/UPDATE (public\.\S+) AS \w+\s+SET ([^\n]+)/gu)].map((match) => [match[1], match[2]])).toEqual([
      ['public.user_credentials', 'email_verified = false'],
      ['public.auth_sessions', "status = 'revoked', revoked_at = pg_catalog.now(), updated_at = pg_catalog.now()"],
    ]);
    expect([...sql.matchAll(/DELETE FROM (\S+)/gu)].map((match) => match[1])).toEqual(['public.passkey_challenges', 'public.user_passkeys']);
    expect([...sql.matchAll(/INSERT INTO (\S+)/gu)].map((match) => match[1])).toEqual(Array(3).fill('public.auth_session_audit_events'));
    // Cada retirada só alcança conta com convite aceito; a anotação para conferência também.
    expect(sql.match(/invitation\.consumed_at IS NOT NULL/gu)).toHaveLength(5);
    // Quem já estava comprovado numa volta anterior fica fora de tudo. A administração master fica fora das três retiradas e é anotada.
    expect(sql.match(/reason_code = 'EMAIL_PROOF_RECORDED'/gu)).toHaveLength(5);
    expect(sql.match(/master\.role = 'platform_owner' AND master\.status = 'active'/gu)).toHaveLength(8);
  });
  it('o down recusa fora de transação e tira a coluna', () => {
    const down = read(`down/${name}`);
    for (const text of ['DZ23_SEG_EMAIL_COMPROVADO_DOWN_NOT_IN_TRANSACTION', 'DROP COLUMN email_verified']) expect(down).toContain(text);
  });
});

const requestsName = '20261229000101_seg_pedido_de_revisao_do_segundo_fator.sql';
describe(`migração ${requestsName}`, () => {
  it('cria a tabela com RLS forçado e o mínimo de privilégio, sem mexer em dado', () => {
    const sql = code(read(requestsName));
    expect(sql).not.toMatch(/DELETE FROM|INSERT INTO|TRUNCATE TABLE|DROP TABLE|(CREATE|ALTER) ROLE|BYPASSRLS|SECURITY DEFINER|DISABLE|NO FORCE|^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    for (const mode of ['ENABLE', 'FORCE']) expect(sql).toContain(`ALTER TABLE public.auth_second_factor_requests ${mode} ROW LEVEL SECURITY;`);
    expect(sql.match(/^GRANT [^\n]+/gmu)).toEqual([
      'GRANT SELECT ON TABLE public.auth_second_factor_requests TO dz23_app;',
      'GRANT INSERT (id, user_id, origin, status) ON TABLE public.auth_second_factor_requests TO dz23_app;',
      'GRANT UPDATE (status, resolved_at, resolved_by, reason, identity_check, refusal) ON TABLE public.auth_second_factor_requests TO dz23_app;',
    ]);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
  });

  it('a administração master lê do histórico só as anotações da conferência, e o down tira essa leitura', () => {
    const policy = /CREATE POLICY auth_session_audit_platform_review_select [^;]+;/u.exec(read(requestsName))?.[0] ?? '';
    expect(policy).toContain('FOR SELECT TO dz23_app');
    expect(policy).toContain('dz23.platform_actor_id');
    expect(policy).toContain("reason_code IN ('EMAIL_PROOF_REVIEW_PENDING', 'EMAIL_PROOF_RECORDED')");
    expect(read(`down/${requestsName}`)).toContain('DROP POLICY auth_session_audit_platform_review_select ON public.auth_session_audit_events;');
  });

  it('a política de auditoria só ganha as duas ações novas, e o down devolve a de antes', () => {
    const policy = (text: string) => /CREATE POLICY auth_session_audit_app_insert [^\n]+/u.exec(text)?.[0].replaceAll('pg_catalog.', '');
    const original = policy(read('20261128100000_baseline_dz23_v1.sql'));
    expect(policy(read(requestsName))?.replace(", 'credential_removed'::text, 'second_factor_request'::text", '')).toBe(original);
    expect(policy(read(`down/${requestsName}`))).toBe(original);
    expect(read(`down/${requestsName}`)).toContain('DZ23_SEG_SEGUNDO_FATOR_DOWN_NOT_IN_TRANSACTION');
  });
});
