import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/*
 * F2-FIX9 (onda 4, achados ALTOS das migrações): os downs do funil (20261202001300) e das importações
 * (20261202001400) rodados de verdade no Postgres, como dz23_migrator, SEMPRE numa transação desfeita
 * no fim (ROLLBACK): nada fica alterado no banco descartável.
 *
 *   - sem dados: down → up passa e as tabelas voltam (o down é reversível);
 *   - funil padrão intocado (o que a primeira leitura cria sozinho) sai junto, sem recusa;
 *   - funil criado pela empresa, funil padrão renomeado, etapa nova ou alterada → DZ23_CRM_NOT_EMPTY
 *     e nada muda (antes o down apagava a configuração sem guarda);
 *   - a coluna sales_documents.opportunity_id é da C2: o down do funil tira só a FK e o índice dele;
 *   - importações: com lote → DZ23_DATA_IMPORTS_NOT_EMPTY; import_batch_id de parties/catalog_items
 *     é da B1/B2 e fica.
 */
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8');
const FUNIL = '20261202001300_f2_funil.sql';
const IMPORTACOES = '20261202001400_f2_importacoes.sql';

const tenantId = `tenant-fix9-${randomUUID()}`;
const companyId = `empresa-fix9-${randomUUID()}`;

type PgError = { message?: string };

describeWithDatabase('F2-FIX9: downs do funil e das importações (transação desfeita)', () => {
  const admin = new Client({ connectionString: migrationUrl });

  beforeAll(async () => {
    await admin.connect();
  });

  afterAll(async () => {
    await admin.query('ROLLBACK').catch(() => undefined);
    await admin.end();
  });

  /** Roda `work` numa transação que SEMPRE termina em ROLLBACK. */
  async function inRolledBackTransaction(work: () => Promise<void>): Promise<void> {
    await admin.query('BEGIN');
    try {
      await work();
    } finally {
      await admin.query('ROLLBACK');
    }
  }

  /** Executa o down num savepoint; devolve a mensagem do erro (ou null) e desfaz só o savepoint se falhou. */
  async function tryDown(file: string): Promise<string | null> {
    await admin.query('SAVEPOINT fix9_down');
    try {
      await admin.query(read(`down/${file}`));
      await admin.query('RELEASE SAVEPOINT fix9_down');
      return null;
    } catch (error) {
      await admin.query('ROLLBACK TO SAVEPOINT fix9_down');
      return (error as PgError).message ?? String(error);
    }
  }

  async function exists(regclass: string): Promise<boolean> {
    const { rows } = await admin.query<{ found: boolean }>('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS found', [regclass]);
    return rows[0]!.found;
  }

  async function constraintExists(name: string): Promise<boolean> {
    const { rows } = await admin.query<{ found: boolean }>('SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = $1) AS found', [name]);
    return rows[0]!.found;
  }

  async function columnExists(table: string, column: string): Promise<boolean> {
    const { rows } = await admin.query<{ found: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2) AS found`,
      [table, column],
    );
    return rows[0]!.found;
  }

  /**
   * Downs rodam na ordem inversa: antes do down do funil, os das fases seguintes que apontam para ele já saíram.
   * Aqui (transação desfeita) só tira a FK da agenda da F5 (correção O8, appointments.crm_opportunity_id), como o
   * down da 20261213000400_f5_agenda faria ao apagar a tabela.
   */
  async function detachLaterPhases(): Promise<void> {
    await admin.query('ALTER TABLE IF EXISTS public.appointments DROP CONSTRAINT IF EXISTS appointments_crm_opportunity_fkey');
  }

  /** Dentro da transação desfeita: zera o funil (outras suítes podem ter deixado dados no banco). */
  async function emptyCrm(): Promise<void> {
    await detachLaterPhases();
    await admin.query('ALTER TABLE public.crm_stage_history DISABLE TRIGGER trg_crm_stage_history_append_only');
    await admin.query('DELETE FROM public.crm_stage_history');
    await admin.query('ALTER TABLE public.crm_stage_history ENABLE TRIGGER trg_crm_stage_history_append_only');
    const linked = await admin.query('SELECT 1 FROM public.sales_documents WHERE opportunity_id IS NOT NULL LIMIT 1');
    if (linked.rows.length > 0) {
      await admin.query('ALTER TABLE public.sales_documents DISABLE TRIGGER USER');
      await admin.query('UPDATE public.sales_documents SET opportunity_id = NULL WHERE opportunity_id IS NOT NULL');
      await admin.query('ALTER TABLE public.sales_documents ENABLE TRIGGER USER');
    }
    await admin.query('UPDATE public.crm_opportunities SET quote_id = NULL WHERE quote_id IS NOT NULL');
    await admin.query('DELETE FROM public.crm_opportunities');
    await admin.query('DELETE FROM public.crm_stages');
    await admin.query('DELETE FROM public.crm_pipelines');
  }

  async function emptyImports(): Promise<void> {
    await admin.query('DELETE FROM public.data_import_rows');
    await admin.query('DELETE FROM public.data_import_batches');
  }

  /** Funil padrão como a primeira leitura cria: funil e etapas na mesma transação (mesmo now()). */
  async function seedUntouchedDefault(at = '2026-12-01T12:00:00Z'): Promise<string> {
    const pipeline = randomUUID();
    await admin.query(
      `INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default, position, created_at, updated_at, created_by, updated_by)
       VALUES ($1, $2, $3, 'Funil de vendas', true, 0, $4, $4, 'user-fix9', 'user-fix9')`,
      [pipeline, tenantId, companyId, at],
    );
    for (const [position, name, kind, probability] of [[0, 'Novo', 'aberta', 1000], [1, 'Ganho', 'ganha', 10000], [2, 'Perdido', 'perdida', 0]] as const) {
      await admin.query(
        `INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, probability_bp, kind, created_at, updated_at, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, 'user-fix9', 'user-fix9')`,
        [randomUUID(), tenantId, companyId, pipeline, name, position, probability, kind, at],
      );
    }
    return pipeline;
  }

  it('funil sem dados: down → up passa; FK e índice da venda saem e voltam; a coluna opportunity_id (C2) fica', async () => {
    await inRolledBackTransaction(async () => {
      await emptyCrm();
      expect(await tryDown(FUNIL)).toBeNull();
      expect(await exists('public.crm_pipelines')).toBe(false);
      expect(await exists('public.crm_opportunities')).toBe(false);
      expect(await constraintExists('sales_documents_opportunity_fkey')).toBe(false);
      expect(await exists('public.idx_sales_documents_opportunity')).toBe(false);
      expect(await columnExists('sales_documents', 'opportunity_id')).toBe(true);
      await admin.query(read(FUNIL));
      expect(await exists('public.crm_pipelines')).toBe(true);
      expect(await exists('public.crm_stage_history')).toBe(true);
      expect(await constraintExists('sales_documents_opportunity_fkey')).toBe(true);
    });
    expect(await exists('public.crm_pipelines')).toBe(true);
  });

  it('funil padrão intocado (criado sozinho na primeira leitura) sai junto no down, sem recusa', async () => {
    await inRolledBackTransaction(async () => {
      await emptyCrm();
      await seedUntouchedDefault();
      expect(await tryDown(FUNIL)).toBeNull();
      expect(await exists('public.crm_stages')).toBe(false);
    });
  });

  it('funil criado pela empresa, padrão renomeado, etapa nova ou alterada → DZ23_CRM_NOT_EMPTY e nada muda', async () => {
    const cases: Array<{ label: string; table: string; arrange: (pipeline: string) => Promise<void> }> = [
      {
        label: 'funil criado pela empresa', table: 'crm_pipelines',
        arrange: async () => {
          await admin.query(
            `INSERT INTO public.crm_pipelines (id, tenant_id, company_id, name, is_default, position, created_by, updated_by)
             VALUES ($1, $2, $3, 'Funil de revenda', false, 1, 'user-fix9', 'user-fix9')`,
            [randomUUID(), tenantId, companyId],
          );
        },
      },
      {
        label: 'funil padrão renomeado', table: 'crm_pipelines',
        arrange: async (pipeline) => {
          await admin.query(`UPDATE public.crm_pipelines SET name = 'Meu funil', updated_at = created_at + interval '1 day' WHERE id = $1`, [pipeline]);
        },
      },
      {
        label: 'funil padrão excluído', table: 'crm_pipelines',
        arrange: async (pipeline) => {
          await admin.query(`UPDATE public.crm_pipelines SET deleted_at = pg_catalog.now() WHERE id = $1`, [pipeline]);
        },
      },
      {
        label: 'etapa nova no funil padrão', table: 'crm_stages',
        arrange: async (pipeline) => {
          await admin.query(
            `INSERT INTO public.crm_stages (id, tenant_id, company_id, pipeline_id, name, position, probability_bp, kind, created_at, updated_at, created_by, updated_by)
             VALUES ($1, $2, $3, $4, 'Proposta', 3, 5000, 'aberta', '2026-12-05T12:00:00Z', '2026-12-05T12:00:00Z', 'user-fix9', 'user-fix9')`,
            [randomUUID(), tenantId, companyId, pipeline],
          );
        },
      },
      {
        label: 'etapa padrão renomeada', table: 'crm_stages',
        arrange: async (pipeline) => {
          await admin.query(`UPDATE public.crm_stages SET name = 'Contato', updated_at = created_at + interval '1 hour' WHERE pipeline_id = $1 AND position = 0`, [pipeline]);
        },
      },
    ];
    for (const entry of cases) {
      await inRolledBackTransaction(async () => {
        await emptyCrm();
        const pipeline = await seedUntouchedDefault();
        await entry.arrange(pipeline);
        const error = await tryDown(FUNIL);
        expect(error, entry.label).toContain(`DZ23_CRM_NOT_EMPTY:${entry.table}`);
        // Nada mudou: tabelas, FK e dados seguem lá.
        expect(await exists('public.crm_pipelines'), entry.label).toBe(true);
        expect(await constraintExists('sales_documents_opportunity_fkey'), entry.label).toBe(true);
        const { rows } = await admin.query<{ total: string }>('SELECT count(*)::text AS total FROM public.crm_stages WHERE pipeline_id = $1', [pipeline]);
        expect(Number(rows[0]!.total), entry.label).toBeGreaterThanOrEqual(3);
      });
    }
  });

  it('importações sem lote: down → up passa; import_batch_id (B1/B2) fica em parties e catalog_items', async () => {
    await inRolledBackTransaction(async () => {
      await emptyImports();
      expect(await tryDown(IMPORTACOES)).toBeNull();
      expect(await exists('public.data_import_batches')).toBe(false);
      expect(await exists('public.data_import_rows')).toBe(false);
      expect(await columnExists('parties', 'import_batch_id')).toBe(true);
      expect(await columnExists('catalog_items', 'import_batch_id')).toBe(true);
      await admin.query(read(IMPORTACOES));
      expect(await exists('public.data_import_batches')).toBe(true);
      expect(await exists('public.data_import_rows')).toBe(true);
    });
    expect(await exists('public.data_import_batches')).toBe(true);
  });

  it('importações com lote → DZ23_DATA_IMPORTS_NOT_EMPTY e nada muda', async () => {
    await inRolledBackTransaction(async () => {
      await emptyImports();
      const batch = randomUUID();
      await admin.query(
        `INSERT INTO public.data_import_batches (id, tenant_id, company_id, target, source, file_name, file_sha256, created_by)
         VALUES ($1, $2, $3, 'clientes', 'planilha', 'clientes.csv', $4, 'user-fix9')`,
        [batch, tenantId, companyId, 'a'.repeat(64)],
      );
      expect(await tryDown(IMPORTACOES)).toContain('DZ23_DATA_IMPORTS_NOT_EMPTY');
      expect(await exists('public.data_import_batches')).toBe(true);
      const { rows } = await admin.query('SELECT id FROM public.data_import_batches WHERE id = $1', [batch]);
      expect(rows).toHaveLength(1);
    });
  });
});
