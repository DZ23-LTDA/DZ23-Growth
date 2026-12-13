import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MANIFEST_KINDS } from '../api/src/fiscal/providers/index.js';
import {
  MANIFEST_ALERT_THRESHOLDS,
  MANIFEST_EVENT_TYPES,
  MANIFESTATION_RESULTS,
} from '../api/src/fiscal/received/index.js';

/*
 * F4-F2: migração 20261210000800_f4_manifestacao.sql (teste estático; o efeito no banco fica em
 * f4-manifestacao.integration.test.ts, banco descartável dz23_f4_f2).
 *   1. public.fiscal_received_manifestations: SÓ-INSERÇÃO; tipo, código do evento (210200/210210/210220/210240) e
 *      sequência coerentes; "registrado" só com protocolo de 15 dígitos e instante do registro; conclusiva só por pessoa;
 *      uma linha registrada por (nota, evento, sequência); um resultado final por chave de envio;
 *   2. public.fiscal_received_manifestation_alerts: alerta de 7, 3 e 1 dia, uma vez cada (UNIQUE), só-inserção;
 *   3. public.fiscal_received_settings: ciência automática por estabelecimento, padrão DESLIGADA (PEND-34);
 *   4. arquivo fiscal (G1): o XML do evento de manifestação entra em fiscal_document_files (xml_evento com received_id),
 *      com FK composta para a manifestação;
 *   5. RLS ENABLE + FORCE; sem DELETE para o app; nenhuma função SECURITY DEFINER; down/ recusa com linha.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261210000800_f4_manifestacao.sql';
const read = (path: URL) => (existsSync(path) ? readFileSync(path, 'utf8').replace(/\r\n/gu, '\n') : '');
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

function block(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  expect(from, start).toBeGreaterThan(-1);
  expect(to, end).toBeGreaterThan(from);
  return source.slice(from, to);
}

const quoted = (text: string) => [...text.matchAll(/'([^']+)'/gu)].map((match) => match[1]!);
const sorted = (values: readonly string[]) => [...values].sort();

describe('F4-F2: migração da manifestação do destinatário (estático)', () => {
  it('existe com o down/, vem depois da F1, confere papel e dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261210000750').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F4_MANIFESTACAO_MIGRATION_ROLE:%'");
    for (const dependency of ['public.fiscal_received_documents', 'public.fiscal_document_files', 'public.company_establishments']) {
      expect(code).toContain(`'${dependency}'`);
    }
    expect(code).toContain("'dz23_private.f4_fiscal_reject_mutation()'");
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('domínios do banco iguais aos do TS (tipo, evento, resultado, limiares)', () => {
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_manifestations_kind_check CHECK', '\n')))).toEqual(sorted(MANIFEST_KINDS));
    expect(sorted(quoted(block(code, 'CONSTRAINT fiscal_received_manifestations_result_check CHECK', '\n')))).toEqual(sorted(MANIFESTATION_RESULTS));
    const eventCheck = block(code, 'CONSTRAINT fiscal_received_manifestations_event_type_check CHECK', '),\n');
    for (const [kind, type] of Object.entries(MANIFEST_EVENT_TYPES)) expect(eventCheck).toContain(`(kind = '${kind}'::text) AND (event_type = '${type}'::text)`);
    const thresholds = block(code, 'CONSTRAINT fiscal_received_manifestation_alerts_threshold_check CHECK', '\n');
    expect(thresholds).toContain(`ARRAY[${MANIFEST_ALERT_THRESHOLDS.join(', ')}]`);
  });

  it('manifestação: registrado só com a prova; conclusiva só por pessoa; sequência 1–2 (ciência só 1); centavos não se aplicam', () => {
    const table = block(code, 'CREATE TABLE public.fiscal_received_manifestations (', '\n);');
    expect(table).toMatch(/FOREIGN KEY \(tenant_id, company_id, received_id\) REFERENCES public\.fiscal_received_documents \(tenant_id, company_id, id\)/u);
    expect(table).toContain("((result <> 'registrado'::text) OR ((protocol IS NOT NULL) AND (registered_at IS NOT NULL)))");
    expect(table).toContain("(protocol IS NULL) OR (protocol ~ '^[0-9]{15}$'::text)");
    expect(table).toContain("(actor_kind = 'pessoa'::text) OR ((kind = 'ciencia'::text) AND automatic)");
    expect(table).toContain('sequence BETWEEN 1 AND 2');
    expect(table).toContain("(kind <> 'ciencia'::text) OR (sequence = 1)");
    expect(table).toContain("(kind = 'nao_realizada'::text) = (justification IS NOT NULL)");
    expect(table).toContain('pg_catalog.char_length(justification) BETWEEN 15 AND 255');
    expect(code).toMatch(/CREATE UNIQUE INDEX fiscal_received_manifestations_sequence_key ON public\.fiscal_received_manifestations USING btree \(tenant_id, company_id, received_id, event_type, sequence\)\s+WHERE \(result = 'registrado'::text\)/u);
    expect(code).toMatch(/CREATE UNIQUE INDEX fiscal_received_manifestations_idempotency_key ON public\.fiscal_received_manifestations USING btree \(tenant_id, company_id, idempotency_key_hash\)\s+WHERE \(result = ANY \(ARRAY\['registrado'::text, 'rejeitado'::text\]\)\)/u);
    expect(code).toContain('CREATE TRIGGER trg_fiscal_received_manifestations_append_only BEFORE UPDATE OR DELETE ON public.fiscal_received_manifestations');
    expect(code).toContain('CREATE TRIGGER trg_fiscal_received_manifestation_alerts_append_only BEFORE UPDATE OR DELETE ON public.fiscal_received_manifestation_alerts');
  });

  it('alertas uma vez cada; ciência automática padrão desligada', () => {
    const alerts = block(code, 'CREATE TABLE public.fiscal_received_manifestation_alerts (', '\n);');
    expect(alerts).toContain('UNIQUE (tenant_id, company_id, received_id, due_date, threshold_days)');
    const settings = block(code, 'CREATE TABLE public.fiscal_received_settings (', '\n);');
    expect(settings).toContain('auto_acknowledge boolean DEFAULT false NOT NULL');
    expect(settings).toContain('PRIMARY KEY (tenant_id, company_id, establishment_id)');
    expect(settings).toMatch(/FOREIGN KEY \(tenant_key, company_key, establishment_id\) REFERENCES public\.company_establishments \(tenant_id, company_id, id\)/u);
  });

  it('arquivo fiscal (G1): xml_evento com received_id e FK composta para a manifestação', () => {
    const check = block(code, 'ADD CONSTRAINT fiscal_document_files_target_check CHECK', ';');
    expect(check).toContain("((received_id IS NULL) OR (kind = ANY (ARRAY['xml_recebido'::text, 'xml_evento'::text])))");
    expect(check).toContain("((document_id IS NULL) OR (kind <> 'xml_recebido'::text))");
    expect(check).toContain("((kind = 'xml_evento'::text) = (event_id IS NOT NULL))");
    expect(code).toMatch(/ADD CONSTRAINT fiscal_document_files_manifestation_fkey FOREIGN KEY \(tenant_id, company_id, received_id, event_id\) REFERENCES public\.fiscal_received_manifestations \(tenant_id, company_id, received_id, id\)/u);
    // O down devolve a regra original da G1 (texto igual ao da 20261210000600).
    const original = read(new URL('20261210000600_f4_arquivo_fiscal.sql', scriptsDir));
    const originalCheck = block(original, 'CONSTRAINT fiscal_document_files_target_check CHECK', '),\n    CONSTRAINT fiscal_document_files_content_check');
    const downCheck = block(downCode, 'ADD CONSTRAINT fiscal_document_files_target_check CHECK', ';');
    const normalize = (text: string) => text.replace(/^(ADD )?CONSTRAINT fiscal_document_files_target_check CHECK/u, '').replace(/\s+/gu, ' ').trim();
    expect(normalize(downCheck)).toBe(`${normalize(originalCheck)})`);
  });

  it('RLS ENABLE + FORCE; app sem DELETE; UPDATE só na configuração; bloco final; down recusa com linha', () => {
    for (const table of ['fiscal_received_manifestations', 'fiscal_received_manifestation_alerts', 'fiscal_received_settings']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toMatch(new RegExp(`CREATE POLICY ${table}_app_select ON public\\.${table} FOR SELECT TO dz23_app`, 'u'));
    }
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_received_manifestations TO dz23_app;');
    expect(code).toContain('GRANT SELECT, INSERT ON TABLE public.fiscal_received_manifestation_alerts TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (auto_acknowledge, decided_by, decided_at, updated_at) ON TABLE public.fiscal_received_settings TO dz23_app;');
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*fiscal_received/u);
    expect(code).not.toMatch(/GRANT UPDATE[^;]*fiscal_received_manifestations/u);
    const check = block(code, 'DO $f4f2_check$', '$f4f2_check$;');
    expect(check).toContain('relforcerowsecurity');
    expect(check).toContain('DZ23_F4_MANIFESTACAO_PRIVILEGE');
    expect(check).toContain('DZ23_F4_MANIFESTACAO_TRIGGER_MISSING');
    expect(downCode).toContain('DZ23_F4_MANIFESTACAO_DOWN_HAS_ROWS');
    expect(downCode).toContain('DROP CONSTRAINT fiscal_document_files_manifestation_fkey');
    expect(downCode).toContain('DROP TABLE public.fiscal_received_manifestation_alerts');
    expect(downCode).toContain('DROP TABLE public.fiscal_received_manifestations');
    expect(downCode).toContain('DROP TABLE public.fiscal_received_settings');
  });
});
