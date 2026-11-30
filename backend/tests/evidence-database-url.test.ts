import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { EVIDENCE_READ_ONLY_SQL, readEvidenceDatabaseUrl } from '../scripts/evidence-database-url.js';

/*
 * F0-B7 (pendência da C4): go-live-provider-evidence e sofia-whatsapp-smoke leem várias empresas.
 * Com o DATABASE_URL do app (dz23_app, RLS forçada) viam vazio. Agora usam o migrador
 * (DATABASE_MIGRATION_URL, política irrestrita só dele) numa sessão SÓ DE LEITURA.
 */
describe('banco das evidências de go-live (F0-B7)', () => {
  it('usa DATABASE_MIGRATION_URL, mesmo com DATABASE_URL presente', () => {
    expect(readEvidenceDatabaseUrl({ DATABASE_URL: 'postgresql://dz23_app@h/db', DATABASE_MIGRATION_URL: ' postgresql://dz23_migrator@h/db ' }))
      .toEqual({ ok: true, url: 'postgresql://dz23_migrator@h/db' });
  });

  it('sem DATABASE_MIGRATION_URL recusa com código fechado (não cai no app em silêncio)', () => {
    expect(readEvidenceDatabaseUrl({ DATABASE_URL: 'postgresql://dz23_app@h/db' })).toEqual({ ok: false, code: 'DATABASE_MIGRATION_URL_REQUIRED' });
    expect(readEvidenceDatabaseUrl({ DATABASE_MIGRATION_URL: '   ' })).toEqual({ ok: false, code: 'DATABASE_MIGRATION_URL_REQUIRED' });
  });

  it('a sessão é só de leitura', () => {
    expect(EVIDENCE_READ_ONLY_SQL).toBe('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
  });

  it.each(['go-live-provider-evidence.ts', 'sofia-whatsapp-smoke.ts'])('%s usa o migrador em sessão só de leitura', (file) => {
    const source = readFileSync(new URL(`../scripts/${file}`, import.meta.url), 'utf8');
    expect(source).toContain('readEvidenceDatabaseUrl(process.env)');
    expect(source).toContain('await client.query(EVIDENCE_READ_ONLY_SQL);');
    expect(source).not.toMatch(/process\.env\.DATABASE_URL/u);
  });
});
