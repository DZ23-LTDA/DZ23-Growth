import { describe, expect, it } from 'vitest';

import { centsFromDb } from '../api/src/fiscal/db-cents.js';
import { PostgresFiscalDocumentRepository } from '../api/src/fiscal/issuance/fiscal-document.repository.js';
import { PostgresFiscalReceivedRepository } from '../api/src/fiscal/received/received.repository.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';

/*
 * Auditoria Codex (lote TRADUTOR-2, achado 7): somas de centavos que o Postgres devolve como TEXTO (`sum(bigint)::text`, que é
 * `numeric` e não tem teto) não podem virar `Number()` calado — acima de 2^53 − 1 o valor perde precisão sem aviso. A
 * conversão confere o inteiro seguro e falha com o código e o campo. Dados SINTETICOS.
 */
const TENANT = '11111111-1111-4111-8111-111111111111';
const COMPANY = '22222222-2222-4222-8222-222222222222';
const scope = { tenantId: TENANT, companyId: COMPANY };
const ABOVE_SAFE = '9007199254740993';

/** Transação falsa: devolve as linhas na ordem das consultas (ambientes presentes, fornecedores, totais). */
function fakeTx(answers: unknown[][]): DatabaseTransaction {
  const queue = [...answers];
  return { execute: async () => ({ rows: queue.shift() ?? [] }) } as unknown as DatabaseTransaction;
}

const sumRow = (total: string, ibs = '0', cbs = '0') => ({ documents: 1, total_cents: total, ibs_cents: ibs, cbs_cents: cbs, unread: 0 });

describe('centavos lidos do banco (somas agregadas)', () => {
  it('texto inteiro dentro do limite vira número; nulo é zero', () => {
    expect(centsFromDb('9007199254740991', 'total')).toBe(Number.MAX_SAFE_INTEGER);
    expect(centsFromDb('-150', 'total')).toBe(-150);
    expect(centsFromDb(1234, 'total')).toBe(1234);
    expect(centsFromDb(null, 'total')).toBe(0);
  });

  it('acima do inteiro seguro, fracionado ou não numérico → erro explícito com o campo (nunca arredonda calado)', () => {
    for (const value of [ABOVE_SAFE, '12.5', 'abc', '', Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => centsFromDb(value, 'recebidas.total')).toThrow(expect.objectContaining({ code: 'FISCAL_AMOUNT_OUT_OF_RANGE', field: 'recebidas.total' }));
    }
  });

  it('totais por fornecedor das recebidas: soma acima do limite é recusada (antes virava Number impreciso)', async () => {
    const repository = new PostgresFiscalReceivedRepository();
    const tx = fakeTx([
      [{ environment: 'producao' }],
      [{ ...sumRow(ABOVE_SAFE), issuer_cnpj: '12345678000195', issuer_name: 'FORNECEDOR SINTETICO' }],
      [sumRow(ABOVE_SAFE)],
    ]);
    await expect(repository.supplierTotals(tx, scope, {})).rejects.toMatchObject({ code: 'FISCAL_AMOUNT_OUT_OF_RANGE' });
  });

  it('totais por fornecedor das recebidas: IBS/CBS acima do limite também são recusados', async () => {
    const repository = new PostgresFiscalReceivedRepository();
    const tx = fakeTx([
      [{ environment: 'producao' }],
      [{ ...sumRow('100', ABOVE_SAFE, '0'), issuer_cnpj: '12345678000195', issuer_name: null }],
      [sumRow('100', ABOVE_SAFE, '0')],
    ]);
    await expect(repository.supplierTotals(tx, scope, {})).rejects.toMatchObject({ code: 'FISCAL_AMOUNT_OUT_OF_RANGE' });
  });

  it('lista de emitidas: valores por grupo acima do limite usam o mesmo erro explícito (já recusava; agora com código e campo)', async () => {
    const repository = new PostgresFiscalDocumentRepository();
    const counts = { pendentes: 0, autorizadas: 1, canceladas: 0, rejeitadas: 0, pendentes_cents: '0', autorizadas_cents: ABOVE_SAFE, canceladas_cents: '0',
      rejeitadas_cents: '0', total_cents: ABOVE_SAFE };
    const tx = fakeTx([[{ environment: 'producao', listed: 1 }], [], [counts], [{ ibs_cents: '0', cbs_cents: '0' }]]);
    await expect(repository.list(tx, scope, {})).rejects.toMatchObject({ code: 'FISCAL_AMOUNT_OUT_OF_RANGE', field: 'notas.valores' });
  });

  it('totais por fornecedor dentro do limite continuam exatos', async () => {
    const repository = new PostgresFiscalReceivedRepository();
    const tx = fakeTx([
      [{ environment: 'producao' }],
      [{ ...sumRow('9007199254740991', '10', '20'), issuer_cnpj: '12345678000195', issuer_name: null }],
      [sumRow('9007199254740991', '10', '20')],
    ]);
    const result = await repository.supplierTotals(tx, scope, {});
    expect(result.totals).toEqual({ documents: 1, totalCents: Number.MAX_SAFE_INTEGER, ibsCents: 10, cbsCents: 20, unreadDocuments: 0 });
    expect(result.items[0]).toMatchObject({ totalCents: Number.MAX_SAFE_INTEGER, ibsCents: 10, cbsCents: 20 });
  });
});
