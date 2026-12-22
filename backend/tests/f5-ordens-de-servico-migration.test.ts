import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  SERVICE_ORDER_ACCEPTANCE_KINDS,
  SERVICE_ORDER_ATTACHMENT_KINDS,
  SERVICE_ORDER_EDITABLE_STATUSES,
  SERVICE_ORDER_ITEM_KINDS,
  SERVICE_ORDER_PHOTO_MIME_TYPES,
  SERVICE_ORDER_RETENTION_CLASS,
  SERVICE_ORDER_STATUSES,
  SERVICE_ORDER_TRANSITIONS,
  CHECKLIST_ITEM_TYPES,
  MAX_PHOTO_BYTES,
  MAX_SIGNATURE_BYTES,
} from '../api/src/service-orders/index.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-E1: migração 20261213000350_f5_ordens_de_servico.sql (teste estático; o efeito no banco fica em
 * f5-ordens-de-servico.integration.test.ts, banco descartável dz23_f5_e1).
 *   - 9 tabelas novas com RLS ENABLE + FORCE por dz23.tenant_id/dz23.company_id, REVOKE ALL e GRANT mínimo ao dz23_app;
 *   - estados, tipos de item, transições, tipos de anexo, MIME, limites e classe de guarda = os do TypeScript;
 *   - total do item conferido pelo banco (NBR 5891 no CHECK) e total da OS = Σ itens (gatilho adiado);
 *   - só-inserção em service_order_events e service_order_requests; aceite só-inserção salvo a anonimização LGPD;
 *   - numeração OS-000001 sem buraco em service_order_sequences (mesma regra e mesmo gatilho de document_sequences, F2-A3),
 *     sem tocar no CHECK compartilhado de document_sequences;
 *   - nenhuma função SECURITY DEFINER nova; bloco final falha fechada; down/ recusa com OS gravada e volta tudo.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000350_f5_ordens_de_servico.sql';
// FIX-F5-O1: arquivo ausente FALHA (antes virava '' e as asserções "não contém" passavam com o arquivo sumido).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo da migração ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
const sql = read(new URL(name, scriptsDir));
const down = read(new URL(`down/${name}`, scriptsDir));
const code = sql.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');
const downCode = down.split('\n').filter((line) => !line.trimStart().startsWith('--')).join('\n');

const TABLES = [
  'service_order_sequences', 'service_order_settings', 'service_orders', 'service_order_items', 'service_order_checklist_templates',
  'service_order_checklist_answers', 'service_order_attachments', 'service_order_acceptances', 'service_order_events',
  'service_order_requests',
] as const;

const GRANTS: Record<(typeof TABLES)[number], string> = {
  service_order_sequences: 'GRANT SELECT, INSERT ON TABLE public.service_order_sequences TO dz23_app;',
  service_order_settings: 'GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_settings TO dz23_app;',
  service_orders: 'GRANT SELECT, INSERT, UPDATE ON TABLE public.service_orders TO dz23_app;',
  service_order_items: 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.service_order_items TO dz23_app;',
  service_order_checklist_templates: 'GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_checklist_templates TO dz23_app;',
  service_order_checklist_answers: 'GRANT SELECT, INSERT, UPDATE ON TABLE public.service_order_checklist_answers TO dz23_app;',
  service_order_attachments: 'GRANT SELECT, INSERT ON TABLE public.service_order_attachments TO dz23_app;',
  service_order_acceptances: 'GRANT SELECT, INSERT ON TABLE public.service_order_acceptances TO dz23_app;',
  service_order_events: 'GRANT SELECT, INSERT ON TABLE public.service_order_events TO dz23_app;',
  service_order_requests: 'GRANT SELECT, INSERT ON TABLE public.service_order_requests TO dz23_app;',
};

function quotedList(text: string): string[] {
  return [...text.matchAll(/'([^']*)'/gu)].map((match) => match[1]!);
}

function constraint(nameOf: string): string {
  const match = new RegExp(`CONSTRAINT ${nameOf} CHECK \\((.*)\\),?\\n`, 'u').exec(code);
  expect(match, nameOf).not.toBeNull();
  return match![1]!;
}

describe('F5-E1: migração das ordens de serviço', () => {
  it('existe, com o down/, o bloco padrão (lock_timeout, papel, search_path) e sem transação própria', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_MIGRATION_ROLE:%'");
    expect(code.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    expect(code).not.toMatch(/^\s*(BEGIN|COMMIT|ROLLBACK);/mu);
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_MIGRATION_ROLE:%'");
    // Canal fora do escopo do produto (a palavra é montada em partes para não aparecer no código-fonte).
    expect(code.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('junção F5 onda 1: depósito da peça com FK composta para inventory_locations (B1, 000200); dependência conferida e o down/ tira a FK', () => {
    expect(name > '20261213000200_f5_razao_de_estoque_v2.sql').toBe(true);
    expect(code).toContain("ARRAY['public.parties', 'public.catalog_items', 'public.business_units', 'public.inventory_locations'] LOOP");
    expect(code).toContain('CONSTRAINT service_order_items_location_fkey FOREIGN KEY (tenant_id, company_id, location_id) REFERENCES public.inventory_locations (tenant_id, company_id, id),');
    const drop = downCode.indexOf('ALTER TABLE public.service_order_items DROP CONSTRAINT service_order_items_location_fkey;');
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(downCode.indexOf('DROP TABLE public.service_order_items;'));
  });

  it('cria as 10 tabelas, cada uma com RLS ENABLE + FORCE, políticas por inquilino e empresa e GRANT mínimo', () => {
    for (const table of TABLES) {
      expect(code, table).toContain(`CREATE TABLE public.${table} (`);
      expect(code, table).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code, table).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code, table).toContain(`CREATE POLICY ${table}_app_select ON public.${table} FOR SELECT TO dz23_app`);
      expect(code, table).toContain(`CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`);
      expect(code, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code, table).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(code, table).toContain(GRANTS[table]);
    }
    const policies = [...code.matchAll(/CREATE POLICY (\w+)_app_\w+ ON public\.\w+ FOR \w+ TO dz23_app\n\s+(?:USING|WITH CHECK) \(([^\n]+)\)/gu)];
    expect(policies.length).toBeGreaterThanOrEqual(TABLES.length * 2);
    for (const policy of policies) {
      expect(policy[2], policy[1]).toContain("tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)");
      expect(policy[2], policy[1]).toContain("company_id = pg_catalog.current_setting('dz23.company_id'::text, true)");
    }
    // Colunas de atualização só nas tabelas que mudam; aceite e anexo com UPDATE só das colunas da anonimização/remoção.
    expect(code).toContain('GRANT UPDATE (signer_name, signer_document, anonymized_at) ON TABLE public.service_order_acceptances TO dz23_app;');
    expect(code).toContain('GRANT UPDATE (removed_at, removed_by) ON TABLE public.service_order_attachments TO dz23_app;');
  });

  it('estados, tipos, transições, MIME, limites e classe de guarda são os do TypeScript', () => {
    expect(quotedList(constraint('service_orders_status_check'))).toEqual([...SERVICE_ORDER_STATUSES]);
    expect(quotedList(constraint('service_order_items_kind_check'))).toEqual([...SERVICE_ORDER_ITEM_KINDS]);
    expect(quotedList(constraint('service_order_attachments_kind_check'))).toEqual([...SERVICE_ORDER_ATTACHMENT_KINDS]);
    expect(quotedList(constraint('service_order_attachments_mime_check'))).toEqual([...SERVICE_ORDER_PHOTO_MIME_TYPES]);
    expect(quotedList(constraint('service_order_acceptances_kind_check'))).toEqual([...SERVICE_ORDER_ACCEPTANCE_KINDS]);
    expect(quotedList(constraint('service_order_checklist_answers_type_check'))).toEqual([...CHECKLIST_ITEM_TYPES]);
    expect(constraint('service_order_attachments_retention_check')).toBe(`retention_class = '${SERVICE_ORDER_RETENTION_CLASS}'::text`);
    expect(constraint('service_order_attachments_size_check')).toContain(`size_bytes BETWEEN 1 AND ${MAX_PHOTO_BYTES}`);
    expect(constraint('service_order_attachments_size_check')).toContain(`size_bytes <= ${MAX_SIGNATURE_BYTES}`);
    const allowed = /v_allowed constant text\[\] := ARRAY\[([^\]]+)\]/u.exec(code);
    expect(allowed).not.toBeNull();
    const pairs = quotedList(allowed![1]!).sort();
    const expected = SERVICE_ORDER_STATUSES.flatMap((from) => SERVICE_ORDER_TRANSITIONS[from].map((to) => `${from}>${to}`)).sort();
    expect(pairs).toEqual(expected);
    const editable = /v_editable constant text\[\] := ARRAY\[([^\]]+)\]/gu;
    const editableLists = [...code.matchAll(editable)].map((match) => quotedList(match[1]!));
    expect(editableLists.length).toBeGreaterThanOrEqual(3);
    for (const list of editableLists) expect(list).toEqual([...SERVICE_ORDER_EDITABLE_STATUSES]);
  });

  it('dinheiro em centavos bigint com CHECK, quantidade numeric(15,3) e total do item pela NBR 5891 no banco', () => {
    expect(code).toMatch(/total_cents bigint DEFAULT 0 NOT NULL/u);
    expect(code).toMatch(/qty numeric\(15,3\) NOT NULL/u);
    for (const column of ['unit_price_cents', 'discount_cents', 'total_cents']) expect(code).toContain(`${column} bigint`);
    const total = constraint('service_order_items_total_check');
    expect(total).toContain('pg_catalog.trunc(qty * (unit_price_cents)::numeric)');
    expect(total).toContain('pg_catalog.mod(');
    expect(total).toContain('- discount_cents');
    expect(code).toContain('CREATE CONSTRAINT TRIGGER trg_service_orders_total_matches_items');
    expect(code).toContain('DEFERRABLE INITIALLY DEFERRED');
    expect(code).not.toMatch(/\bdouble precision\b|\breal\b|\bfloat/iu);
  });

  it('FK compostas (inquilino, empresa, id) para cliente, produto, unidade, OS e anexo do traço', () => {
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, customer_party_id) REFERENCES public.parties (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, product_id) REFERENCES public.catalog_items (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, business_unit_id) REFERENCES public.business_units (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, service_order_id) REFERENCES public.service_orders (tenant_id, company_id, id)');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, service_order_id, signature_attachment_id) REFERENCES public.service_order_attachments (tenant_id, company_id, service_order_id, id)');
    // Um aceite por OS; uma requisição por chave; um número por empresa.
    expect(code).toContain('CONSTRAINT service_order_acceptances_order_key UNIQUE (tenant_id, company_id, service_order_id)');
    expect(code).toContain('CONSTRAINT service_order_requests_key_key UNIQUE (tenant_id, company_id, key_hash)');
    expect(code).toContain('CONSTRAINT service_orders_number_key UNIQUE (tenant_id, company_id, number)');
  });

  it('só-inserção nos eventos e nas requisições; aceite e anexo guardados por gatilho; nada de DELETE', () => {
    for (const table of ['service_order_events', 'service_order_requests']) {
      expect(code, table).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table}`);
      expect(code, table).toContain(`CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON public.${table}`);
    }
    expect(code).toContain('CREATE TRIGGER trg_service_order_acceptances_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_acceptances');
    expect(code).toContain('CREATE TRIGGER trg_service_order_attachments_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_order_attachments');
    expect(code).toContain("HINT = 'DZ23_DOCUMENT_UNDER_LEGAL_RETENTION'");
    expect(code).toContain("HINT = 'DZ23_SERVICE_ORDER_INVALID_TRANSITION'");
    expect(code).toContain("HINT = 'DZ23_SERVICE_ORDER_ACCEPTANCE_REQUIRED'");
    expect(code).toContain("HINT = 'DZ23_SERVICE_ORDER_NOT_EDITABLE'");
    expect(code).not.toMatch(/GRANT[^;]*DELETE[^;]*ON TABLE public\.service_order_(events|requests|acceptances|attachments|checklist_answers)/u);
  });

  it('numeração sem buraco em service_order_sequences, com o gatilho de document_sequences; o CHECK compartilhado não muda', () => {
    expect(code).toContain("CONSTRAINT service_order_sequences_kind_check CHECK (kind = ANY (ARRAY['ordem_servico'::text]))");
    expect(code).toContain('CREATE TRIGGER trg_service_order_sequences_guard BEFORE UPDATE ON public.service_order_sequences FOR EACH ROW EXECUTE FUNCTION dz23_private.document_sequences_guard();');
    expect(code).toContain('GRANT UPDATE (next_value, updated_at) ON TABLE public.service_order_sequences TO dz23_app;');
    expect(code).not.toMatch(/ALTER TABLE public\.document_sequences/u);
    expect(code).toContain("CONSTRAINT service_orders_number_format_check CHECK (number = ('OS-'::text || pg_catalog.lpad((sequence_number)::text, GREATEST(6, pg_catalog.char_length((sequence_number)::text)), '0'::text)))");
  });

  it('nenhuma função SECURITY DEFINER; toda função nova com dono dz23_migrator, search_path fixo e sem EXECUTE público', () => {
    expect(code).not.toMatch(/SECURITY DEFINER/u);
    const functions = [...code.matchAll(/CREATE FUNCTION (dz23_private\.\w+)\(\)/gu)].map((match) => match[1]!);
    expect(functions.length).toBeGreaterThanOrEqual(7);
    for (const fn of functions) {
      expect(code, fn).toContain(`ALTER FUNCTION ${fn}() OWNER TO dz23_migrator;`);
      expect(code, fn).toContain(`REVOKE ALL ON FUNCTION ${fn}() FROM PUBLIC;`);
    }
    expect(code.match(/SET search_path TO 'pg_catalog'/gu)?.length).toBe(functions.length);
    expect(code).toContain('DZ23_F5_ORDENS_SERVICO_RLS_MISSING');
    expect(code).toContain('DZ23_F5_ORDENS_SERVICO_PRIVILEGE');
    expect(code).toContain('DZ23_F5_ORDENS_SERVICO_FUNCTION_UNSAFE');
    expect(code).toContain('DZ23_F5_ORDENS_SERVICO_DEFINER_OWNER');
  });

  it('down/: recusa com OS gravada e apaga tabelas e funções (as da F2/F3 que a migração usa ficam)', () => {
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DOWN_HAS_ROWS:%'");
    for (const table of [...TABLES].reverse()) expect(downCode, table).toContain(`DROP TABLE public.${table};`);
    for (const fn of [...code.matchAll(/CREATE FUNCTION (dz23_private\.\w+)\(\)/gu)].map((match) => match[1]!)) {
      expect(downCode, fn).toContain(`DROP FUNCTION ${fn}();`);
    }
    expect(downCode).not.toMatch(/DROP FUNCTION dz23_private\.document_sequences_guard/u);
  });

  it('FIX-F5-O1: políticas de ESCRITA do dz23_app (INSERT, UPDATE nos dois lados, DELETE) presas a inquilino e empresa; migrador só no papel dele', () => {
    const tenant = "tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)";
    const company = "company_id = pg_catalog.current_setting('dz23.company_id'::text, true)";
    const policyText = (policy: string) => {
      const start = code.indexOf(`CREATE POLICY ${policy} ON`);
      expect(start, policy).toBeGreaterThan(-1);
      return code.slice(start, code.indexOf(';', start));
    };
    const withUpdate = ['service_order_sequences', 'service_order_settings', 'service_orders', 'service_order_items', 'service_order_checklist_templates',
      'service_order_checklist_answers', 'service_order_attachments', 'service_order_acceptances'];
    for (const table of TABLES) {
      const insert = policyText(`${table}_app_insert`);
      expect(insert, table).toContain(`FOR INSERT TO dz23_app\n  WITH CHECK ((${tenant}) AND (${company}))`);
      expect(insert, table).not.toContain('USING');
      expect(policyText(`${table}_migrator`), table).toBe(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true)`);
      if (withUpdate.includes(table)) {
        const update = policyText(`${table}_app_update`);
        expect(update, table).toContain(`FOR UPDATE TO dz23_app\n  USING ((${tenant}) AND (${company}))\n  WITH CHECK ((${tenant}) AND (${company}))`);
      } else {
        expect(code, table).not.toContain(`CREATE POLICY ${table}_app_update`);
      }
    }
    expect(policyText('service_order_items_app_delete')).toContain(`FOR DELETE TO dz23_app\n  USING ((${tenant}) AND (${company}))`);
    expect([...code.matchAll(/CREATE POLICY \w+_app_delete /gu)]).toHaveLength(1);
    // Nenhuma política sem papel (valeria para PUBLIC) nem política FOR ALL ao dz23_app.
    expect(code).not.toMatch(/CREATE POLICY \w+ ON public\.\w+ (?:FOR \w+ )?(?:USING|WITH CHECK)/u);
    expect(code).not.toMatch(/FOR ALL TO dz23_app/u);
  });

  it('FIX-F5-O1: a OS só nasce aberta com versão 1 (gatilho de INSERT; só o migrador escapa)', () => {
    expect(code).toContain('CREATE TRIGGER trg_service_orders_guard BEFORE INSERT OR UPDATE OR DELETE ON public.service_orders');
    const guard = code.slice(code.indexOf('CREATE FUNCTION dz23_private.f5_service_order_guard()'), code.indexOf('$guard$;'));
    const insert = guard.indexOf("IF TG_OP = 'INSERT' THEN");
    expect(insert).toBeGreaterThan(-1);
    expect(insert).toBeLessThan(guard.indexOf('NEW.id IS DISTINCT FROM OLD.id'));
    expect(guard).toContain("IF CURRENT_USER <> 'dz23_migrator' AND (NEW.status IS DISTINCT FROM 'aberta' OR NEW.version IS DISTINCT FROM 1) THEN");
    expect(guard).toContain("HINT = 'DZ23_SERVICE_ORDER_INVALID_TRANSITION'");
  });

  it('FIX-F5-O1: o aceite só aponta para anexo do tipo assinatura, vivo (nome digitado: sem anexo)', () => {
    const guard = code.slice(code.indexOf('CREATE FUNCTION dz23_private.f5_service_order_acceptance_guard()'), code.indexOf('$acceptance$;'));
    expect(guard).toContain('IF NEW.signature_attachment_id IS NOT NULL AND NOT EXISTS (');
    expect(guard).toContain("AND s.id = NEW.signature_attachment_id AND s.kind = 'assinatura' AND s.removed_at IS NULL");
    expect(guard).toContain("HINT = 'DZ23_SERVICE_ORDER_SIGNATURE_ATTACHMENT_INVALID'");
    // O CHECK continua: assinatura ⇔ anexo; nome digitado ⇔ sem anexo.
    expect(constraint('service_order_acceptances_signature_check')).toBe("(kind = 'assinatura'::text) = (signature_attachment_id IS NOT NULL)");
  });

  it('FIX-F5-O1: down/ recusa fora de transação explícita ANTES de mudar qualquer coisa', () => {
    // FIX-F5-O2 (item 9): guarda sem relógio (marcador da transação antes, condição no primeiro DO).
    const refusal = downCode.indexOf(F5_DOWN_GUARD);
    expect(refusal).toBeGreaterThan(-1);
    expect(downCode).not.toContain('transaction_timestamp');
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeLessThan(refusal);
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION'");
    expect(downCode).toMatch(/DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION'\n\s+USING HINT = 'Rode numa transação explícita/u);
    const firstChange = downCode.search(/^(ALTER|DROP|DELETE|UPDATE|INSERT|REVOKE|GRANT)\b/mu);
    expect(firstChange).toBeGreaterThan(refusal);
  });
});
