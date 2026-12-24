import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/** F7-C4: texto da migração 20270101001000 e da reversão. O comportamento no banco está em `f7-extracoes.integration.test.ts`. */
const read = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const up = read('20270101001000_f7_extracoes.sql');
const down = read('down/20270101001000_f7_extracoes.sql');

describe('F7-C4: migração das leituras de arquivo', () => {
  it('confere o papel, limita a espera por trava, fecha o caminho de busca e o devolve no fim', () => {
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain('DZ23_F7_EXTRACOES_MIGRATION_ROLE:%');
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('isolamento ligado e forçado, sem privilégio de apagar nem de trocar autor, arquivo ou empresa', () => {
    expect(up).toContain('ALTER TABLE public.sofia_extractions ENABLE ROW LEVEL SECURITY;');
    expect(up).toContain('ALTER TABLE public.sofia_extractions FORCE ROW LEVEL SECURITY;');
    expect(up).toContain('REVOKE ALL ON TABLE public.sofia_extractions FROM PUBLIC;');
    expect(up).toContain('GRANT SELECT, INSERT ON TABLE public.sofia_extractions TO dz23_app;');
    const update = /GRANT UPDATE \(([^)]+)\) ON TABLE public\.sofia_extractions TO dz23_app;/u.exec(up)?.[1]?.split(/,\s*/u) ?? [];
    expect(update).toContain('status');
    for (const column of ['id', 'tenant_id', 'company_id', 'sha256', 'storage_key', 'created_by', 'created_at']) expect(update).not.toContain(column);
    expect(up).not.toMatch(/GRANT[^;]*\bDELETE\b/u);
  });

  it('o título ligado é da mesma empresa e o mesmo arquivo só vive uma vez', () => {
    expect(up).toContain('FOREIGN KEY (tenant_id, company_id, document_id) REFERENCES public.fin_documents(tenant_id, company_id, id)');
    expect(up).toMatch(/CREATE UNIQUE INDEX uq_sofia_extractions_live_file ON public\.sofia_extractions USING btree \(tenant_id, company_id, sha256\)\s+WHERE/u);
  });

  it('no fim, falha fechado', () => {
    const check = up.slice(up.indexOf('DO $f7c4_check$'));
    for (const code of ['RLS_MISSING', 'PRIVILEGE', 'TRIGGER_MISSING']) expect(check).toContain(`DZ23_F7_EXTRACOES_${code}`);
  });

  it('o down recusa fora de transação e com dado, antes de apagar a tabela', () => {
    for (const guard of ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS']) {
      expect(down.indexOf(guard)).toBeGreaterThan(0);
      expect(down.indexOf(guard)).toBeLessThan(down.indexOf('DROP TABLE'));
    }
  });
});
