import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F4-SRV-TELAS: migração 20261210001250_f4_servidor_das_telas.sql (teste estático; o efeito no banco fica em
 * f4-servidor-das-telas.integration.test.ts, banco descartável dz23_f4_srvtelas).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210001250_f4_servidor_das_telas.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F4-SRV-TELAS: migração do servidor das telas (estático)', () => {
  it('existe com o down/, vem depois das correções da onda (00124x), confere papel e dependências e devolve o search_path', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210001249_zz.sql').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_SERVIDOR_TELAS_MIGRATION_ROLE:%'");
    expect(code).toContain('DZ23_F4_SERVIDOR_TELAS_DEPENDENCY_MISSING');
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(downCode.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(code).not.toMatch(/\bDROP\b|\bDELETE\b|\bUPDATE public\./u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('uma nota viva por GRUPO de itens da venda/contrato/PDV: índice único parcial, com parada se já houver duplicidade', () => {
    expect(code).toContain('CREATE UNIQUE INDEX fiscal_documents_one_live_per_origin_group');
    expect(code).toContain("CASE WHEN type = ANY (ARRAY['nfe', 'nfce']) THEN 'produto' ELSE 'servico' END");
    expect(code).toContain("origin_kind = ANY (ARRAY['venda', 'contrato_ciclo', 'pdv'])");
    expect(code).toContain('DZ23_F4_SERVIDOR_TELAS_DUPLICATE_LIVE_GROUP');
    expect(code).toContain('CREATE INDEX fiscal_documents_v2_recipient_idx');
  });

  it('IBS/CBS das recebidas: colunas em centavos com regra, gatilho de "lido uma vez", UPDATE só nessas colunas para o app', () => {
    for (const column of ['reform_ibs_cents bigint', 'reform_cbs_cents bigint', 'reform_read_at timestamp with time zone']) expect(code).toContain(`ADD COLUMN ${column}`);
    expect(code).toContain('fiscal_received_documents_reform_check');
    expect(code).toContain('GRANT UPDATE (reform_ibs_cents, reform_cbs_cents, reform_read_at) ON TABLE public.fiscal_received_documents TO dz23_app;');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_received_reform_guard');
    expect(code).toContain('ALTER FUNCTION dz23_private.f4_fiscal_received_reform_guard() OWNER TO dz23_migrator;');
    expect(code).toContain('REVOKE ALL ON FUNCTION dz23_private.f4_fiscal_received_reform_guard() FROM PUBLIC;');
    for (const check of ['indice_cliente', 'indice_grupo', 'indice_fornecedor', 'privilegio_app', 'regra', 'gatilho', 'funcao', 'funcao_publica']) {
      expect(code).toContain(`DZ23_F4_SERVIDOR_TELAS_CHECK:${check}`);
    }
  });

  it('o down desfaz tudo o que a migração criou', () => {
    for (const piece of ['DROP INDEX public.fiscal_received_documents_supplier_idx', 'DROP TRIGGER trg_fiscal_received_reform_guard',
      'DROP FUNCTION dz23_private.f4_fiscal_received_reform_guard()', 'DROP CONSTRAINT fiscal_received_documents_reform_check',
      'DROP COLUMN reform_ibs_cents', 'DROP INDEX public.fiscal_documents_one_live_per_origin_group', 'DROP INDEX public.fiscal_documents_v2_recipient_idx']) {
      expect(downCode).toContain(piece);
    }
  });
});
