import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { APPOINTMENT_STATUS_TRANSITIONS, APPOINTMENT_STATUSES, APPOINTMENT_TYPES } from '../api/src/appointments/index.js';

/*
 * F5-E2: conferência estática da migração 20261213000400_f5_agenda.sql (+ down/). A prova no banco real fica em
 * f5-agenda.integration.test.ts (exclusão, corrida de duas conexões, RLS, só-inserção, ciclo up → down → up, backfill).
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
// Junção F5 onda 2: arquivo ausente falha alto (antes virava '' e uma asserção negativa passava por acaso).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const up = read(new URL('20261213000400_f5_agenda.sql', scriptsDir));
const down = read(new URL('down/20261213000400_f5_agenda.sql', scriptsDir));
const TABLES = ['appointments', 'professional_working_hours', 'professional_time_off', 'appointment_requests'];
const code = (sql: string) => sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

describe('F5-E2: migração da agenda tipada', () => {
  it('existe, com o down, o bloco padrão da F5 (lock_timeout, papel dz23_migrator, search_path vazio) e as dependências', () => {
    expect(up).not.toBe('');
    expect(down).not.toBe('');
    for (const sql of [up, down]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("IF CURRENT_USER <> 'dz23_migrator'");
      expect(sql).toContain('DZ23_F5_AGENDA_MIGRATION_ROLE');
    }
    for (const dependency of ['public.parties', 'public.business_units', 'public.service_orders', 'public.workspace_records', 'btree_gist', 'dz23_private.is_business_time_zone']) {
      expect(up, dependency).toContain(dependency);
    }
  });

  it('agendamento com a MESMA exclusão do JSON antigo: profissional + intervalo [) só para agendado/confirmado, FKs compostas', () => {
    const body = code(up);
    expect(body).toMatch(/CONSTRAINT appointments_professional_no_overlap EXCLUDE USING gist \(\s*tenant_id WITH =, company_id WITH =, professional_member_id WITH =,\s*pg_catalog\.tstzrange\(starts_at, ends_at, '\[\)'::text\) WITH &&\)\s*WHERE \(\(status = ANY \(ARRAY\['agendado'::text, 'confirmado'::text\]\)\)\)/u);
    expect(body).toContain('CONSTRAINT appointments_period_check CHECK ((ends_at > starts_at)');
    expect(body).toContain('starts_at timestamp with time zone NOT NULL');
    expect(body).toContain('ends_at timestamp with time zone NOT NULL');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, customer_party_id) REFERENCES public.parties (tenant_id, company_id, id)');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id)');
    expect(body).toContain('FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units (tenant_id, company_id, id)');
    expect(body).toContain('legacy_record_id uuid');
    expect(body).toMatch(/CREATE UNIQUE INDEX appointments_legacy_record_key ON public\.appointments USING btree \(tenant_id, company_id, legacy_record_id\)\s*WHERE \(legacy_record_id IS NOT NULL\)/u);
    expect(body).toContain(`status = ANY (ARRAY[${APPOINTMENT_STATUSES.map((status) => `'${status}'::text`).join(', ')}])`);
    expect(body).toContain(`type = ANY (ARRAY[${APPOINTMENT_TYPES.map((type) => `'${type}'::text`).join(', ')}])`);
  });

  it('o gatilho do agendamento tem a mesma lista de transições do TypeScript, versão + 1 e recusa DELETE', () => {
    const allowed = Object.entries(APPOINTMENT_STATUS_TRANSITIONS).flatMap(([from, list]) => list.map((to) => `'${from}>${to}'`));
    const guard = /CREATE FUNCTION dz23_private\.f5_appointment_guard\(\)[\s\S]+?\$guard\$;/u.exec(up)?.[0] ?? '';
    expect(guard).toContain(`v_allowed constant text[] := ARRAY[${allowed.join(', ')}];`);
    expect(guard).toContain('NEW.version IS DISTINCT FROM OLD.version + 1');
    expect(guard).toContain("HINT = 'DZ23_APPOINTMENT_INVALID_STATUS_TRANSITION'");
    expect(guard).toContain("HINT = 'DZ23_APPOINTMENT_NOT_RESCHEDULABLE'");
    expect(guard).toContain("IF TG_OP = 'DELETE' THEN");
  });

  it('expediente (dia 0–6, minutos 0–1440, fuso IANA válido, sem sobreposição, um fuso por profissional) e folga (fim > início)', () => {
    const body = code(up);
    expect(body).toContain('CONSTRAINT professional_working_hours_weekday_check CHECK (weekday BETWEEN 0 AND 6)');
    expect(body).toContain('CONSTRAINT professional_working_hours_minutes_check CHECK ((start_minute >= 0) AND (end_minute <= 1440) AND (start_minute < end_minute))');
    expect(body).toContain('CONSTRAINT professional_working_hours_time_zone_check CHECK (dz23_private.is_business_time_zone(time_zone))');
    expect(body).toMatch(/CONSTRAINT professional_working_hours_no_overlap EXCLUDE USING gist \(\s*tenant_id WITH =, company_id WITH =, professional_member_id WITH =, weekday WITH =,\s*pg_catalog\.int4range\(start_minute, end_minute, '\[\)'::text\) WITH &&\)/u);
    expect(body).toMatch(/CONSTRAINT professional_working_hours_one_time_zone EXCLUDE USING gist \(\s*tenant_id WITH =, company_id WITH =, professional_member_id WITH =, time_zone WITH <>\)/u);
    expect(body).toContain('CONSTRAINT professional_time_off_period_check CHECK ((ends_at > starts_at)');
  });

  it('RLS ENABLE + FORCE e políticas por dz23.tenant_id/dz23.company_id em todas; REVOKE e GRANT mínimo; só-inserção nas chaves', () => {
    const body = code(up);
    for (const table of TABLES) {
      expect(body, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(body, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(body, table).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(body, table).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(body, table).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(body, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(body, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
    }
    expect(body).toContain("pg_catalog.current_setting('dz23.tenant_id'::text, true)");
    expect(body).toContain("pg_catalog.current_setting('dz23.company_id'::text, true)");
    expect(body).toContain('GRANT SELECT, INSERT, UPDATE ON TABLE public.appointments TO dz23_app;');
    expect(body).not.toMatch(/GRANT [^;]*DELETE[^;]*ON TABLE public\.appointments TO dz23_app/u);
    expect(body).toContain('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.professional_working_hours TO dz23_app;');
    expect(body).toContain('GRANT SELECT, INSERT, DELETE ON TABLE public.professional_time_off TO dz23_app;');
    expect(body).toContain('GRANT SELECT, INSERT ON TABLE public.appointment_requests TO dz23_app;');
    expect(body).toContain('CREATE TRIGGER trg_appointment_requests_append_only BEFORE UPDATE OR DELETE ON public.appointment_requests');
    expect(body).toContain('CREATE TRIGGER trg_appointment_requests_no_truncate BEFORE TRUNCATE ON public.appointment_requests');
  });

  it('funções sem SECURITY DEFINER, dono dz23_migrator, search_path fixo e sem EXECUTE para PUBLIC; conferência final falha fechada', () => {
    const body = code(up);
    expect(body).not.toContain('SECURITY DEFINER');
    for (const fn of ['f5_appointment_guard()', 'f5_appointment_reject_mutation()', 'f5_appointments_backfill_legacy()']) {
      expect(body, fn).toContain(`ALTER FUNCTION dz23_private.${fn} OWNER TO dz23_migrator;`);
      expect(body, fn).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn} FROM PUBLIC;`);
    }
    expect(body.match(/SET search_path TO 'pg_catalog'/gu)?.length).toBe(3);
    for (const marker of ['DZ23_F5_AGENDA_RLS_MISSING', 'DZ23_F5_AGENDA_POLICY_MISSING', 'DZ23_F5_AGENDA_PRIVILEGE', 'DZ23_F5_AGENDA_TRIGGER_MISSING', 'DZ23_F5_AGENDA_FUNCTION_UNSAFE', 'DZ23_F5_AGENDA_DEFINER_OWNER', 'DZ23_F5_AGENDA_CONSTRAINT_MISSING']) {
      expect(body, marker).toContain(marker);
    }
  });

  it('o JSON antigo não é tocado: nenhuma escrita em workspace_records e o backfill NÃO roda aqui (é da L1, antes do corte)', () => {
    const body = code(up);
    expect(body).not.toMatch(/(INSERT INTO|UPDATE|DELETE FROM|ALTER TABLE)\s+(ONLY\s+)?public\.workspace_records/u);
    expect(body).not.toMatch(/ex_workspace_calendar_professional_time/u);
    // A função existe (só leitura do JSON + inserção em appointments), mas a migração não a chama.
    expect(body).toContain('CREATE FUNCTION dz23_private.f5_appointments_backfill_legacy()');
    expect(body.match(/f5_appointments_backfill_legacy\(\)/gu)?.length).toBe(4);
    expect(body).not.toMatch(/(SELECT|PERFORM)[^;]*FROM\s+dz23_private\.f5_appointments_backfill_legacy/u);
    // R-F5-11 / pergunta (c) do coordenador: só converte profissional que a API nova aceita (pessoa ativa da empresa).
    const backfill = /CREATE FUNCTION dz23_private\.f5_appointments_backfill_legacy\(\)[\s\S]+?\$backfill\$;/u.exec(up)?.[0] ?? '';
    expect(backfill).toContain("v_reason := 'profissional_sem_vinculo';");
    expect(backfill).toContain('FROM public.company_memberships AS cm');
    expect(backfill).toContain("tm.role = ANY (ARRAY['tenant_owner', 'tenant_admin'])");
  });

  it('o down recusa com agendamento criado pelo caminho novo, remarcado ou com expediente/folga; apaga na ordem e não toca o JSON', () => {
    const body = code(down);
    expect(body).toContain('DZ23_F5_AGENDA_DOWN_HAS_ROWS');
    expect(body).toContain('legacy_record_id IS NULL');
    expect(body).toContain('version > 1');
    expect(body).toContain('public.professional_working_hours');
    expect(body).toContain('public.professional_time_off');
    const drops = [...body.matchAll(/DROP (TABLE|FUNCTION) ([\w.]+)/gu)].map((match) => match[2]);
    expect(drops).toEqual([
      'public.appointment_requests', 'public.professional_time_off', 'public.professional_working_hours', 'public.appointments',
      'dz23_private.f5_appointments_backfill_legacy', 'dz23_private.f5_appointment_reject_mutation', 'dz23_private.f5_appointment_guard',
    ]);
    expect(body).not.toMatch(/workspace_records/u);
  });

  it('correção O8 (P-E6-b): coluna crm_opportunity_id com FK composta para crm_opportunities, dependência conferida e vínculo imutável no gatilho', () => {
    const body = code(up);
    expect(body).toContain('crm_opportunity_id uuid,');
    expect(body).toContain('CONSTRAINT appointments_crm_opportunity_fkey FOREIGN KEY (tenant_id, company_id, crm_opportunity_id) REFERENCES public.crm_opportunities (tenant_id, company_id, id)');
    expect(body).toMatch(/CREATE INDEX appointments_crm_opportunity_idx ON public\.appointments USING btree \(tenant_id, company_id, crm_opportunity_id\)\s*WHERE \(crm_opportunity_id IS NOT NULL\)/u);
    expect(up).toContain("'public.crm_opportunities'");
    // A chave de repetição do vínculo usa a mesma tabela (operação nova `opportunity`, alvo = o agendamento).
    expect(body).toContain("CHECK (operation = ANY (ARRAY['create'::text, 'reschedule'::text, 'status'::text, 'time_off'::text, 'opportunity'::text]))");
    const guard = /CREATE FUNCTION dz23_private\.f5_appointment_guard\(\)[\s\S]+?\$guard\$;/u.exec(up)?.[0] ?? '';
    // Gravado uma vez, não muda nem some; agendamento em estado final aceita SÓ o vínculo (nada de horário ou estado).
    expect(guard).toContain('OLD.crm_opportunity_id IS NOT NULL AND NEW.crm_opportunity_id IS DISTINCT FROM OLD.crm_opportunity_id');
    expect(guard).toContain("HINT = 'DZ23_APPOINTMENT_OPPORTUNITY_LINKED'");
    expect(guard).toMatch(/v_link_only/u);
    // O down recusa com vínculo gravado (dado que só existe aqui).
    expect(code(down)).toContain('a.crm_opportunity_id IS NOT NULL');
  });

  it('sem a palavra proibida e sem CT-e/MDF-e', () => {
    for (const sql of [up, down]) {
      expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
      expect(sql).not.toMatch(/\bCT-e\b|\bMDF-e\b/u);
    }
  });
});
