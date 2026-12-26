import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { fiscalTransitionPairs } from '../api/src/fiscal/issuance/state-machine.js';

/*
 * FIX-DS-A: migração 20261210001210_f4_fix_incerta_nao_localizada.sql (teste estático; o efeito no banco fica em
 * f4-fix-incerta-nao-localizada.integration.test.ts, banco descartável dz23_f4_fixa).
 *   A-02: o gatilho de guarda dos documentos v2 passa a aceitar situacao_incerta > erro_envio (o TS só usa esse par com o
 *         "documento não encontrado" inequívoco do emissor); o resto do gatilho é cópia fiel da 550.
 *   A-03: CHECK do perfil fiscal — MEI ⇒ CRT 4; Lucro Presumido e imune/isenta ⇒ PIS/COFINS cumulativo (NOT VALID,
 *         validada só sem versão antiga incoerente).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001210_f4_fix_incerta_nao_localizada.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const strip = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = strip(sql);
const downCode = strip(down);
const original = strip(read(new URL('20261210000550_f4_documentos_fiscais_v2.sql', scriptsDir)));

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to + end.length);
}

const pairsOf = (fn: string) => [...block(fn, 'v_transitions constant text[] := ARRAY[', ']').matchAll(/'([^']+)'/gu)].map((match) => match[1]!).sort();
const guardOf = (source: string, create: string) => block(source, `${create} dz23_private.f4_fiscal_document_guard()`, '$guard$;');

describe('FIX-DS-A: migração da nota presa e do perfil coerente (estático)', () => {
  it('existe com o down/, vem depois da Focus por modelo (001200), confere papel e dependências, devolve o search_path', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001200_f4_focus_por_modelo.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_FIX_DS_A_MIGRATION_ROLE:%'");
    expect(code).toContain("'dz23_private.f4_fiscal_document_guard()'");
    expect(code).toContain("'public.fiscal_profile_versions'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(downCode.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('A-02: o gatilho novo tem exatamente os pares da máquina de estados do TS (com situacao_incerta > erro_envio)', () => {
    const guard = guardOf(code, 'CREATE OR REPLACE FUNCTION');
    // F4-E5: erro_envio > enviando entrou depois, na 001320 (f4-contingencia-migration.test.ts confere o gatilho vigente).
    const later = ['erro_envio>enviando', 'erro_envio>situacao_incerta'];
    expect(pairsOf(guard)).toEqual(fiscalTransitionPairs().map((pair) => pair.join('>')).filter((pair) => !later.includes(pair)).sort());
    expect(pairsOf(guard)).toContain('situacao_incerta>erro_envio');
  });

  it('A-02: fora o par novo, o gatilho é cópia fiel da 550; o down volta a 550 exata', () => {
    const before = guardOf(original, 'CREATE FUNCTION').replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
    const after = guardOf(code, 'CREATE OR REPLACE FUNCTION');
    expect(after.replace("'situacao_incerta>erro_envio', ", '')).toBe(before);
    expect(guardOf(downCode, 'CREATE OR REPLACE FUNCTION')).toBe(before);
    expect(code).toContain('ALTER FUNCTION dz23_private.f4_fiscal_document_guard() OWNER TO dz23_migrator;');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_document_guard() FROM PUBLIC;');
    for (const check of ['gatilho', 'funcao', 'funcao_publica', 'perfil', 'gatilho_ligado']) expect(code).toContain(`DZ23_F4_FIX_DS_A_CHECK:${check}`);
  });

  it('A-03: regra do perfil igual à do TS, NOT VALID e validada só sem versão incoerente; o down tira a regra', () => {
    const check = block(code, 'ADD CONSTRAINT fiscal_profile_versions_regime_defaults_check CHECK (', ') NOT VALID;');
    expect(check).toContain("((regime <> 'mei'::text) OR (crt = '4'::text))");
    expect(check).toContain("((regime <> ALL (ARRAY['lucro_presumido'::text, 'imune_isenta'::text])) OR (pis_cofins_regime = 'cumulativo'::text))");
    expect(code).toContain('VALIDATE CONSTRAINT fiscal_profile_versions_regime_defaults_check');
    expect(code).toContain('DZ23_F4_FIX_DS_A_PERFIS_INCOERENTES');
    expect(downCode).toContain('DROP CONSTRAINT fiscal_profile_versions_regime_defaults_check');
  });
});
