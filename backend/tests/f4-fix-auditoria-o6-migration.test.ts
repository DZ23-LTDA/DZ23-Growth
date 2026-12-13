import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * FIX-CODEX-O6 (C9): conferência estática da 20261210001330_f4_fix_auditoria_o6.sql (a prova no banco é a
 * f4-fix-auditoria-o6.integration.test.ts). A obrigação de devolver a cota fica numa tabela com RLS forçada da empresa, uma
 * linha por consumo, sem DELETE para o app; o down recusa enquanto houver obrigação gravada.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const up = readFileSync(new URL('20261210001330_f4_fix_auditoria_o6.sql', scripts), 'utf8').replace(/\r\n/gu, '\n');
const down = readFileSync(new URL('down/20261210001330_f4_fix_auditoria_o6.sql', scripts), 'utf8').replace(/\r\n/gu, '\n');

describe('FIX-CODEX-O6: migração da obrigação de devolver a cota', () => {
  it('tabela com RLS forçada, as quatro políticas da empresa e o GRANT mínimo (sem DELETE)', () => {
    expect(up).toContain('CREATE TABLE public.fiscal_quota_refunds');
    expect(up).toContain('ALTER TABLE public.fiscal_quota_refunds FORCE ROW LEVEL SECURITY;');
    for (const policy of ['fiscal_quota_refunds_app_select', 'fiscal_quota_refunds_app_insert', 'fiscal_quota_refunds_app_update', 'fiscal_quota_refunds_migrator']) {
      expect(up).toContain(`CREATE POLICY ${policy} `);
    }
    expect(up).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_quota_refunds TO dz23_app;');
    const grants = up.split('\n').filter((line) => /^GRANT\b/u.test(line));
    expect(grants).toEqual(['GRANT SELECT, INSERT, UPDATE ON TABLE public.fiscal_quota_refunds TO dz23_app;']);
  });

  it('achado 9 (Codex, TRADUTOR-2): colunas padrão do bloco de migração da F4 (quem gravou e quem mudou por último)', () => {
    expect(up).toContain('    created_at timestamp with time zone NOT NULL,\n    created_by text NOT NULL,\n    updated_at timestamp with time zone NOT NULL,\n    updated_by text,');
    expect(up).toContain('CONSTRAINT fiscal_quota_refunds_actor_check CHECK (pg_catalog.char_length(created_by) BETWEEN 1 AND 200 '
      + 'AND ((updated_by IS NULL) OR (pg_catalog.char_length(updated_by) BETWEEN 1 AND 200)))');
  });

  it('uma obrigação por consumo e só os motivos do serviço', () => {
    expect(up).toContain('CREATE UNIQUE INDEX fiscal_quota_refunds_consumption_key ON public.fiscal_quota_refunds USING btree (tenant_id, company_id, document_id, consumption_key);');
    expect(up).toContain("reason = ANY (ARRAY['nao_enviada'::text, 'nao_localizada'::text])");
  });

  it('o down recusa com obrigação gravada antes de apagar a tabela', () => {
    const refuse = down.indexOf("RAISE EXCEPTION 'DZ23_F4_FIX_AUDITORIA_O6_DOWN_HAS_ROWS'");
    expect(refuse).toBeGreaterThan(0);
    expect(down.indexOf('DROP TABLE public.fiscal_quota_refunds;')).toBeGreaterThan(refuse);
  });
});
