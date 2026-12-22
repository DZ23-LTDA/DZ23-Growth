import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it, vi } from 'vitest';

import { PostgresReceivedDocumentReader } from '../api/src/purchases/xml-entry/index.js';
import { newKey } from './helpers/purchase-fixtures.js';
import { STOCKKEEPER } from './helpers/purchase-receipt-fixtures.js';
import { P, xmlEntryFixture } from './helpers/purchase-xml-entry-fixtures.js';

import type { SQL } from 'drizzle-orm';
import type { DatabaseTransaction } from '../api/src/database/connection/client.js';

/*
 * FIX-F6-W3 (auditoria da onda 3, Qwen C [BAIXO]): o perfil fiscal que decide o crédito do custo de aquisição (FIX-PEND-78)
 * é o vigente na data de emissão da nota; nota SEM emissão gravada usa "hoje". Esse "hoje" vinha do relógio do banco
 * (`pg_catalog.now()`) e não do relógio injetado do serviço (ADR-0002: "hoje" vem do relógio injetado). Agora a leitura
 * recebe o instante do relógio do serviço (`at`) e o SQL usa esse parâmetro. Dados SINTETICOS.
 */
const TENANT = 'a0000000-0000-4000-8000-000000000001';
const COMPANY = 'a0000000-0000-4000-8000-000000000002';
const DOC = 'e0000000-0000-4000-8000-0000000000f3';
const AT = '2027-01-01T02:30:00.000Z';
const dialect = new PgDialect();

function capturingTx(): { tx: DatabaseTransaction; statements: Array<{ sql: string; params: unknown[] }> } {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const tx = {
    async execute(statement: SQL) {
      const compiled = dialect.sqlToQuery(statement);
      statements.push({ sql: compiled.sql, params: compiled.params });
      return { rows: [] };
    },
  } as unknown as DatabaseTransaction;
  return { tx, statements };
}

describe('FIX-F6-W3: "hoje" da vigência do perfil fiscal vem do relógio injetado', () => {
  it('a leitura da nota usa o instante recebido (`at`) no lugar da emissão ausente, nunca o relógio do banco', async () => {
    const { tx, statements } = capturingTx();
    await new PostgresReceivedDocumentReader().read(tx, { tenantId: TENANT, companyId: COMPANY }, DOC, { at: AT });
    expect(statements).toHaveLength(1);
    expect(statements[0]!.sql).not.toMatch(/now\(\)/u);
    expect(statements[0]!.params).toContain(AT);
  });

  it('a prévia e a confirmação da entrada por XML passam o relógio do serviço para a leitura da nota', async () => {
    const f = xmlEntryFixture();
    const xml = Buffer.from(`<?xml version="1.0"?><nfeProc/>`, 'utf8');
    f.addDocument(DOC, '35261211222333000181550010000000781000000781', new Uint8Array(xml));
    const read = vi.spyOn(f.documents, 'read');
    const who = f.ctx('estoquista-1', STOCKKEEPER);
    await f.xmlEntries.preview(who, { receivedDocumentId: DOC, locationId: P.location }).catch(() => undefined);
    await f.xmlEntries.confirm(who, { receivedDocumentId: DOC, locationId: P.location, previewHash: 'x'.repeat(64), idempotencyKey: newKey('xml') }).catch(() => undefined);
    expect(read).toHaveBeenCalled();
    const expected = f.now().toISOString();
    for (const call of read.mock.calls) expect(call[3]).toMatchObject({ at: expected });
  });
});
