import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/*
 * F6-E1 (R-F6-21), estático: migração 20261222000500_f6_reservas_entrega.sql — a reserva da entrega agendada, gravada e
 * confirmada ANTES de chamar o provedor de e-mail. Só cria uma tabela só-inserção, com índice único por (agendamento, versão
 * autorizada, ocorrência, destinatário). A prova no Postgres real fica em f6-envios.integration.test.ts.
 */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const NAME = '20261222000500_f6_reservas_entrega.sql';
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const code = (text: string) => text.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const TABLE = 'report_delivery_reservations';

describe('F6-E1: migração 20261222000500 (reservas da entrega agendada)', () => {
  const up = code(read(new URL(NAME, scripts)));
  const down = code(read(new URL(`down/${NAME}`, scripts)));

  it('bloco padrão: lock_timeout curto, search_path vazio, papel dz23_migrator e dependências conferidos antes de criar', () => {
    for (const text of [up, down]) {
      expect(text).toContain("SET LOCAL lock_timeout = '5s';");
      expect(text).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(text).toContain("RAISE EXCEPTION 'DZ23_F6_RESERVAS_MIGRATION_ROLE:%'");
      expect(text.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
    expect(up.indexOf('DZ23_F6_RESERVAS_MIGRATION_ROLE')).toBeLessThan(up.indexOf('CREATE TABLE'));
    expect(up).toContain("RAISE EXCEPTION 'DZ23_F6_RESERVAS_DEPENDENCY_MISSING:%'");
  });

  it('cria só a tabela das reservas, com o índice único pedido e as chaves compostas; nada destrutivo', () => {
    expect([...up.matchAll(/CREATE TABLE public\.(\w+) \(/gu)].map((match) => match[1])).toEqual([TABLE]);
    expect(up).toContain('CONSTRAINT report_delivery_reservations_once_key UNIQUE (tenant_id, company_id, schedule_id, schedule_version, occurrence_key, recipient_user_id)');
    expect(up.replace(/\s+/gu, ' ')).toContain('FOREIGN KEY (tenant_id, company_id, schedule_id) REFERENCES public.report_schedules (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(up.replace(/\s+/gu, ' ')).toContain('FOREIGN KEY (tenant_id, company_id, export_id) REFERENCES public.report_exports (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(up).not.toMatch(/\bDROP\b|\bTRUNCATE public\.|\bDELETE FROM\b|\bUPDATE public\.|SECURITY DEFINER|CREATE (?:OR REPLACE )?FUNCTION/u);
    expect([...up.matchAll(/ALTER TABLE public\.(\w+)/gu)].every((match) => match[1] === TABLE)).toBe(true);
  });

  it('RLS ENABLE + FORCE por empresa, só-inserção (também contra TRUNCATE) e GRANT mínimo (SELECT, INSERT) ao dz23_app', () => {
    expect(up).toContain(`ALTER TABLE public.${TABLE} ENABLE ROW LEVEL SECURITY;`);
    expect(up).toContain(`ALTER TABLE public.${TABLE} FORCE ROW LEVEL SECURITY;`);
    expect(up.match(/\(tenant_id = pg_catalog\.current_setting\('dz23\.tenant_id'::text, true\)\) AND \(company_id = pg_catalog\.current_setting\('dz23\.company_id'::text, true\)\)/gu)).toHaveLength(2);
    expect(up).toContain(`BEFORE UPDATE OR DELETE ON public.${TABLE}`);
    expect(up).toContain(`BEFORE TRUNCATE ON public.${TABLE}`);
    expect(up).toContain(`REVOKE ALL ON TABLE public.${TABLE} FROM PUBLIC;`);
    expect(up).toContain(`REVOKE ALL ON TABLE public.${TABLE} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    expect(up.match(/^GRANT [^;]*;/gmu)).toEqual([`GRANT SELECT, INSERT ON TABLE public.${TABLE} TO dz23_app;`]);
    expect(up.lastIndexOf('DO $f6e1_check$')).toBeGreaterThan(up.lastIndexOf('GRANT SELECT'));
  });

  it('down: guarda do papel e da transação; recusa com reserva gravada; tira só a tabela', () => {
    expect(down).toContain("SELECT pg_catalog.set_config('dz23.f6_down_xid', pg_catalog.txid_current()::text, true);");
    const outside = down.indexOf('DZ23_F6_RESERVAS_DOWN_NOT_IN_TRANSACTION');
    const withRows = down.indexOf('DZ23_F6_RESERVAS_DOWN_COM_DADOS');
    expect(outside).toBeGreaterThan(0);
    expect(withRows).toBeGreaterThan(outside);
    expect(down.indexOf('DROP ')).toBeGreaterThan(withRows);
    expect([...down.matchAll(/\bDROP [^;]*;/gu)].map((match) => match[0])).toEqual([`DROP TABLE public.${TABLE};`]);
    expect(down).not.toContain('CASCADE');
  });
});
