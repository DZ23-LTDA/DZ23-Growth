import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F3-FIX10 item 4 (auditoria lote 13 — Qwen): os downs da 001802 (tarifa) e da 001803 (PDF) recusam fora de transação
 * SEM MUDAR NADA mesmo quando o operador roda no psql em autocommit e sem ON_ERROR_STOP (cada comando vai sozinho e o
 * erro do primeiro não para os outros). Antes, a guarda falhava mas o resto rodava: NO FORCE, DROP INDEX, DROP CONSTRAINT…
 * Aqui o arquivo é enviado comando a comando, em autocommit, ignorando erros (o que o psql faz sem ON_ERROR_STOP), e o
 * catálogo tem de ficar igual. Dentro de BEGIN o down continua funcionando (conferido e desfeito com ROLLBACK).
 * Também: o índice de import_id do rascunho do PDF é ÚNICO (migração 001804).
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const downFile = (name: string) => readFileSync(new URL(`../api/src/database/migration/scripts/down/${name}`, import.meta.url), 'utf8');

/** Divide o arquivo SQL em comandos de topo, como o psql envia (respeita aspas, $tag$ e comentários). */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;
  while (index < sql.length) {
    const rest = sql.slice(index);
    if (rest.startsWith('--')) {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end + 1;
      continue;
    }
    const dollar = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/u.exec(rest);
    if (dollar) {
      const close = sql.indexOf(dollar[0], index + dollar[0].length);
      if (close === -1) throw new Error(`dollar-quote sem fim: ${dollar[0]}`);
      current += sql.slice(index, close + dollar[0].length);
      index = close + dollar[0].length;
      continue;
    }
    const char = sql[index]!;
    if (char === "'") {
      let end = index + 1;
      while (end < sql.length && !(sql[end] === "'" && sql[end + 1] !== "'")) end += sql[end] === "'" ? 2 : 1;
      current += sql.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    if (char === ';') {
      if (current.trim() !== '') statements.push(current.trim());
      current = '';
      index += 1;
      continue;
    }
    current += char;
    index += 1;
  }
  if (current.trim() !== '') statements.push(current.trim());
  return statements;
}

describeWithDatabase('F3-FIX10: downs 001802 e 001803 não mudam nada fora de transação', () => {
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: migrationUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.end().catch(() => undefined);
  });

  async function catalog(): Promise<Record<string, unknown>> {
    const { rows } = await admin.query(`
      SELECT pg_catalog.to_regclass('public.fin_documents_provider_fee_key') IS NOT NULL AS fee_key,
             EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'fin_documents_provider_fee_ref_check') AS fee_ref_check,
             (SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'fin_documents_origin_check') AS origin_check,
             pg_catalog.to_regclass('public.fin_statement_pdf_batches') IS NOT NULL AS pdf_batches,
             pg_catalog.to_regclass('public.fin_statement_pdf_lines') IS NOT NULL AS pdf_lines,
             (SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'fin_statement_imports_source_check') AS source_check,
             EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.company_settings'::pg_catalog.regclass AND attname = 'menu_pinned' AND NOT attisdropped) AS menu_pinned,
             EXISTS (SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = 'public.fin_charges'::pg_catalog.regclass AND attname = 'viewed_at' AND NOT attisdropped) AS viewed_at,
             (SELECT pg_catalog.pg_get_constraintdef(oid) FROM pg_catalog.pg_constraint WHERE conname = 'company_settings_menu_pinned_check') AS menu_check,
             (SELECT pg_catalog.array_agg(c.relname::text || ':' || c.relforcerowsecurity::text ORDER BY c.relname)
                FROM pg_catalog.pg_class AS c JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
               WHERE n.nspname = 'public' AND c.relname IN ('company_settings', 'fin_charges', 'fin_documents', 'fin_statement_imports', 'fin_statement_pdf_batches', 'fin_statement_pdf_lines')) AS forced`);
    return rows[0] as Record<string, unknown>;
  }

  it.each([
    ['20261203001802_f3_tarifa_do_provedor.sql', 'DZ23_F3_TARIFA_DOWN_NOT_IN_TRANSACTION'],
    ['20261203001803_f3_pdf_extratos_conferencia.sql', 'DZ23_F3_PDF_DOWN_NOT_IN_TRANSACTION'],
    ['20261203001804_f3_fix10_import_unico_e_menu_fixado.sql', 'DZ23_F3_FIX10_DOWN_NOT_IN_TRANSACTION'],
    ['20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql', 'DZ23_F3_FIX11_DOWN_NOT_IN_TRANSACTION'],
  ])('%s em autocommit sem ON_ERROR_STOP (comando a comando, erros ignorados) → recusa e o catálogo fica igual', async (name, code) => {
    const before = await catalog();
    expect(before).toMatchObject({ fee_key: true, fee_ref_check: true, pdf_batches: true, pdf_lines: true, menu_pinned: true, viewed_at: true });
    const errors: string[] = [];
    const statements = splitSqlStatements(downFile(name));
    // O divisor mantém cada DO $tag$…$tag$ inteiro (senão o teste mediria o divisor, não o down).
    expect(statements.filter((statement) => statement.startsWith('DO $')).length).toBeGreaterThanOrEqual(2);
    for (const statement of statements) {
      try {
        await admin.query(statement);
      } catch (error) {
        errors.push((error as Error).message);
      }
    }
    expect(errors.some((message) => message.includes(code))).toBe(true);
    expect(await catalog()).toEqual(before);
  });

  /*
   * F3-FIX11 item 6c (auditoria lote 15): o teste antigo aceitava HAS_ROWS como sucesso ("se já houver dado, recusa"), então
   * um down que SEMPRE recusasse passava. Agora são dois casos separados e determinísticos, os dois dentro de BEGIN e
   * desfeitos com ROLLBACK (o banco compartilhado das integrações não muda):
   *   - SEM dado: os dados que travariam são neutralizados como dono, só nesta transação; o down TEM de funcionar;
   *   - COM dado: uma linha que trava é gravada como dono, só nesta transação; o down TEM de recusar com o código exato.
   */
  const NEWER: Record<string, string[]> = {
    '20261203001802_f3_tarifa_do_provedor.sql': ['20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql', '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql', '20261203001803_f3_pdf_extratos_conferencia.sql'],
    '20261203001803_f3_pdf_extratos_conferencia.sql': ['20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql', '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql'],
    '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql': ['20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql'],
    '20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql': [],
  };

  /** Como dono, sem RLS e sem as guardas de usuário (só nesta transação). */
  async function asOwner(table: string, work: () => Promise<unknown>): Promise<void> {
    await admin.query(`ALTER TABLE public.${table} NO FORCE ROW LEVEL SECURITY`);
    await admin.query(`ALTER TABLE public.${table} DISABLE TRIGGER USER`);
    await work();
    await admin.query(`ALTER TABLE public.${table} ENABLE TRIGGER USER`);
    await admin.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
  }

  /*
   * FIX-CI-O12: as origens que o down da 001802 volta a aceitar, lidas do PRÓPRIO down (o CHECK que ele recria). No banco
   * compartilhado do CI as suítes da F4 rodam antes e deixam títulos com origens criadas DEPOIS da 001802 (ex.: 'nota_fiscal'
   * e 'nota_recebida', da 20261210001370); o CHECK antigo recusaria essas linhas e o caso "SEM dado" não seria sem dado.
   */
  const ORIGINS_ACCEPTED_BY_001802_DOWN = (() => {
    const check = /ADD CONSTRAINT fin_documents_origin_check CHECK \(origin = ANY \(ARRAY\[([^\]]+)\]\)\)/u.exec(downFile('20261203001802_f3_tarifa_do_provedor.sql'));
    if (!check) throw new Error('down da 001802 sem o CHECK de origem');
    return [...check[1]!.matchAll(/'([a-z_]+)'::text/gu)].map((match) => match[1]!);
  })();

  it('o down da 001802 recria o CHECK de origem sem cobranca (lista lida do arquivo)', () => {
    expect(ORIGINS_ACCEPTED_BY_001802_DOWN).toContain('manual');
    expect(ORIGINS_ACCEPTED_BY_001802_DOWN).toContain('agente');
    expect(ORIGINS_ACCEPTED_BY_001802_DOWN).not.toContain('cobranca');
  });

  /** Tira, nesta transação, todo dado que faria os downs até `name` recusarem (o ROLLBACK devolve tudo). */
  async function neutralize(): Promise<void> {
    await asOwner('fin_charges', () => admin.query('UPDATE public.fin_charges SET viewed_at = NULL WHERE viewed_at IS NOT NULL'));
    await asOwner('company_settings', () => admin.query("UPDATE public.company_settings SET menu_pinned = '{}' WHERE pg_catalog.cardinality(menu_pinned) > 0"));
    await asOwner('fin_statement_pdf_lines', () => admin.query('DELETE FROM public.fin_statement_pdf_lines'));
    await asOwner('fin_statement_pdf_batches', () => admin.query('DELETE FROM public.fin_statement_pdf_batches'));
    await asOwner('fin_statement_imports', () => admin.query("UPDATE public.fin_statement_imports SET source = 'csv' WHERE source = 'pdf'"));
    // 'cobranca' e qualquer origem mais nova que o CHECK recriado pelo down da 001802 recusaria (FIX-CI-O12).
    await asOwner('fin_documents', () => admin.query("UPDATE public.fin_documents SET origin = 'manual' WHERE origin <> ALL ($1::text[])", [ORIGINS_ACCEPTED_BY_001802_DOWN]));
  }

  /** Grava a linha como dono, sem FK nem guarda (só nesta transação). */
  async function insertBare(table: string, columns: Record<string, string>): Promise<void> {
    const { rows } = await admin.query<{ conname: string }>("SELECT conname FROM pg_catalog.pg_constraint WHERE conrelid = $1::regclass AND contype = 'f'", [`public.${table}`]);
    for (const row of rows) await admin.query(`ALTER TABLE public.${table} DROP CONSTRAINT ${JSON.stringify(row.conname)}`);
    await asOwner(table, () => admin.query(`INSERT INTO public.${table} (${Object.keys(columns).join(', ')}) VALUES (${Object.values(columns).join(', ')})`));
  }

  const SEEDS: Record<string, { table: string; columns: Record<string, string>; message: string }> = {
    '20261203001802_f3_tarifa_do_provedor.sql': { table: 'fin_documents', message: 'DZ23_F3_TARIFA_DOWN_HAS_ROWS',
      columns: { tenant_id: "'fix11-t'", company_id: "'fix11-c'", direction: "'pagar'", description: "'Tarifa'", competence_date: "'2026-12-01'", origin: "'cobranca'",
        origin_ref: "'parceiro_asaas:pay_fix11'", total_cents: '199', installments_count: '1', owner_id: "'sistema:cobranca'", created_by: "'sistema:cobranca'" } },
    '20261203001803_f3_pdf_extratos_conferencia.sql': { table: 'fin_statement_imports', message: 'DZ23_F3_PDF_DOWN_HAS_ROWS:fin_statement_imports.pdf',
      columns: { tenant_id: "'fix11-t'", company_id: "'fix11-c'", bank_account_id: 'gen_random_uuid()', source: "'pdf'", file_name: "'extrato.pdf'", file_sha256: `'${'a'.repeat(64)}'`,
        period_from: "'2026-12-01'", period_to: "'2026-12-01'", total_lines: '1', new_lines: '1', duplicate_lines: '0', created_by: "'fix11'" } },
    '20261203001804_f3_fix10_import_unico_e_menu_fixado.sql': { table: 'company_settings', message: 'DZ23_F3_FIX10_DOWN_HAS_ROWS:company_settings.menu_pinned',
      columns: { id: 'gen_random_uuid()', tenant_id: "'fix11-t'", company_id: "'fix11-menu'", menu_pinned: "ARRAY['bancos']" } },
    '20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql': { table: 'fin_charges', message: 'DZ23_F3_FIX11_DOWN_HAS_ROWS:fin_charges.viewed_at',
      columns: { id: 'gen_random_uuid()', tenant_id: "'fix11-t'", company_id: "'fix11-c'", installment_id: 'gen_random_uuid()', kind: "'pix'", provider: "'pix_bcb'",
        amount_cents: '1000', description: "'Cobrança'", terms: "'{}'::jsonb", payer: `'{"name":"Cliente"}'::jsonb`, public_token_hash: `'${'b'.repeat(64)}'`,
        idempotency_key: "'fix11-viewed'", created_by: "'fix11'", viewed_at: 'pg_catalog.now()' } },
  };

  it.each([
    ['20261203001802_f3_tarifa_do_provedor.sql', 'fee_key'],
    ['20261203001803_f3_pdf_extratos_conferencia.sql', 'pdf_batches'],
    ['20261203001804_f3_fix10_import_unico_e_menu_fixado.sql', 'menu_pinned'],
    ['20261203001805_f3_fix11_menu_por_item_e_cobranca_vista.sql', 'viewed_at'],
  ])('%s SEM dado, dentro de BEGIN: o down FUNCIONA (conferido e desfeito com ROLLBACK)', async (name, key) => {
    await admin.query('BEGIN');
    try {
      await neutralize();
      // Ordem inversa: o down de uma migração mais nova vai antes.
      for (const newer of NEWER[name]!) await admin.query(downFile(newer));
      await admin.query(downFile(name));
      expect((await catalog())[key]).toBe(false);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect((await catalog())[key]).toBe(true);
  });

  it.each(Object.keys(SEEDS))('%s COM dado, dentro de BEGIN: o down RECUSA com o código exato e nada muda', async (name) => {
    const seed = SEEDS[name]!;
    const before = await catalog();
    await admin.query('BEGIN');
    try {
      await neutralize();
      for (const newer of NEWER[name]!) await admin.query(downFile(newer));
      await insertBare(seed.table, seed.columns);
      await admin.query('SAVEPOINT antes_do_down');
      const error = await admin.query(downFile(name)).then(() => null, (caught: Error) => caught);
      expect(error?.message).toBe(seed.message);
    } finally {
      await admin.query('ROLLBACK');
    }
    expect(await catalog()).toEqual(before);
  });

  it('down da 001804 com empresa que fixou item no menu → recusa (HAS_ROWS) e nada muda', async () => {
    await admin.query('BEGIN');
    try {
      const { rows } = await admin.query('SELECT id FROM public.company_settings WHERE deleted_at IS NULL LIMIT 1');
      if (rows.length === 0) {
        await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, menu_pinned) VALUES (gen_random_uuid(), 'fix10-t', 'fix10-c', ARRAY['bancos'])`);
      } else {
        await admin.query(`UPDATE public.company_settings SET menu_pinned = ARRAY['bancos'] WHERE id = $1`, [rows[0].id]);
      }
      await admin.query('SAVEPOINT antes_do_down');
      const error = await admin.query(downFile('20261203001804_f3_fix10_import_unico_e_menu_fixado.sql')).then(() => null, (caught: Error) => caught);
      expect(error?.message).toContain('DZ23_F3_FIX10_DOWN_HAS_ROWS:company_settings.menu_pinned');
      await admin.query('ROLLBACK TO SAVEPOINT antes_do_down');
      expect((await catalog()).menu_pinned).toBe(true);
    } finally {
      await admin.query('ROLLBACK');
    }
  });

  it('menu_pinned: o banco recusa formato errado (mais de 25, maiúscula, vazio, nulo)', async () => {
    for (const bad of ["ARRAY['Bancos']", "ARRAY['']", 'ARRAY[NULL]::text[]', `ARRAY[${Array.from({ length: 26 }, (_unused, index) => `'m${index}'`).join(',')}]`]) {
      await admin.query('BEGIN');
      try {
        const error = await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, menu_pinned) VALUES (gen_random_uuid(), 'fix10-t', 'fix10-x', ${bad})`)
          .then(() => null, (caught: Error & { code?: string }) => caught);
        expect(error?.code, bad).toBe('23514');
      } finally {
        await admin.query('ROLLBACK');
      }
    }
  });

  it('import_id do rascunho do PDF: índice ÚNICO (parcial, só quando preenchido)', async () => {
    const { rows } = await admin.query(`
      SELECT i.indisunique AS unique, pg_catalog.pg_get_indexdef(i.indexrelid) AS def
        FROM pg_catalog.pg_index AS i
       WHERE i.indrelid = 'public.fin_statement_pdf_batches'::pg_catalog.regclass
         AND pg_catalog.pg_get_indexdef(i.indexrelid) LIKE '%import_id%'`);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ unique: true });
    expect(String(rows[0].def)).toMatch(/WHERE \(import_id IS NOT NULL\)/u);
  });
});

/*
 * F3-FIX11 item 6 (auditoria lote 15 — Qwen/DeepSeek): o CHECK de company_settings.menu_pinned conferia a LISTA juntada
 * por vírgula; um item com vírgula ('bancos,financeiro') passava como se fossem dois ids válidos. Agora cada elemento é
 * conferido (migração 20261203001805).
 */
describeWithDatabase('F3-FIX11: menu_pinned conferido item a item no banco', () => {
  let admin: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: migrationUrl });
    await admin.connect();
  });

  afterAll(async () => {
    await admin?.end().catch(() => undefined);
  });

  async function insertError(value: string): Promise<string | undefined> {
    await admin.query('BEGIN');
    try {
      const error = await admin.query(`INSERT INTO public.company_settings (id, tenant_id, company_id, menu_pinned) VALUES (gen_random_uuid(), 'fix11-t', 'fix11-x', ${value})`)
        .then(() => null, (caught: Error & { code?: string }) => caught);
      return error?.code;
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  it('item com vírgula, vírgula sobrando ou dois ids colados → 23514', async () => {
    for (const bad of ["ARRAY['bancos,financeiro']", "ARRAY['bancos,']", "ARRAY[',bancos']", "ARRAY['bancos', 'a,b']"]) {
      expect(await insertError(bad), bad).toBe('23514');
    }
  });

  it('lista válida continua aceita (vazia, um, vários, 25)', async () => {
    for (const good of ["'{}'::text[]", "ARRAY['bancos']", "ARRAY['bancos', 'fluxo-dre', 'contas_a_pagar']", `ARRAY[${Array.from({ length: 25 }, (_unused, index) => `'m${index}'`).join(',')}]`]) {
      expect(await insertError(good), good).toBeUndefined();
    }
  });
});
