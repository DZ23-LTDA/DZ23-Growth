import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DrizzleInboxRepository, InboxService } from '../api/src/inbox/index.js';
import { buildTestApp } from './helpers/app.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

/** Quem criou a etiqueta, no Postgres real: nasce com a pessoa, a antiga é da empresa e a volta da migração não perde etiqueta. */
const describeWithDatabase = describeWithIntegrationDatabase(['RLS_DATABASE_INTEGRATION_URL', 'RLS_MIGRATION_DATABASE_INTEGRATION_URL']);
const NAME = '20261229000770_seg_quem_criou_a_etiqueta.sql';
const script = (folder: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${folder}${NAME}`, import.meta.url), 'utf8');

describeWithDatabase('quem criou a etiqueta', () => {
  const run = randomUUID();
  const scope = { tenantId: `etiqueta-${run}`, companyId: `empresa-${run}` };
  const admin = new Client({ connectionString: process.env.RLS_MIGRATION_DATABASE_INTEGRATION_URL });
  let context: Awaited<ReturnType<typeof buildTestApp>>;
  let service: InboxService;

  const enter = () => admin.query("SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)", [scope.tenantId, scope.companyId]);
  beforeAll(async () => {
    await admin.connect();
    await enter();
    context = await buildTestApp({ DATABASE_URL: process.env.RLS_DATABASE_INTEGRATION_URL });
    service = new InboxService(new DrizzleInboxRepository(context.database));
  }, 60_000);
  afterAll(async () => {
    await admin.query('DELETE FROM public.inbox_labels WHERE tenant_id = $1', [scope.tenantId]);
    await admin.end();
    await context?.close();
  });

  it('a etiqueta nova guarda quem criou; mudar o nome não troca quem criou; a antiga fica sem ninguém', async () => {
    const label = await service.createLabel({ ...scope, actorId: 'vendedora', name: 'Minha', color: '#00aa88' });
    expect(await service.updateLabel({ ...scope, actorId: 'dona', id: label.id, name: 'Nossa' })).toMatchObject({ name: 'Nossa', createdBy: 'vendedora' });
    await admin.query("INSERT INTO public.inbox_labels (tenant_id, company_id, name) VALUES ($1, $2, 'Antiga')", [scope.tenantId, scope.companyId]);
    const labels = await service.listLabels(scope);
    expect(labels.map(({ name, createdBy }) => [name, createdBy]).sort()).toEqual([['Antiga', null], ['Nossa', 'vendedora']]);
  });

  it('a volta da migração recusa enquanto houver quem criou; sem isso, tira só a coluna e a ida a repõe, com as etiquetas no lugar', async () => {
    const names = async () => (await admin.query<{ name: string }>('SELECT name FROM public.inbox_labels WHERE tenant_id = $1 ORDER BY name', [scope.tenantId])).rows.map((row) => row.name);
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT antes');
      await expect(admin.query(script('down/'))).rejects.toThrow('DZ23_SEG_INBOX_LABEL_AUTHOR_DOWN_DATA');
      await admin.query('ROLLBACK TO SAVEPOINT antes');
      // Desfeito no fim: o banco é de todos os testes, e outro pode ter deixado etiqueta com autor.
      await admin.query('ALTER TABLE public.inbox_labels NO FORCE ROW LEVEL SECURITY');
      await admin.query('UPDATE public.inbox_labels SET created_by = NULL');
      await admin.query('ALTER TABLE public.inbox_labels FORCE ROW LEVEL SECURITY');
      await admin.query(script('down/'));
      expect(await names()).toEqual(['Antiga', 'Nossa']);
      await admin.query(script(''));
      expect((await admin.query('SELECT created_by FROM public.inbox_labels WHERE tenant_id = $1', [scope.tenantId])).rows).toEqual([{ created_by: null }, { created_by: null }]);
    } finally {
      await admin.query('ROLLBACK');
    }
    await enter();
    expect(await names()).toEqual(['Antiga', 'Nossa']);
  });
});
