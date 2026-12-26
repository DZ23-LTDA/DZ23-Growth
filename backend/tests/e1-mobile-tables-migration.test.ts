import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/*
 * F0-E1 (DEC-54, auditoria Qwen da B8): o app de celular não faz parte da v1. Saem as tabelas
 * public.apple_auth_identities (login Apple do app, sem código desde a B8) e
 * public.mobile_push_tokens (token de push do app, rota /api/mobile/push-tokens/current removida
 * junto). Conferência estática da migração; o efeito no banco real está em
 * e1-mobile-tables.integration.test.ts.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261128280000_e1_remove_tabelas_app_celular.sql';
const path = new URL(name, scriptsDir);
const sql = existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '';

describe(`migração ${name} (F0-E1)`, () => {
  it('existe, roda na transação do motor, como migrador, com lock_timeout curto e search_path fixo', () => {
    expect(sql.length).toBeGreaterThan(0);
    expect(sql).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK)\s*;/imu);
    expect(sql).not.toMatch(/^\\/mu);
    expect(sql).not.toMatch(/^SET (?!LOCAL )/mu);
    expect(sql).not.toMatch(/set_config\([^)]*false\)/u);
    expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
    expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(sql).not.toMatch(/(CREATE|ALTER) ROLE|PASSWORD|BYPASSRLS/u);
    expect(sql).not.toMatch(/^\s*(DELETE|UPDATE|INSERT|TRUNCATE)\b/imu);
    expect(sql).not.toMatch(/\bCASCADE\b/u);
  });

  it('derruba só as duas tabelas do app de celular, qualificadas, e falha fechado se houver dado', () => {
    const drops = [...sql.matchAll(/^DROP TABLE (.+);$/gmu)].map((match) => match[1]);
    expect(drops).toEqual(['public.apple_auth_identities', 'public.mobile_push_tokens']);
    expect(sql).toContain('DZ23_E1_APPLE_IDENTITIES_EXIST');
    expect(sql).toContain('DZ23_E1_MOBILE_PUSH_TOKENS_EXIST');
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM public\.apple_auth_identities\)/u);
    expect(sql).toMatch(/EXISTS \(SELECT 1 FROM public\.mobile_push_tokens\)/u);
  });

  // F0-E1b (auditoria Codex da E1, ALTO): sob FORCE RLS, o dz23_migrator (NOBYPASSRLS, sem
  // política nessas tabelas) não via as linhas; o EXISTS dava falso e o DROP apagava em silêncio.
  it('a trava enxerga as linhas: trava exclusiva, NO FORCE (só o dono consegue) e row_security off antes do EXISTS', () => {
    const lock = sql.indexOf('LOCK TABLE public.apple_auth_identities, public.mobile_push_tokens IN ACCESS EXCLUSIVE MODE;');
    const noForceApple = sql.indexOf('ALTER TABLE public.apple_auth_identities NO FORCE ROW LEVEL SECURITY;');
    const noForceMobile = sql.indexOf('ALTER TABLE public.mobile_push_tokens NO FORCE ROW LEVEL SECURITY;');
    const rowSecurityOff = sql.indexOf("SELECT pg_catalog.set_config('row_security', 'off', true);");
    const firstExists = sql.indexOf('EXISTS (SELECT 1 FROM public.apple_auth_identities)');
    const rowSecurityDefault = sql.indexOf('SET LOCAL row_security TO DEFAULT;');
    const firstDrop = sql.indexOf('DROP TABLE public.apple_auth_identities;');
    for (const position of [lock, noForceApple, noForceMobile, rowSecurityOff, firstExists, rowSecurityDefault, firstDrop]) {
      expect(position).toBeGreaterThan(-1);
    }
    expect(lock).toBeLessThan(noForceApple);
    expect(noForceApple).toBeLessThan(rowSecurityOff);
    expect(noForceMobile).toBeLessThan(rowSecurityOff);
    expect(rowSecurityOff).toBeLessThan(firstExists);
    expect(firstExists).toBeLessThan(rowSecurityDefault);
    expect(rowSecurityDefault).toBeLessThan(firstDrop);
    expect(sql).not.toMatch(/SET (LOCAL )?row_security\s*(=|TO)\s*'?on/iu);
  });

  // F0-E1b (auditoria DeepSeek da E1): mover qualquer DROP/ALTER destrutivo para antes da trava
  // tem de quebrar este teste.
  it('ordem: LOCK e as duas checagens vêm antes de todo DROP/ALTER destrutivo', () => {
    const lock = sql.indexOf('LOCK TABLE public.apple_auth_identities, public.mobile_push_tokens IN ACCESS EXCLUSIVE MODE;');
    const lastCheck = Math.max(
      sql.indexOf("RAISE EXCEPTION 'DZ23_E1_APPLE_IDENTITIES_EXIST'"),
      sql.indexOf("RAISE EXCEPTION 'DZ23_E1_MOBILE_PUSH_TOKENS_EXIST'"),
    );
    const checksEnd = sql.indexOf('$e1_empty$;');
    expect(lock).toBeGreaterThan(-1);
    expect(lastCheck).toBeGreaterThan(lock);
    expect(checksEnd).toBeGreaterThan(lastCheck);
    const destructive = [...sql.matchAll(/^(DROP |TRUNCATE |DELETE |ALTER TABLE [^;]*\b(DROP|RENAME)\b)/gmu)].map((match) => match.index ?? -1);
    expect(destructive.length).toBeGreaterThanOrEqual(2);
    for (const position of destructive) expect(position).toBeGreaterThan(checksEnd);
  });

  it('confere no fim que as tabelas sumiram e que o push do navegador ficou', () => {
    expect(sql).toMatch(/to_regclass\('public\.apple_auth_identities'\) IS NOT NULL/u);
    expect(sql).toMatch(/to_regclass\('public\.mobile_push_tokens'\) IS NOT NULL/u);
    expect(sql).toMatch(/to_regclass\('public\.push_subscriptions'\) IS NULL/u);
    expect(sql).toContain('DZ23_E1_MOBILE_TABLES_STILL_PRESENT');
    expect(sql).toContain('DZ23_E1_PUSH_SUBSCRIPTIONS_MISSING');
  });
});

/*
 * F0-E1b: nenhuma migração para a frente (a partir da 20261128130000; a baseline e a 110000 não
 * entram) pode ter trava "falha se houver linha" (IF [NOT] EXISTS (SELECT 1 FROM tabela)) sem antes
 * garantir que o migrador VÊ as linhas: trava exclusiva, NO FORCE ROW LEVEL SECURITY na tabela e
 * row_security off (se ainda houver RLS no caminho, a consulta dá erro em vez de mentir).
 */
describe('travas de linha nas migrações para a frente (F0-E1b)', () => {
  it('toda trava IF EXISTS (SELECT 1 FROM tabela) vem depois de LOCK, NO FORCE e row_security off', () => {
    const files = readdirSync(scriptsDir).filter((file) => file.endsWith('.sql') && file >= '20261128130000').sort();
    const guarded: string[] = [];
    for (const file of files) {
      const text = readFileSync(new URL(file, scriptsDir), 'utf8').replace(/\r\n/gu, '\n');
      for (const match of text.matchAll(/^\s*IF (?:NOT )?EXISTS \(SELECT 1 FROM ((?:public|dz23_[a-z_]+)\.[a-z_]+)/gmu)) {
        const table = match[1]!;
        const before = text.slice(0, match.index ?? 0);
        const lockLines = before.split('\n').filter((line) => line.startsWith('LOCK TABLE ') && line.endsWith(' IN ACCESS EXCLUSIVE MODE;'));
        expect(lockLines.some((line) => line.split(/[\s,]+/u).includes(table)), `${file}: ${table} sem LOCK`).toBe(true);
        expect(before, `${file}: ${table} sem NO FORCE`).toContain(`ALTER TABLE ${table} NO FORCE ROW LEVEL SECURITY;`);
        expect(before, `${file}: sem row_security off`).toContain("SELECT pg_catalog.set_config('row_security', 'off', true);");
        guarded.push(`${file}:${table}`);
      }
    }
    expect(guarded).toEqual([
      '20261128270000_b7_limpeza_final.sql:public.channel_routing',
      '20261128280000_e1_remove_tabelas_app_celular.sql:public.apple_auth_identities',
      '20261128280000_e1_remove_tabelas_app_celular.sql:public.mobile_push_tokens',
      // F1-FIX3 item 2: a 140000 (busca) passou a ter a guarda da F0 nas duas conferências.
      '20261201140000_workspace_search.sql:public.workspace_records',
      '20261201140000_workspace_search.sql:public.fiscal_documents',
      // F7-B1/B7: conferência final da fila de saída, com a guarda completa.
      '20270101000400_f7_saida_mensagens.sql:public.inbox_channel_outbox',
      // F7-LOTE-IA: conferência final das chaves de API, com a guarda completa.
      '20270101001801_f7_credenciais_de_uso.sql:public.developer_api_keys',
    ]);
  });
});
