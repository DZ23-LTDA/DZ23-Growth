import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F2-FIX10: migração 20261202002700_f2_lgpd_registros_legados.sql — a anonimização do titular (H3)
 * alcança a cópia antiga da pessoa em workspace_records (E3/I3) e o retrato da atividade. Teste
 * estático; o efeito no banco real fica em privacy-legacy-records.integration.test.ts (dz23_f2_fix10).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261202002700_f2_lgpd_registros_legados.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const migration = read(new URL(name, scriptsDir));
/** Só o código (sem as linhas de comentário), para as proibições. */
const code = migration.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const down = read(new URL(`down/${name}`, scriptsDir));
const repository = read(new URL('../api/src/privacy/subject-requests/subject-requests.repository.ts', import.meta.url));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

describe(`migração ${name}`, () => {
  it('existe, roda como migrador, com lock_timeout curto, search_path vazio e sem BEGIN/COMMIT', () => {
    expect(migration.length).toBeGreaterThan(0);
    expect(migration).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(migration).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(migration).toContain("IF CURRENT_USER <> 'dz23_migrator'");
    expect(migration).toContain('DZ23_F2_LGPD_LEGADOS_MIGRATION_ROLE');
    expect(migration).not.toMatch(/\bBEGIN;|\bCOMMIT;/u);
  });

  it('função SECURITY DEFINER no padrão da H3: empresa da transação e pessoa já anonimizada, antes de tocar em qualquer linha', () => {
    const fn = block(migration, 'CREATE FUNCTION dz23_private.privacy_purge_party_legacy_records(', '$legacy$;');
    expect(fn).toContain('SECURITY DEFINER');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).toContain("pg_catalog.current_setting('dz23.tenant_id', true)");
    expect(fn).toContain("pg_catalog.current_setting('dz23.company_id', true)");
    expect(fn).toContain('PRIVACY_PURGE_SCOPE_MISMATCH');
    expect(fn).toContain('p.anonymized_at IS NOT NULL');
    expect(fn).toContain('PRIVACY_PARTY_NOT_ANONYMIZED');
    expect(fn.indexOf('PRIVACY_PARTY_NOT_ANONYMIZED')).toBeLessThan(fn.indexOf('UPDATE public.workspace_records'));
    // Os 4 recursos movidos que guardam dado do titular; toda leitura e escrita filtra pela empresa explícita.
    for (const resource of ["'contacts'", "'deals'", "'pos-quotes'", "'contracts'"]) expect(fn).toContain(resource);
    expect(fn).toContain('w.tenant_id = p_tenant_id AND w.company_id = p_company_id');
    expect(fn).toContain('e.tenant_id = p_tenant_id AND e.company_id = p_company_id');
    // Lista do que FICA (o resto sai), a marca da E3 fica.
    expect(fn).toContain("'__migratedTo'");
    expect(fn).toContain("'Oportunidade de titular anonimizado'");
    expect(fn).toContain('UPDATE public.workspace_activity_events');
    expect(fn).not.toMatch(/DELETE FROM public\.workspace_records/u);
  });

  it('não abre o gatilho dos recursos movidos para o app nem mexe em privilégio de tabela', () => {
    expect(code).not.toMatch(/trg_workspace_records_moved_resources/u);
    expect(code).not.toMatch(/refuse_moved_workspace_resource/u);
    expect(code).not.toMatch(/ALTER TABLE|DISABLE TRIGGER|DROP TRIGGER/u);
    expect(code).not.toMatch(/GRANT [A-Z, ]+ ON TABLE/u);
    expect(migration).toContain('REVOKE ALL ON FUNCTION dz23_private.privacy_purge_party_legacy_records(text, text, uuid) FROM PUBLIC;');
    expect(migration).toContain('GRANT EXECUTE ON FUNCTION dz23_private.privacy_purge_party_legacy_records(text, text, uuid) TO dz23_app;');
    const check = block(migration, 'DO $f2_lgpd_legados_check$', '$f2_lgpd_legados_check$;');
    expect(check).toContain("'dz23_scheduler'");
    expect(check).toContain("'dz23_omnichannel_worker'");
    expect(check).toContain('prosecdef');
  });

  it('down/ só remove a função (o dado já limpo não volta)', () => {
    expect(down).toContain('DROP FUNCTION IF EXISTS dz23_private.privacy_purge_party_legacy_records(text, text, uuid);');
    expect(down).toMatch(/^SET LOCAL lock_timeout = '5s';$/mu);
    expect(down).not.toMatch(/UPDATE|DELETE|INSERT/u);
  });

  it('a anonimização chama a limpeza do legado e troca o título de TODA oportunidade da pessoa (sem casar o nome)', () => {
    const anonymize = block(repository, 'async anonymize(tx: DatabaseTransaction', '\n  }\n}');
    expect(anonymize).toContain('dz23_private.privacy_purge_party_legacy_records(');
    expect(anonymize).toContain("title = 'Oportunidade de titular anonimizado'");
    expect(anonymize).not.toContain('strpos');
  });
});
