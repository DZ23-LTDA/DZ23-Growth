import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { POS_SHIFT_CLOSING_METHODS, POS_SHIFT_EVENT_TYPES } from '../api/src/pos/pos.schema.js';
import { F5_DOWN_GUARD, F5_DOWN_MARKER } from './helpers/f5-down-transacao.js';

/*
 * F5-D1: migração 20261213000300_f5_pdv_centavos_terminais.sql (teste estático; o efeito no banco fica em
 * f5-pdv-centavos-terminais.integration.test.ts, banco descartável dz23_f5_d1). ADR-0008 §2.1, §2.3, §2.4, §2.5, §8:
 *   1. terminais (pos_terminals) com "Caixa 1" do caminho antigo; turno = linha de pos_cash_registers com terminal, versão,
 *      estado 'fechando' e o índice "um turno aberto ou em fechamento por terminal"; saem os índices por unidade/empresa;
 *      gatilho que dá o "Caixa 1" ao turno aberto sem terminal;
 *   2. colunas em centavos com backfill exato, fração de centavo para a migração, gatilho de convivência reais ↔ centavos;
 *   3. troco (change_cents) com backfill inferido;
 *   4. pos_settings (offline desligado), pos_shift_events e pos_shift_closing_lines só-inserção, closing_seq;
 *   5. RLS, privilégios mínimos e o bloco final; down/ refaz o estado anterior e recusa quando perderia dado.
 */
const scriptsDir = new URL('../api/src/database/migration/scripts/', import.meta.url);
const name = '20261213000300_f5_pdv_centavos_terminais.sql';
// FIX-F5-O1: arquivo sumido FALHA (antes devolvia '' e as asserções negativas passavam sozinhas).
const read = (path: URL) => {
  if (!existsSync(path)) throw new Error(`arquivo ausente: ${path.pathname}`);
  return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
};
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

const MONEY_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['pos_cash_registers', 'initial_amount'], ['pos_cash_registers', 'expected_amount'], ['pos_cash_registers', 'informed_amount'],
  ['pos_cash_registers', 'difference'], ['pos_cash_movements', 'amount'], ['pos_sales', 'discount'], ['pos_sales', 'subtotal'],
  ['pos_sales', 'total'], ['pos_sale_items', 'unit_price'], ['pos_sale_items', 'discount'], ['pos_sale_payments', 'amount'],
  ['pos_finance_ledger_entries', 'amount'],
];

/** Tipos de evento do turno da ADR-0008 §2.4, na ordem da ADR. */
const SHIFT_EVENT_TYPES = ['aberto', 'suprimento', 'sangria', 'fechamento_iniciado', 'fechamento_cancelado', 'fechamento', 'fechamento_forcado',
  'reabertura', 'divergencia_aceita', 'venda_apos_fechamento'];

describe('F5-D1: migração do PDV em centavos, terminais e eventos do turno (estático)', () => {
  it('existe com o down/, ordena depois da A1 e antes da D4, confere o papel e as dependências', () => {
    expect(sql).not.toBe('');
    expect(down).not.toBe('');
    expect(name > '20261213000100_f5_recursos_de_acesso.sql').toBe(true);
    expect(name < '20261213000450').toBe(true);
    expect(code).toContain("SET LOCAL lock_timeout = '5s';");
    expect(code).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_MIGRATION_ROLE:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_DEPENDENCY_MISSING:%'");
    expect(downCode).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_MIGRATION_ROLE:%'");
    expect(sql.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
    expect(down.toLowerCase()).not.toContain(['tele', 'gram'].join(''));
  });

  it('junção F5 onda 1: depósito padrão com FK composta para inventory_locations (B1, 000200); a dependência é conferida e o down/ tira a FK', () => {
    expect(name > '20261213000200_f5_razao_de_estoque_v2.sql').toBe(true);
    expect(code).toContain("'public.legacy_migration_reports', 'public.inventory_locations'] LOOP");
    expect(code).toContain('CONSTRAINT pos_terminals_default_location_fkey FOREIGN KEY (tenant_id, company_id, default_location_id)\n'
      + '      REFERENCES public.inventory_locations (tenant_id, company_id, id) ON DELETE RESTRICT');
    const drop = downCode.indexOf('ALTER TABLE public.pos_terminals DROP CONSTRAINT pos_terminals_default_location_fkey;');
    expect(drop).toBeGreaterThan(-1);
    expect(drop).toBeLessThan(downCode.indexOf('DROP TABLE public.pos_terminals;'));
  });

  it('backfill de centavos exato: 12,34 vira 1234 em todas as colunas (coluna × 100, sem arredondar)', () => {
    for (const [table, column] of MONEY_COLUMNS) {
      expect(code, `${table}.${column}_cents`).toMatch(new RegExp(`ALTER TABLE public\\.${table}[^;]*ADD COLUMN ${column}_cents bigint`, 'u'));
      expect(code, `${table}.${column}`).toMatch(new RegExp(`${column}_cents = \\(\\w+\\.${column} \\* 100\\)::bigint`, 'u'));
    }
    expect(code).not.toMatch(/round\(/u);
    // CHECK igual ao da coluna antiga e NOT NULL onde a antiga é NOT NULL.
    for (const [table, column, check] of [
      ['pos_cash_registers', 'initial_amount', '>= 0'], ['pos_cash_movements', 'amount', '> 0'], ['pos_sales', 'discount', '>= 0'],
      ['pos_sales', 'subtotal', '>= 0'], ['pos_sales', 'total', '>= 0'], ['pos_sale_items', 'unit_price', '>= 0'],
      ['pos_sale_items', 'discount', '>= 0'], ['pos_sale_payments', 'amount', '> 0'], ['pos_finance_ledger_entries', 'amount', '<> 0'],
    ] as const) {
      expect(code).toContain(`ALTER TABLE public.${table} ALTER COLUMN ${column}_cents SET NOT NULL;`);
      expect(code).toContain(`ADD CONSTRAINT ${table}_${column}_cents_check CHECK ((${column}_cents ${check}));`);
    }
    // As colunas antigas em reais NÃO são apagadas (ADR-0008 §2.5).
    expect(code).not.toMatch(/DROP COLUMN/u);
    expect(code).not.toMatch(/ALTER COLUMN \w+ TYPE/u);
  });

  it('fração de centavo para a migração (tabela, coluna e contagem) antes de qualquer mudança', () => {
    const precheck = block(code, 'DO $f5d1_precheck$', '$f5d1_precheck$;');
    for (const [table, column] of MONEY_COLUMNS) expect(precheck).toContain(`ARRAY['${table}', '${column}']`);
    expect(precheck).toContain('%I * 100 <> pg_catalog.trunc(%I * 100)');
    expect(precheck).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_FRACAO_DE_CENTAVO:%.%:%', v_target[1], v_target[2], v_count");
    expect(code.indexOf('DO $f5d1_precheck$')).toBeLessThan(code.indexOf('CREATE TABLE public.pos_terminals'));
  });

  it('escrever só a coluna antiga calcula a nova; escrever a nova mantém a antiga igual; as duas divergentes são recusadas', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f5_pos_money_columns_sync() RETURNS trigger', '$sync$;');
    expect(fn).toContain("SET search_path TO 'pg_catalog'");
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("v_cents_column := v_column || '_cents';");
    expect(fn).toContain('(v_reais * 100)::bigint');
    expect(fn).toContain('(v_cents / 100)::numeric(12, 2)');
    expect(fn).toContain("RAISE EXCEPTION 'POS_MONEY_COLUMNS_DIVERGENT'");
    // UPDATE: "escrita" = valor diferente do OLD.
    expect(fn).toContain("v_reais_written := v_reais IS DISTINCT FROM (v_old ->> v_column)::numeric;");
    expect(fn).toContain("v_cents_written := v_cents IS DISTINCT FROM (v_old ->> v_cents_column)::numeric;");
    for (const [table, args] of [
      ['pos_cash_registers', "'initial_amount', 'expected_amount', 'informed_amount', 'difference'"],
      ['pos_cash_movements', "'amount'"],
      ['pos_sales', "'discount', 'subtotal', 'total'"],
      ['pos_sale_items', "'unit_price', 'discount=0'"],
      ['pos_sale_payments', "'amount'"],
      ['pos_finance_ledger_entries', "'amount'"],
    ] as const) {
      expect(code).toContain(`CREATE TRIGGER trg_${table}_money_sync BEFORE INSERT OR UPDATE ON public.${table}\n  FOR EACH ROW EXECUTE FUNCTION dz23_private.f5_pos_money_columns_sync(${args});`);
    }
    // O padrão 0 do desconto do item passa para o gatilho (com padrão no banco, gravar só a coluna nova divergiria).
    expect(code).toContain('ALTER TABLE public.pos_sale_items ALTER COLUMN discount DROP DEFAULT;');
    // Os gatilhos de convivência nascem DEPOIS do backfill (o backfill não passa por eles).
    expect(code.indexOf('UPDATE public.pos_finance_ledger_entries AS entry')).toBeLessThan(code.indexOf('CREATE TRIGGER trg_pos_cash_registers_money_sync'));
  });

  it('backfill do troco = min(max(0, Σ pagamentos − total), Σ dinheiro recebido) (ADR-0008 §2.3; turno fechado não é recalculado)', () => {
    expect(code).toContain('ADD COLUMN change_cents bigint DEFAULT 0 NOT NULL');
    expect(code).toContain('ADD CONSTRAINT pos_sales_change_cents_check CHECK ((change_cents >= 0));');
    const change = block(code, 'UPDATE public.pos_sales AS sale\n   SET change_cents', 'paid.paid_cents > sale.total_cents;');
    // FIX-F5-O1 (M2): o excesso pago em Pix/cartão não vira troco; o teto é o dinheiro recebido.
    expect(change).toContain('SET change_cents = LEAST(paid.paid_cents - sale.total_cents, paid.cash_cents)');
    expect(change).toContain("COALESCE(pg_catalog.sum(payment.amount_cents) FILTER (WHERE payment.method = 'dinheiro'), 0)::bigint AS cash_cents");
    expect(change).toContain('AND paid.cash_cents > 0');
    expect(change).not.toContain('has_cash');
    // O down confere o troco gravado pela MESMA regra (senão recusaria todo banco migrado com teto).
    const downChange = block(downCode, 'SELECT (SELECT pg_catalog.count(*)\n            FROM public.pos_sales AS sale', 'END)');
    expect(downChange).toContain("COALESCE(pg_catalog.sum(payment.amount_cents) FILTER (WHERE payment.method = 'dinheiro'), 0)::bigint AS cash_cents");
    expect(downChange).toContain('WHEN paid.cash_cents > 0 AND paid.paid_cents > sale.total_cents THEN LEAST(paid.paid_cents - sale.total_cents, paid.cash_cents) ELSE 0');
    // Nenhuma conta refeita no turno: o esperado/informado/diferença gravados ficam (só ganham a cópia em centavos).
    expect(code).not.toMatch(/SET expected_amount\s*=/u);
    expect(code).not.toMatch(/SET difference\s*=/u);
  });

  it('turno com fechando no CHECK, índice por terminal com IN (aberto, fechando) e os dois índices antigos fora', () => {
    expect(code).toContain("ADD CONSTRAINT pos_cash_registers_status_check CHECK ((status = ANY (ARRAY['aberto'::text, 'fechando'::text, 'fechado'::text, 'divergente'::text])));");
    expect(code).toContain("CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_terminal ON public.pos_cash_registers USING btree (tenant_id, company_id, terminal_id)\n  WHERE ((status = ANY (ARRAY['aberto'::text, 'fechando'::text])) AND (deleted_at IS NULL));");
    expect(code).toContain('DROP INDEX public.uq_pos_cash_registers_one_open_per_unit;');
    expect(code).toContain('DROP INDEX public.uq_pos_cash_registers_one_open_per_company_legacy;');
    expect(code).toMatch(/ADD COLUMN terminal_id uuid,/u);
    expect(code).toContain('ADD COLUMN version integer DEFAULT 1 NOT NULL');
    expect(code).toContain('FOREIGN KEY (tenant_id, company_id, terminal_id)\n    REFERENCES public.pos_terminals (tenant_id, company_id, id)');
    expect(code).toMatch(/COMMENT ON TABLE public\.pos_cash_registers IS\n {2}'F5-D1 \(ADR-0008 §2\.1\): cada linha é um TURNO/u);
  });

  it('caminho antigo abre turno e ganha o Caixa 1 da unidade (o gatilho cria o Caixa 1 se faltar)', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f5_pos_register_terminal() RETURNS trigger', '$terminal$;');
    expect(fn).not.toContain('SECURITY DEFINER');
    expect(fn).toContain("IF TG_OP = 'INSERT' AND NEW.terminal_id IS NULL THEN");
    expect(fn).toContain('terminal.is_legacy_default');
    // FIX-F5-O1: alvo explícito (o id determinístico; o índice da chave primária é o primeiro a ser conferido).
    expect(fn).toContain('ON CONFLICT (id) DO NOTHING;');
    expect(fn).toContain("RAISE EXCEPTION 'POS_TERMINAL_BUSINESS_UNIT_MISMATCH'");
    expect(code).toContain('CREATE TRIGGER trg_pos_cash_registers_terminal BEFORE INSERT OR UPDATE OF terminal_id, business_unit_id ON public.pos_cash_registers');
    // Mesmo id determinístico no backfill e no gatilho.
    const idFormula = "pg_catalog.md5('dz23:f5:pos-terminal-caixa-1:v1|'";
    expect(fn).toContain(idFormula);
    expect(block(code, 'INSERT INTO public.pos_terminals AS terminal', 'ON CONFLICT (id) DO NOTHING;')).toContain(idFormula);
  });

  it('FIX-F5-O1: nenhum ON CONFLICT DO NOTHING sem alvo (nem na up nem no down)', () => {
    expect(code).not.toMatch(/ON CONFLICT DO NOTHING/u);
    expect(downCode).not.toMatch(/ON CONFLICT DO NOTHING/u);
  });

  it('FIX-F5-O1: turno não abre em terminal INATIVO (nem pelo Caixa 1 do caminho antigo); desativar o Caixa 1 legado é recusado', () => {
    const fn = block(code, 'CREATE FUNCTION dz23_private.f5_pos_register_terminal() RETURNS trigger', '$terminal$;');
    expect(fn).toContain('SELECT terminal.business_unit_id, terminal.active INTO v_terminal_unit, v_terminal_active');
    expect(fn).toContain("RAISE EXCEPTION 'POS_TERMINAL_INACTIVE'");
    // A conferência do ativo vale para o turno novo e para a troca de terminal, depois que o Caixa 1 foi escolhido.
    expect(fn.indexOf("RAISE EXCEPTION 'POS_TERMINAL_INACTIVE'")).toBeGreaterThan(fn.indexOf('NEW.terminal_id := v_terminal_id;'));
    const guard = block(code, 'CREATE FUNCTION dz23_private.f5_pos_terminals_guard() RETURNS trigger', '$guard$;');
    expect(guard).toContain('IF OLD.is_legacy_default AND OLD.active AND NOT NEW.active');
    expect(guard).toContain("RAISE EXCEPTION 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN'");
  });

  it('FIX-F5-O1: evento do turno aponta para o movimento de caixa da MESMA empresa (FK composta)', () => {
    expect(code).toContain('ALTER TABLE public.pos_cash_movements ADD CONSTRAINT pos_cash_movements_tenant_company_id_key UNIQUE (tenant_id, company_id, id);');
    expect(code).toContain('CONSTRAINT pos_shift_events_cash_movement_fkey FOREIGN KEY (tenant_id, company_id, cash_movement_id)\n'
      + '      REFERENCES public.pos_cash_movements (tenant_id, company_id, id) ON DELETE RESTRICT');
    expect(code).not.toContain('FOREIGN KEY (cash_movement_id) REFERENCES');
    expect(code.indexOf('pos_cash_movements_tenant_company_id_key UNIQUE')).toBeLessThan(code.indexOf('CREATE TABLE public.pos_shift_events ('));
    // O down tira a chave única DEPOIS da tabela de eventos (que depende dela).
    const drop = downCode.indexOf('ALTER TABLE public.pos_cash_movements DROP CONSTRAINT pos_cash_movements_tenant_company_id_key;');
    expect(drop).toBeGreaterThan(downCode.indexOf('DROP TABLE public.pos_shift_events;'));
  });

  it('FIX-F5-O1: o down recusa fora de transação explícita ANTES de mudar qualquer coisa', () => {
    // FIX-F5-O2 (item 9): guarda sem relógio — o marcador da transação vem antes e a condição confere a mesma transação.
    const guard = `${F5_DOWN_GUARD}\n    RAISE EXCEPTION 'DZ23_F5_PDV_DOWN_NOT_IN_TRANSACTION'`;
    expect(downCode).toContain(guard);
    expect(downCode).not.toContain('transaction_timestamp');
    const at = downCode.indexOf(guard);
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeGreaterThan(-1);
    expect(downCode.indexOf(F5_DOWN_MARKER)).toBeLessThan(at);
    expect(downCode.indexOf('ALTER TABLE')).toBeGreaterThan(-1);
    for (const change of ['ALTER TABLE', 'DROP ', 'DELETE FROM', 'UPDATE public.', 'CREATE ']) {
      const first = downCode.indexOf(change);
      if (first !== -1) expect(first, change).toBeGreaterThan(at);
    }
  });

  it('backfill cria Caixa 1 por unidade e liga os turnos antigos', () => {
    const terminals = block(code, 'CREATE TABLE public.pos_terminals (', '\n);');
    for (const column of ['id uuid DEFAULT pg_catalog.gen_random_uuid() NOT NULL', 'tenant_id text NOT NULL', 'company_id text NOT NULL',
      'business_unit_id uuid', 'establishment_id uuid', 'name text NOT NULL', 'code text NOT NULL', 'default_location_id uuid',
      'active boolean DEFAULT true NOT NULL', 'is_legacy_default boolean DEFAULT false NOT NULL', 'created_by text NOT NULL', 'updated_by text']) {
      expect(terminals, column).toContain(column);
    }
    expect(terminals).toContain('CONSTRAINT pos_terminals_code_key UNIQUE (tenant_id, company_id, code)');
    expect(terminals).toContain("CONSTRAINT pos_terminals_legacy_code_check CHECK (is_legacy_default = (code ~ '^CAIXA-1(-|$)'::text))");
    expect(terminals).toContain('REFERENCES public.business_units (tenant_id, company_id, id)');
    expect(terminals).toContain('REFERENCES public.company_establishments (tenant_id, company_id, id)');
    const backfill = block(code, 'INSERT INTO public.pos_terminals AS terminal', 'ON CONFLICT (id) DO NOTHING;');
    expect(backfill).toContain("'Caixa 1'");
    expect(backfill).toContain("CASE WHEN scope.business_unit_id IS NULL THEN 'CAIXA-1' ELSE 'CAIXA-1-' || unit.code END");
    expect(backfill).toContain('FROM public.pos_cash_registers AS register) AS scope');
    expect(code).toMatch(/terminal_id = pg_catalog\.md5\('dz23:f5:pos-terminal-caixa-1:v1\|'/u);
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_DOIS_TURNOS_ABERTOS:%'");
    expect(code).toContain("RAISE EXCEPTION 'DZ23_F5_PDV_TERMINAL_BACKFILL_INCOMPLETE:%'");
  });

  it('pos_settings nasce com venda offline desligada (e fechamento cego desligado)', () => {
    const settings = block(code, 'CREATE TABLE public.pos_settings (', '\n);');
    expect(settings).toContain('offline_sales_enabled boolean DEFAULT false NOT NULL');
    expect(settings).toContain('blind_closing boolean DEFAULT false NOT NULL');
    expect(settings).toContain('scale_label_format text');
    expect(settings).toContain('card_fee_ppm jsonb');
    expect(settings).toContain('CONSTRAINT pos_settings_company_key UNIQUE (tenant_id, company_id)');
  });

  it('pos_shift_events e pos_shift_closing_lines só-inserção, com os tipos da ADR-0008 §2.4 e closing_seq', () => {
    const events = block(code, 'CREATE TABLE public.pos_shift_events (', '\n);');
    const types = /pos_shift_events_type_check CHECK \(\(event_type = ANY \(ARRAY\[([^\]]+)\]/u.exec(events)?.[1] ?? '';
    expect([...types.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1])).toEqual(SHIFT_EVENT_TYPES);
    // F5-D2 / R-F5-10: a migração 20261213000380 acrescenta `estorno_venda` depois dos tipos da D1 (o CHECK da D1 acima não muda).
    expect([...POS_SHIFT_EVENT_TYPES]).toEqual([...SHIFT_EVENT_TYPES, 'estorno_venda']);
    expect(events).toContain('pos_shift_events_approval_check');
    expect(events).toContain("pos_shift_events_idempotency_check CHECK (((idempotency_key IS NULL) AND (request_fingerprint IS NULL))");
    expect(code).toContain('CREATE UNIQUE INDEX pos_shift_events_idempotency_key ON public.pos_shift_events USING btree (tenant_id, company_id, idempotency_key)');
    const lines = block(code, 'CREATE TABLE public.pos_shift_closing_lines (', '\n);');
    expect(lines).toContain('CONSTRAINT pos_shift_closing_lines_seq_method_key UNIQUE (tenant_id, company_id, register_id, closing_seq, method)');
    expect(lines).toContain('CHECK ((difference_cents = (informed_cents - expected_cents)))');
    expect(lines).toContain('CHECK ((difference_cents = 0) OR (justification IS NOT NULL))');
    const methods = /pos_shift_closing_lines_method_check CHECK \(\(method = ANY \(ARRAY\[([^\]]+)\]/u.exec(lines)?.[1] ?? '';
    expect([...methods.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1])).toEqual([...POS_SHIFT_CLOSING_METHODS]);
    for (const table of ['pos_shift_events', 'pos_shift_closing_lines']) {
      expect(code).toContain(`CREATE TRIGGER trg_${table}_append_only BEFORE UPDATE OR DELETE ON public.${table}`);
      expect(code).toContain(`GRANT SELECT, INSERT ON TABLE public.${table} TO dz23_app;`);
      expect(code).toContain(`REFERENCES public.pos_cash_registers (tenant_id, company_id, id)`);
    }
    expect(block(code, 'CREATE FUNCTION dz23_private.f5_pos_reject_mutation() RETURNS trigger', '$reject$;')).toContain("RAISE EXCEPTION 'POS_HISTORY_APPEND_ONLY'");
  });

  it('RLS ENABLE + FORCE com políticas por empresa (e unidade), privilégios mínimos e conferência final', () => {
    for (const table of ['pos_terminals', 'pos_settings', 'pos_shift_events', 'pos_shift_closing_lines']) {
      expect(code).toContain(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(code).toContain(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM PUBLIC;`);
      expect(code).toContain(`REVOKE ALL ON TABLE public.${table} FROM dz23_app, dz23_scheduler, dz23_rotation_verifier, dz23_omnichannel_worker;`);
      expect(code).toMatch(new RegExp(`CREATE POLICY ${table}_app_select ON public\\.${table} FOR SELECT TO dz23_app\\n {2}USING \\(\\(tenant_id = pg_catalog\\.current_setting\\('dz23\\.tenant_id'`, 'u'));
    }
    for (const table of ['pos_terminals', 'pos_shift_events', 'pos_shift_closing_lines']) {
      expect(block(code, `CREATE POLICY ${table}_app_select`, ';')).toContain("current_setting('dz23.business_unit_ids'::text, true)");
    }
    // FIX-F5-O1: as políticas de ESCRITA também (não só a de leitura): INSERT com WITH CHECK da empresa (e da unidade
    // onde há unidade), UPDATE com USING e WITH CHECK onde o app altera, nada de UPDATE/DELETE no histórico, e a do migrador.
    const scope = "(tenant_id = pg_catalog.current_setting('dz23.tenant_id'::text, true)) AND (company_id = pg_catalog.current_setting('dz23.company_id'::text, true))";
    for (const table of ['pos_terminals', 'pos_settings', 'pos_shift_events', 'pos_shift_closing_lines']) {
      const insert = block(code, `CREATE POLICY ${table}_app_insert ON public.${table} FOR INSERT TO dz23_app`, ';');
      expect(insert, table).toContain(`WITH CHECK (${scope}`);
      expect(insert, table).not.toContain('USING');
      expect(code).toContain(`CREATE POLICY ${table}_migrator ON public.${table} TO dz23_migrator USING (true) WITH CHECK (true);`);
      expect(code, table).not.toMatch(new RegExp(`CREATE POLICY \\w+ ON public\\.${table} FOR (DELETE|ALL)`, 'u'));
    }
    for (const table of ['pos_terminals', 'pos_shift_events', 'pos_shift_closing_lines']) {
      expect(block(code, `CREATE POLICY ${table}_app_insert`, ';'), table).toContain("current_setting('dz23.business_unit_ids'::text, true)");
    }
    for (const table of ['pos_terminals', 'pos_settings']) {
      const update = block(code, `CREATE POLICY ${table}_app_update ON public.${table} FOR UPDATE TO dz23_app`, ';');
      expect(update, table).toContain(`USING (${scope}`);
      expect(update, table).toContain(`WITH CHECK (${scope}`);
    }
    expect(block(code, 'CREATE POLICY pos_terminals_app_update', ';').match(/business_unit_ids/gu)).toHaveLength(2);
    for (const table of ['pos_shift_events', 'pos_shift_closing_lines']) {
      expect(code, table).not.toMatch(new RegExp(`CREATE POLICY \\w+ ON public\\.${table} FOR UPDATE`, 'u'));
    }
    expect(code).toContain('GRANT UPDATE (name, establishment_id, default_location_id, active, updated_by) ON TABLE public.pos_terminals TO dz23_app;');
    // FORCE das tabelas antigas desligado só na transação e religado antes do bloco final.
    for (const table of ['pos_cash_registers', 'pos_cash_movements', 'pos_sales', 'pos_sale_items', 'pos_sale_payments', 'business_units']) {
      expect(code.indexOf(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY;`)).toBeGreaterThan(-1);
      expect(code.lastIndexOf(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`)).toBeLessThan(code.indexOf('DO $f5d1_check$'));
      expect(code.lastIndexOf(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY;`)).toBeGreaterThan(code.indexOf(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY;`));
    }
    const check = block(code, 'DO $f5d1_check$', '$f5d1_check$;');
    for (const marker of ['DZ23_F5_PDV_RLS_MISSING', 'DZ23_F5_PDV_POLICY_MISSING', 'DZ23_F5_PDV_PRIVILEGE', 'DZ23_F5_PDV_TRIGGER_MISSING',
      'DZ23_F5_PDV_FUNCTION_UNSAFE', 'DZ23_F5_PDV_INDEX_MISMATCH', 'DZ23_F5_PDV_CENTS_BACKFILL_MISMATCH', 'DZ23_F5_PDV_SECURITY_DEFINER_OWNER']) {
      expect(check).toContain(marker);
    }
    // Nenhuma função nova é SECURITY DEFINER; todas com dono dz23_migrator e sem EXECUTE para PUBLIC.
    expect(code).not.toContain('SECURITY DEFINER\n');
    for (const fn of ['f5_pos_terminals_guard', 'f5_pos_settings_guard', 'f5_pos_money_columns_sync', 'f5_pos_register_terminal',
      'f5_pos_shift_child_scope', 'f5_pos_reject_mutation']) {
      expect(code).toContain(`ALTER FUNCTION dz23_private.${fn}() OWNER TO dz23_migrator;`);
      expect(code).toContain(`REVOKE ALL ON FUNCTION dz23_private.${fn}() FROM PUBLIC;`);
    }
  });

  it('relatório da migração por empresa (terminais, turnos ligados, vendas com troco inferido)', () => {
    const report = block(code, 'INSERT INTO public.legacy_migration_reports AS report', 'ON CONFLICT (tenant_id, company_id, migration)');
    expect(report).toContain("'20261213000300'");
    for (const key of ['terminaisCaixa1', 'turnosLigados', 'vendasConvertidas', 'vendasComTrocoInferido', 'vendasComTrocoInferidoLimitado',
      'movimentosConvertidos']) expect(report).toContain(`'${key}'`);
    // FIX-F5-O1 (M2): cada venda em que o teto cortou o troco vai para os avisos, com o excesso e o troco gravado.
    expect(report).toContain("'tipo', 'troco inferido limitado'");
    for (const field of ["'vendaId'", "'excessoCents'", "'dinheiroCents'", "'trocoCents'"]) expect(report).toContain(field);
    expect(code).toContain('SET counts = EXCLUDED.counts, warnings = EXCLUDED.warnings, updated_at = pg_catalog.now(), updated_by = EXCLUDED.updated_by;');
  });

  it('down/ volta os dois índices antigos e o CHECK, tira só as colunas em centavos e recusa quando perderia dado', () => {
    expect(downCode).toContain('CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_company_legacy ON public.pos_cash_registers USING btree (tenant_id, company_id) WHERE ((business_unit_id IS NULL) AND (status = \'aberto\'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));');
    expect(downCode).toContain('CREATE UNIQUE INDEX uq_pos_cash_registers_one_open_per_unit ON public.pos_cash_registers USING btree (tenant_id, company_id, business_unit_id) WHERE ((business_unit_id IS NOT NULL) AND (status = \'aberto\'::text) AND (closed_at IS NULL) AND (deleted_at IS NULL));');
    expect(downCode).toContain("ADD CONSTRAINT pos_cash_registers_status_check CHECK ((status = ANY (ARRAY['aberto'::text, 'fechado'::text, 'divergente'::text])));");
    expect(downCode).toContain('ALTER TABLE public.pos_sale_items ALTER COLUMN discount SET DEFAULT 0;');
    for (const marker of ['DZ23_F5_PDV_DOWN_TURNO_EM_FECHAMENTO', 'DZ23_F5_PDV_DOWN_DOIS_TURNOS_ABERTOS', 'DZ23_F5_PDV_DOWN_HAS_ROWS']) {
      expect(downCode).toContain(`RAISE EXCEPTION '${marker}:%'`);
    }
    // As colunas antigas em reais nunca são tocadas pelo down.
    for (const [, column] of MONEY_COLUMNS) {
      expect(downCode).not.toMatch(new RegExp(`DROP COLUMN ${column}(,|;)`, 'u'));
    }
    for (const table of ['pos_shift_closing_lines', 'pos_shift_events', 'pos_settings', 'pos_terminals']) expect(downCode).toContain(`DROP TABLE public.${table};`);
    expect(downCode).toContain("DELETE FROM public.legacy_migration_reports WHERE migration = '20261213000300';");
    expect(downCode.lastIndexOf('ALTER TABLE public.pos_cash_registers FORCE ROW LEVEL SECURITY;')).toBeGreaterThan(downCode.indexOf('NO FORCE ROW LEVEL SECURITY'));
  });
});
