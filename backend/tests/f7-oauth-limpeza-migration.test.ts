import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { createOAuthCleanupJob } from '../api/src/oauth-server/oauth-cleanup.job.js';

/* F7-B3 (R-F7-24), estático e rotina: 20270101000450_f7_oauth_limpeza.sql. No banco: f7-identidade-delegada.integration.test.ts. */
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, scripts), 'utf8').replace(/\r\n/gu, '\n');

describe('F7-B3: limpeza de códigos e tokens', () => {
  it('bloco padrão na up e no down', () => {
    for (const sql of [read('20270101000450_f7_oauth_limpeza.sql'), read('down/20270101000450_f7_oauth_limpeza.sql')]) {
      expect(sql).toContain("SET LOCAL lock_timeout = '5s';");
      expect(sql).toContain("SELECT pg_catalog.set_config('search_path', '', true);");
      expect(sql).toContain("RAISE EXCEPTION 'DZ23_F7_OAUTH_LIMPEZA_MIGRATION_ROLE:%'");
      expect(sql.trimEnd().endsWith('SET LOCAL search_path TO DEFAULT;')).toBe(true);
    }
  });

  it('só apaga código e token; os prazos ficam no banco, e quem chama não os encurta', () => {
    const up = read('20270101000450_f7_oauth_limpeza.sql');
    expect([...up.matchAll(/DELETE FROM public\.(\w+)/gu)].map((match) => match[1])).toEqual(['oauth_codes', 'oauth_tokens']);
    expect(up).toContain('oauth_purge_expired(p_tenant_id text, p_company_id text, p_limit integer)');
    expect(up).toContain("'1 day'::interval");
    expect(up).toContain("'90 days'::interval");
    expect(up).not.toMatch(/GRANT[^;]*DELETE/u);
  });

  const context = (checkpoint = async () => undefined) => ({ scope: { tenantId: 't', companyId: 'c' }, checkpoint, database: {}, logger: {} }) as never;

  it('uma vez por dia; repete lotes até acabar, renovando a vez entre eles', async () => {
    const purge = vi.fn(async () => ({ codes: 1, tokens: 2 })).mockResolvedValueOnce({ codes: 1000, tokens: 3 }).mockResolvedValueOnce({ codes: 0, tokens: 1000 });
    const checkpoint = vi.fn(async () => undefined);
    const job = createOAuthCleanupJob(purge);
    expect(job).toMatchObject({ name: 'limpeza-oauth', oncePerBusinessDay: true });
    await expect(job.run(context(checkpoint))).resolves.toEqual({ processed: 2006, failed: 0 });
    expect(purge).toHaveBeenCalledTimes(3);
    expect(checkpoint).toHaveBeenCalledTimes(3);
  });

  it('não vira laço sem fim: para no teto de lotes', async () => {
    const purge = vi.fn(async () => ({ codes: 1000, tokens: 1000 }));
    await createOAuthCleanupJob(purge).run(context());
    expect(purge).toHaveBeenCalledTimes(50);
  });
});
