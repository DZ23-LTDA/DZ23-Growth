import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-K4: texto da migração 20270101001210 e da reversão. O comportamento no banco está em `f7-confirmacao-conexao.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001210_f7_acoes_conexao.sql');
const down = read('down/20270101001210_f7_acoes_conexao.sql');

describe('F7-K4: migração do pedido de conexão', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_ACOES_CONEXAO_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('a tabela nova nasce com isolamento ligado e forçado, chave por empresa e o menor privilégio; ninguém apaga pedido', () => {
    expect(up).toContain('ALTER TABLE public.connection_reads ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE public.connection_reads FORCE ROW LEVEL SECURITY;');
    expect(up.match(/FOREIGN KEY \(tenant_id, company_id, connection_id\) REFERENCES public\.connection_permissions\(tenant_id, company_id, id\)/gu)).toHaveLength(2);
    expect(up.match(/^GRANT .+;$/gmu)).toEqual(['GRANT SELECT, INSERT ON TABLE public.connection_reads TO dz23_app;', 'GRANT UPDATE (rows_read, foreign_text_at, updated_at) ON TABLE public.connection_reads TO dz23_app;']);
    expect(up).toContain('REVOKE DELETE, TRUNCATE ON TABLE public.agent_tool_operations FROM dz23_app;');
  });

  it('só há dois caminhos para fora de "em andamento": um resultado, ou a tela quando nada rodou', () => {
    expect(up).toContain("(OLD.status = 'running' AND NEW.status IN ('completed', 'failed', 'uncertain'))");
    expect(up).toContain("(OLD.status = 'running' AND NEW.status = 'pending_approval' AND NEW.needs_screen)");
    expect(up).not.toMatch(/OLD\.status = 'uncertain' AND NEW\.status (?:=|IN \()[^\n]*'running'/u);
  });

  it('no fim, falha fechado; o down recusa fora de transação e com dado, antes de tirar qualquer coisa', () => {
    const check = up.slice(up.indexOf('DO $f7k4_check$'));
    for (const code of ['RLS_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING']) expect(check).toContain(`DZ23_F7_ACOES_CONEXAO_${code}`);
    const drop = down.search(/^(?:DROP|ALTER TABLE public\.agent_tool_operations\s+DROP)/mu);
    expect(drop).toBeGreaterThan(0);
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(drop);
    }
  });
});
