import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  InMemoryStatementsRepository,
  StatementError,
  StatementImportService,
  statementDedupeKeys,
  STATEMENT_LIMITS,
} from '../api/src/banking/statements/index.js';
import { deterministicUuid } from '../shared/src/deterministic-id.js';

import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { StatementActor, StatementBankAccount } from '../api/src/banking/statements/index.js';
import type { ParsedStatementLine } from '../shared/src/ofx.js';

/*
 * F3-D1: importação de extrato sem duplicar (serviço + repositório em memória, mesmo contrato do
 * Postgres em statements.integration.test.ts). Risco 1 do plano ("baixa em dobro"): o mesmo OFX
 * importado duas vezes não cria linha nova; o mesmo período com uma linha a mais cria só 1.
 */
const fixture = (name: string) => readFileSync(new URL(`./fixtures/ofx/${name}`, import.meta.url));
const scope = { tenantId: 'tenant-d1', companyId: 'company-a' };
const otherScope = { tenantId: 'tenant-d1', companyId: 'company-b' };
const ACCOUNT = '11111111-1111-4111-8111-111111111111';
const INACTIVE = '22222222-2222-4222-8222-222222222222';
const OTHER_COMPANY_ACCOUNT = '33333333-3333-4333-8333-333333333333';

function setup(options: { audit?: (event: AuditEvent) => Promise<void>; onNew?: (ids: readonly string[]) => void } = {}) {
  const accounts: Array<StatementBankAccount & { scope: typeof scope }> = [
    { scope, id: ACCOUNT, bankCode: '001', branch: '1234-5', accountNumber: '98765-4', active: true },
    { scope, id: INACTIVE, bankCode: null, branch: null, accountNumber: null, active: false },
    { scope: otherScope, id: OTHER_COMPANY_ACCOUNT, bankCode: '001', branch: null, accountNumber: null, active: true },
  ];
  const repository = new InMemoryStatementsRepository({ accounts });
  const events: AuditEvent[] = [];
  const hookCalls: string[][] = [];
  const service = new StatementImportService(repository, {
    onNewTransactions: async (_tx, _scope, ids) => {
      hookCalls.push([...ids]);
      options.onNew?.(ids);
    },
  });
  const actor: StatementActor = {
    actorId: 'user-financeiro',
    audit: async (event) => {
      if (options.audit) await options.audit(event);
      events.push(event);
    },
  };
  const importFile = (input: Parameters<typeof service.importFile>[3], on = scope) =>
    repository.transaction(on, (tx) => service.importFile(tx, actor, on, input));
  return { repository, service, events, hookCalls, actor, importFile };
}

async function errorOf(promise: Promise<unknown>): Promise<StatementError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof StatementError) return error;
    throw error;
  }
  throw new Error('esperava StatementError');
}

const ofx = (name: string) => ({ bankAccountId: ACCOUNT, fileName: name, content: fixture(name), format: 'ofx' as const });

describe('F3-D1: StatementImportService', () => {
  it('importa o OFX: linhas com id por HKDF, período, saldo do extrato e auditoria sem as descrições', async () => {
    const { importFile, repository, events, hookCalls } = setup();
    const result = await importFile(ofx('sgml-1x-cp1252.ofx'));
    expect(result).toMatchObject({ totalLines: 3, newLines: 3, duplicateLines: 0, reused: false, accountMismatch: false, skippedZeroLines: 0 });
    const sha = createHash('sha256').update(fixture('sgml-1x-cp1252.ofx')).digest('hex');
    expect(result.importId).toBe(deterministicUuid('dz23:f3:statement-import:v1', [scope.tenantId, scope.companyId, ACCOUNT, sha]));

    const imports = await repository.transaction(scope, (tx) => repository.listImports(tx, scope, ACCOUNT, { page: 1, pageSize: 50 }));
    expect(imports.items).toEqual([expect.objectContaining({
      id: result.importId, bankAccountId: ACCOUNT, source: 'ofx', fileName: 'sgml-1x-cp1252.ofx', fileSha256: sha,
      periodFrom: '2026-12-01', periodTo: '2026-12-04', totalLines: 3, newLines: 3, duplicateLines: 0,
      statementBalanceCents: 1_026_544, statementBalanceOn: '2026-12-04', createdBy: 'user-financeiro',
    })]);

    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(3);
    const tariff = lines.items.find((line) => line.fitid === 'D1-0001')!;
    expect(tariff).toMatchObject({ bankAccountId: ACCOUNT, importId: result.importId, postedOn: '2026-12-01', amountCents: -123_456, status: 'pendente', description: 'Pagto TARIFA PACOTE SERVIÇOS – AÇÃO JOSÉ' });
    expect(tariff.id).toBe(deterministicUuid('dz23:f3:bank-transaction:v1', [scope.tenantId, scope.companyId, ACCOUNT, tariff.dedupeKey]));
    expect(hookCalls).toHaveLength(1);
    expect([...hookCalls[0]!].sort()).toEqual(lines.items.map((line) => line.id).sort());

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'bank.statement_imported', resource: 'reconciliation', recordId: result.importId, scope });
    expect(JSON.stringify(events[0])).not.toMatch(/TARIFA|Fictício|fornecedor/u);
  });

  it('o mesmo arquivo duas vezes → reused: true, nada novo, sem nova auditoria nem gancho', async () => {
    const { importFile, repository, events, hookCalls } = setup();
    const first = await importFile(ofx('sgml-1x-cp1252.ofx'));
    const second = await importFile({ ...ofx('sgml-1x-cp1252.ofx'), fileName: 'outro-nome.ofx' });
    expect(second).toMatchObject({ importId: first.importId, reused: true, totalLines: 3, newLines: 0, duplicateLines: 3 });
    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(3);
    expect(events).toHaveLength(1);
    expect(hookCalls).toHaveLength(1);
  });

  it('mesmo período com uma linha a mais → só 1 nova (as outras são repetidas)', async () => {
    const { importFile, repository, hookCalls } = setup();
    await importFile(ofx('sgml-1x-cp1252.ofx'));
    const extra = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('</BANKTRANLIST>',
      '<STMTTRN>\n<TRNTYPE>DEBIT\n<DTPOSTED>20261204\n<TRNAMT>-5,00\n<FITID>D1-0004\n<MEMO>Tarifa extra\n</STMTTRN>\n</BANKTRANLIST>');
    const result = await importFile({ ...ofx('sgml-1x-cp1252.ofx'), content: Buffer.from(extra, 'latin1') });
    expect(result).toMatchObject({ reused: false, totalLines: 4, newLines: 1, duplicateLines: 3 });
    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(4);
    expect(lines.items.find((line) => line.fitid === 'D1-0004')).toMatchObject({ importId: result.importId, amountCents: -500 });
    expect(hookCalls[1]).toHaveLength(1);
  });

  it('duas linhas idênticas no mesmo dia sem FITID → 2 linhas (ordem no arquivo); reimportar não cria a 3ª', async () => {
    const { importFile } = setup();
    const first = await importFile(ofx('duplicadas-mesmo-dia.ofx'));
    expect(first).toMatchObject({ totalLines: 2, newLines: 2, duplicateLines: 0 });
    const again = await importFile({ ...ofx('duplicadas-mesmo-dia.ofx'), content: Buffer.from(`${fixture('duplicadas-mesmo-dia.ofx').toString('utf8')}\n`) });
    expect(again).toMatchObject({ reused: false, totalLines: 2, newLines: 0, duplicateLines: 2 });
  });

  it('chave de repetição: FITID com o valor; sem FITID, sha256(data|valor|descrição normalizada|n)', () => {
    const base: ParsedStatementLine = { postedOn: '2026-12-01', amountCents: -1_000, description: '  Tarifa   AVULSA ', fitid: null, counterpartyName: null, counterpartyDocument: null, checkNumber: null };
    const keys = statementDedupeKeys([base, { ...base, description: 'tarifa avulsa' }, { ...base, fitid: 'F-1' }, { ...base, fitid: 'F-1', amountCents: -2_000 }, { ...base, fitid: 'F-1' }]);
    const hash = (n: number) => `hash:${createHash('sha256').update(`2026-12-01|-1000|tarifa avulsa|${n}`).digest('hex')}`;
    expect(keys).toEqual([hash(1), hash(2), 'fitid:F-1|-1000', 'fitid:F-1|-2000', 'fitid:F-1|-1000|2']);
  });

  it('FITID repetido no mesmo arquivo para lançamentos diferentes não some com nenhum (parecido com banco)', async () => {
    const { importFile } = setup();
    const result = await importFile({ ...ofx('itau-like.ofx') });
    expect(result).toMatchObject({ totalLines: 3, newLines: 3 });
    expect(await importFile({ ...ofx('itau-like.ofx') })).toMatchObject({ reused: true, newLines: 0 });
  });

  it('conta do arquivo diferente da escolhida → aviso (accountMismatch), não erro', async () => {
    const { importFile } = setup();
    const result = await importFile(ofx('xml-2x.ofx'));
    expect(result).toMatchObject({ accountMismatch: true, newLines: 2 });
    // Mesma conta com o dígito escrito de outro jeito não é diferença.
    const same = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('<ACCTID>98765-4', '<ACCTID>0000987654');
    expect(await importFile({ ...ofx('sgml-1x-cp1252.ofx'), content: Buffer.from(same, 'latin1') })).toMatchObject({ accountMismatch: false });
  });

  it('CSV com débito e crédito em colunas separadas importa; sem mapeamento → STATEMENT_CSV_MAPPING_REQUIRED', async () => {
    const { importFile } = setup();
    const content = Buffer.from('Data;Histórico;Débito;Crédito\n01/12/2026;Tarifa;12,50;\n02/12/2026;PIX recebido;;1.500,00\n', 'utf8');
    const mapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', debitColumn: 'Débito', creditColumn: 'Crédito', decimal: ',' } as const;
    const result = await importFile({ bankAccountId: ACCOUNT, fileName: 'extrato.csv', content, format: 'csv', csvMapping: mapping });
    expect(result).toMatchObject({ totalLines: 2, newLines: 2, accountMismatch: false });
    expect(await importFile({ bankAccountId: ACCOUNT, fileName: 'extrato.csv', content, format: 'csv', csvMapping: mapping })).toMatchObject({ reused: true });
    const error = await errorOf(importFile({ bankAccountId: ACCOUNT, fileName: 'extrato.csv', content: Buffer.from('a;b\n'), format: 'csv' }));
    expect(error).toMatchObject({ code: 'STATEMENT_CSV_MAPPING_REQUIRED', statusCode: 422 });
  });

  it('PDF → 415 STATEMENT_PDF_NOT_SUPPORTED com a próxima ação, nada gravado', async () => {
    const { importFile, repository } = setup();
    const error = await errorOf(importFile({ bankAccountId: ACCOUNT, fileName: 'extrato.ofx', content: Buffer.from('%PDF-1.7\n%âãÏÓ\n1 0 obj\n'), format: 'ofx' }));
    expect(error).toMatchObject({ code: 'STATEMENT_PDF_NOT_SUPPORTED', statusCode: 415 });
    // F3-PDF (reescrito, Plano §18.8): a mensagem antiga dizia que o PDF "chega com a leitura de documentos"; agora o
    // PDF tem importação própria com conferência, e a resposta aponta para ela (o código e o 415 continuam).
    expect(error.message).toBe('Extrato em PDF passa por conferência antes de entrar: use "Importar PDF" (as linhas lidas só entram no extrato depois que você conferir) ou envie o arquivo OFX.');
    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(0);
  });

  it('conta de outra empresa ou inexistente → 404; conta desativada → 409', async () => {
    const { importFile } = setup();
    expect(await errorOf(importFile({ ...ofx('xml-2x.ofx'), bankAccountId: OTHER_COMPANY_ACCOUNT }))).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(importFile({ ...ofx('xml-2x.ofx'), bankAccountId: 'nao-e-uuid' }))).toMatchObject({ code: 'FINANCE_BANK_ACCOUNT_NOT_FOUND', statusCode: 404 });
    expect(await errorOf(importFile({ ...ofx('xml-2x.ofx'), bankAccountId: INACTIVE }))).toMatchObject({ code: 'STATEMENT_BANK_ACCOUNT_INACTIVE', statusCode: 409 });
  });

  it('OFX quebrado → 422 OFX_INVALID com a linha; CSV quebrado → 422 CSV_INVALID com a linha', async () => {
    const { importFile } = setup();
    const broken = fixture('sgml-1x-cp1252.ofx').toString('latin1').replace('<TRNAMT>2500.00', '<TRNAMT>abc');
    const ofxError = await errorOf(importFile({ ...ofx('sgml-1x-cp1252.ofx'), content: Buffer.from(broken, 'latin1') }));
    expect(ofxError).toMatchObject({ code: 'OFX_INVALID', statusCode: 422 });
    expect(ofxError.details.line).toBeGreaterThan(1);
    const csvError = await errorOf(importFile({ bankAccountId: ACCOUNT, fileName: 'x.csv', content: Buffer.from('Data;H;V\n99/99/2026;X;1,00\n'), format: 'csv',
      csvMapping: { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'H', amountColumn: 'V', decimal: ',' } }));
    expect(csvError).toMatchObject({ code: 'CSV_INVALID', statusCode: 422, details: { line: 2 } });
  });

  it('extrato sem lançamento nem período → 422 STATEMENT_EMPTY; linha de valor zero é pulada e contada', async () => {
    const { importFile } = setup();
    const mapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'H', amountColumn: 'V', decimal: ',' } as const;
    expect(await errorOf(importFile({ bankAccountId: ACCOUNT, fileName: 'x.csv', content: Buffer.from('Data;H;V\n'), format: 'csv', csvMapping: mapping })))
      .toMatchObject({ code: 'STATEMENT_EMPTY', statusCode: 422 });
    const result = await importFile({ bankAccountId: ACCOUNT, fileName: 'x.csv', content: Buffer.from('Data;H;V\n01/12/2026;Informativo;0,00\n01/12/2026;Tarifa;-1,00\n'), format: 'csv', csvMapping: mapping });
    expect(result).toMatchObject({ totalLines: 1, newLines: 1, skippedZeroLines: 1 });
  });

  it(`mais de ${STATEMENT_LIMITS.maxLines} lançamentos → 422 STATEMENT_TOO_MANY_LINES`, async () => {
    const { importFile } = setup();
    const rows = Array.from({ length: STATEMENT_LIMITS.maxLines + 1 }, (_, index) => `01/12/2026;Linha ${index};-1,00`);
    const error = await errorOf(importFile({ bankAccountId: ACCOUNT, fileName: 'grande.csv', content: Buffer.from(`Data;H;V\n${rows.join('\n')}\n`), format: 'csv',
      csvMapping: { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'H', amountColumn: 'V', decimal: ',' } }));
    expect(error).toMatchObject({ code: 'STATEMENT_TOO_MANY_LINES', statusCode: 422 });
  });

  it('auditoria que falha desfaz a importação inteira (nada fica gravado)', async () => {
    const { importFile, repository } = setup({ audit: async () => { throw new Error('trilha fora do ar'); } });
    await expect(importFile(ofx('sgml-1x-cp1252.ofx'))).rejects.toThrow('trilha fora do ar');
    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    const imports = await repository.transaction(scope, (tx) => repository.listImports(tx, scope, ACCOUNT, { page: 1, pageSize: 50 }));
    expect(lines.total).toBe(0);
    expect(imports.total).toBe(0);
  });

  it('outra empresa não vê as linhas nem as importações da A', async () => {
    const { importFile, repository } = setup();
    await importFile(ofx('sgml-1x-cp1252.ofx'));
    const lines = await repository.transaction(otherScope, (tx) => repository.listTransactions(tx, otherScope, { bankAccountIds: 'all', page: 1, pageSize: 50 }));
    expect(lines.total).toBe(0);
    const imports = await repository.transaction(otherScope, (tx) => repository.listImports(tx, otherScope, ACCOUNT, { page: 1, pageSize: 50 }));
    expect(imports.total).toBe(0);
  });

  it('insertProviderLines (Open Finance): id do provedor como chave, repetição não duplica, gancho só com as novas', async () => {
    const { repository, service, hookCalls } = setup();
    const line = (providerTxId: string, amountCents: number) => ({
      postedOn: '2026-12-05', amountCents, description: 'PIX recebido', fitid: null, counterpartyName: 'Cliente', counterpartyDocument: null, checkNumber: null, providerTxId,
    });
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const first = await repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [line('tx-1', 1_000), line('tx-2', 2_000), line('tx-1', 1_000)] }));
    expect(first).toEqual({ inserted: 2, duplicates: 1, probableDuplicates: 0 });
    const second = await repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [line('tx-2', 2_000), line('tx-3', -300)] }));
    expect(second).toEqual({ inserted: 1, duplicates: 1, probableDuplicates: 0 });
    const lines = await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: [ACCOUNT], page: 1, pageSize: 50 }));
    expect(lines.items.map((item) => [item.providerTxId, item.connectionId, item.importId, item.dedupeKey]).sort()).toEqual([
      ['tx-1', connectionId, null, 'provider:tx-1'],
      ['tx-2', connectionId, null, 'provider:tx-2'],
      ['tx-3', connectionId, null, 'provider:tx-3'],
    ]);
    expect(hookCalls.map((ids) => ids.length)).toEqual([2, 1]);
    expect(await errorOf(repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [line('', 1)] }))))
      .toMatchObject({ code: 'STATEMENT_PROVIDER_LINE_INVALID', statusCode: 422 });
  });

  /*
   * F3-D3 (achado da auditoria Codex da onda 2): a mesma transação pode chegar pelo arquivo (chave
   * fitid:/hash:) e pelo Open Finance (chave provider:). Regra:
   *   - mesma conta, mesma data, mesmo valor E o FITID do arquivo igual ao id do provedor → é a MESMA
   *     linha: a segunda não é gravada (conta como repetida);
   *   - mesma conta, data e valor, sem FITID igual → grava, marcada como provável duplicata
   *     (`duplicateOf` aponta a irmã; uma irmã por linha) para a conciliação decidir (nunca baixa as duas).
   */
  it('Open Finance depois do arquivo: FITID igual ao id do provedor → não duplica; mesma data e valor sem FITID igual → provável duplicata', async () => {
    const { repository, service, importFile } = setup();
    const ofxText = (rows: Array<[string, string, string, string]>) => Buffer.from(['OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', 'CHARSET:1252', '',
      '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>001<ACCTID>98765-4</BANKACCTFROM><BANKTRANLIST><DTSTART>20261201<DTEND>20261210',
      ...rows.map(([date, amount, fitid, memo]) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${date}<TRNAMT>${amount}<FITID>${fitid}<MEMO>${memo}</STMTTRN>`),
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>'].join('\n'), 'latin1');
    const file = await importFile({ bankAccountId: ACCOUNT, fileName: 'x.ofx', format: 'ofx', content: ofxText([
      ['20261205', '150.00', 'of-pix-1', 'PIX RECEBIDO'],
      ['20261206', '-20.00', 'BANCO-777', 'TARIFA'],
      ['20261206', '-20.00', 'BANCO-778', 'TARIFA 2'],
    ]) });
    expect(file).toMatchObject({ newLines: 3 });
    const line = (providerTxId: string, postedOn: string, amountCents: number) => ({
      postedOn, amountCents, description: 'via Open Finance', fitid: null, counterpartyName: null, counterpartyDocument: null, checkNumber: null, providerTxId,
    });
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const result = await repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [
      line('of-pix-1', '2026-12-05', 15_000), // mesmo FITID → é a mesma linha
      line('of-tarifa-a', '2026-12-06', -2_000), // mesma data e valor, FITID diferente → provável duplicata
      line('of-tarifa-b', '2026-12-06', -2_000), // a 2ª irmã também (uma irmã por linha)
      line('of-tarifa-c', '2026-12-06', -2_000), // não sobra irmã → linha comum
      line('of-outro', '2026-12-07', 999), // sem irmã
    ] }));
    expect(result).toEqual({ inserted: 4, duplicates: 1, probableDuplicates: 2 });
    const all = (await repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: [ACCOUNT], page: 1, pageSize: 50 }))).items;
    expect(all).toHaveLength(7);
    expect(all.filter((item) => item.providerTxId === 'of-pix-1')).toHaveLength(0);
    const byId = new Map(all.map((item) => [item.id, item]));
    const marked = all.filter((item) => item.duplicateOf !== null);
    expect(marked.map((item) => item.providerTxId).sort()).toEqual(['of-tarifa-a', 'of-tarifa-b']);
    expect(new Set(marked.map((item) => item.duplicateOf)).size).toBe(2);
    for (const item of marked) expect(byId.get(item.duplicateOf!)?.fitid).toMatch(/^BANCO-77[78]$/u);
    // Repetir o lote do provedor não muda nada.
    const again = await repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [line('of-pix-1', '2026-12-05', 15_000), line('of-tarifa-a', '2026-12-06', -2_000)] }));
    expect(again).toEqual({ inserted: 0, duplicates: 2, probableDuplicates: 0 });
  });

  it('arquivo depois do Open Finance: FITID igual ao id do provedor → repetida; mesma data e valor → provável duplicata', async () => {
    const { repository, service, importFile } = setup();
    const connectionId = '44444444-4444-4444-8444-444444444444';
    const line = (providerTxId: string, postedOn: string, amountCents: number) => ({
      postedOn, amountCents, description: 'via Open Finance', fitid: null, counterpartyName: null, counterpartyDocument: null, checkNumber: null, providerTxId,
    });
    await repository.transaction(scope, (tx) => service.insertProviderLines(tx, scope, { bankAccountId: ACCOUNT, connectionId, lines: [line('ABC-1', '2026-12-01', -1_250), line('ABC-2', '2026-12-02', 150_000)] }));
    const csv = Buffer.from('Data;Histórico;Débito;Crédito;Doc\n01/12/2026;Tarifa;12,50;;x\n02/12/2026;PIX recebido;;1.500,00;y\n03/12/2026;Outra;;5,00;z\n', 'utf8');
    const mapping = { dateColumn: 'Data', dateFormat: 'DD/MM/AAAA', descriptionColumn: 'Histórico', debitColumn: 'Débito', creditColumn: 'Crédito', decimal: ',' } as const;
    const csvResult = await importFile({ bankAccountId: ACCOUNT, fileName: 'e.csv', content: csv, format: 'csv', csvMapping: mapping });
    expect(csvResult).toMatchObject({ totalLines: 3, newLines: 3, duplicateLines: 0, probableDuplicateLines: 2 });
    const ofx = Buffer.from(['OFXHEADER:100', 'DATA:OFXSGML', 'VERSION:102', '',
      '<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>BRL<BANKACCTFROM><BANKID>001<ACCTID>98765-4</BANKACCTFROM><BANKTRANLIST><DTSTART>20261201<DTEND>20261210',
      '<STMTTRN><TRNTYPE>OTHER<DTPOSTED>20261201<TRNAMT>-12.50<FITID>ABC-1<MEMO>TARIFA</STMTTRN>',
      '</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>'].join('\n'), 'latin1');
    const ofxResult = await importFile({ bankAccountId: ACCOUNT, fileName: 'y.ofx', content: ofx, format: 'ofx' });
    // A irmã do provedor (ABC-1) já foi marcada pelo CSV, mas o FITID igual continua sendo a mesma linha.
    expect(ofxResult).toMatchObject({ totalLines: 1, newLines: 0, duplicateLines: 1, probableDuplicateLines: 0 });
  });

  it('filtros da lista de lançamentos: conta, situação, período e texto (sem acento e sem maiúscula)', async () => {
    const { importFile, repository } = setup();
    await importFile(ofx('sgml-1x-cp1252.ofx'));
    const list = (filter: Partial<Parameters<typeof repository.listTransactions>[2]>) =>
      repository.transaction(scope, (tx) => repository.listTransactions(tx, scope, { bankAccountIds: 'all', page: 1, pageSize: 50, ...filter }));
    expect((await list({ q: 'servicos acao' })).items.map((item) => item.fitid)).toEqual(['D1-0001']);
    expect((await list({ from: '2026-12-02', to: '2026-12-02' })).total).toBe(2);
    expect((await list({ status: 'conciliada' })).total).toBe(0);
    expect((await list({ bankAccountIds: [] })).total).toBe(0);
    expect((await list({ pageSize: 2 })).items).toHaveLength(2);
    // Mais novo primeiro.
    expect((await list({})).items.map((item) => item.postedOn)).toEqual(['2026-12-02', '2026-12-02', '2026-12-01']);
  });
});
