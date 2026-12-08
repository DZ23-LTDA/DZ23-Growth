import { describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { InMemoryFinanceLedgerRepository, LedgerBankAccountProbe } from '../api/src/finance/ledger/index.js';
import { InMemoryFinanceSetupRepository, defaultBankAccountId } from '../api/src/finance/setup/index.js';
import { ImportService, getImportSourceTargets, inMemoryImportBackend, templateColumns, templateCsv } from '../api/src/imports/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { EffectiveAccess } from '../../shared/src/access-control.js';
import type { AuditEvent } from '../api/src/audit-trail/index.js';
import type { ImportContext } from '../api/src/imports/index.js';

/*
 * F3-C7: contas a pagar e a receber e saldos vindos de outro ERP (planilha), sem banco. O Postgres real
 * fica em finance-titles-import.integration.test.ts. Cenário do plano: planilha sintética no layout da
 * Conta Azul com 5 títulos (2 pagos) → prévia sem erro → importar → 5 títulos e 2 baixas; a mesma
 * planilha de novo → nada novo; categoria desconhecida → erro na prévia com sugestão; desfazer → títulos
 * cancelados e baixas estornadas, saldo de volta.
 */
const now = () => new Date('2026-12-03T15:00:00Z');
const scope = { tenantId: 'tenant-c7', companyId: 'empresa-c7' };
const CNPJ_CLIENTE = '11222333000181';
const CPF_FORNECEDOR = '52998224725';

const owner: EffectiveAccess = { profileId: 'dono', profileName: 'Dono', isOwner: true, grants: [], scopes: { bankAccountIds: 'all', costCenterIds: 'all' } };

function restricted(costCenterIds: string[]): EffectiveAccess {
  const all = ['view', 'create', 'edit', 'delete', 'approve'] as const;
  return {
    profileId: 'financeiro-centro', profileName: 'Financeiro de um centro', isOwner: false,
    grants: [
      { resource: 'finance_receivables', actions: [...all], ownOnly: false },
      { resource: 'finance_payables', actions: [...all], ownOnly: false },
      { resource: 'bank_accounts', actions: [...all], ownOnly: false },
      { resource: 'data_imports', actions: [...all], ownOnly: false },
    ],
    scopes: { bankAccountIds: 'all', costCenterIds },
  };
}

const csv = (lines: string[]) => Buffer.from(`${lines.join('\r\n')}\r\n`, 'utf8');

const CONTA_AZUL_HEADER = 'Data de Competência;Data de Vencimento;Data de Pagamento;Valor;Categoria;Descrição;Cliente/Fornecedor;CNPJ/CPF Cliente/Fornecedor;Centro de custo;Observações';
const CONTA_AZUL_ROWS = [
  '01/11/2026;10/11/2026;10/11/2026;1.500,00;Prestação de serviços;Consultoria de outubro;Cliente Sintético Um;;;',
  '01/11/2026;20/12/2026;;800,00;Vendas de produtos;Pedido 101;;11.222.333/0001-81;;',
  '01/11/2026;15/12/2026;;250,50;Prestação de serviços;Suporte mensal;cliente sintetico um;;;',
  '05/11/2026;12/11/2026;12/11/2026;-320,00;Aluguel;Aluguel de novembro;;529.982.247-25;;',
  '05/11/2026;30/12/2026;;-99,90;Sistemas e assinaturas;Assinatura do sistema;Fornecedor Sintético;;;Plano anual',
];

async function setup() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const financeSetup = new InMemoryFinanceSetupRepository({ now });
  const ledger = new InMemoryFinanceLedgerRepository({ setup: financeSetup, now });
  await financeSetup.provisionDefaults(scope);
  const backend = inMemoryImportBackend({ parties, catalog, finance: { ledger, setup: financeSetup, now } });
  const service = new ImportService(backend, { now: () => now().getTime() });
  const events: AuditEvent[] = [];
  const context = (access: EffectiveAccess = owner, actorId = 'user-dono'): ImportContext<unknown> => ({
    scope, actorId, access, audit: async (event) => { events.push(event); },
  });
  const cliente1 = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Sintético Um' }, 'user-dono');
  const cliente2 = await parties.create(undefined, scope, { kind: 'pj', roles: ['customer'], name: 'Cliente Sintético Dois', document: { kind: 'cnpj', value: CNPJ_CLIENTE } }, 'user-dono');
  const fornecedor = await parties.create(undefined, scope, { kind: 'pf', roles: ['supplier'], name: 'Fornecedor Sintético', document: { kind: 'cpf', value: CPF_FORNECEDOR } }, 'user-dono');
  const account = defaultBankAccountId(scope);
  const cash = async () => (await new LedgerBankAccountProbe(ledger).cashSummary(null, scope, account)).movementCents;
  const documentIds = async () => [...new Set((await ledger.listEntries(null, scope, {})).map((entry) => entry.documentId).filter((id): id is string => id !== null))];
  return { parties, ledger, financeSetup, service, events, context, account, cash, documentIds, ids: { cliente1: cliente1.id, cliente2: cliente2.id, fornecedor: fornecedor.id } };
}

async function openingBalance(fx: Awaited<ReturnType<typeof setup>>, date = '01/10/2026', amount = '1.000,00') {
  const preview = await fx.service.preview(fx.context(), { target: 'bank-opening-balances', fileName: 'saldos.csv', content: csv(['Conta;Data;Saldo', `Caixa da empresa;${date};${amount}`]) });
  return preview;
}

describe('F3-C7: modelos e origens dos destinos novos', () => {
  it('modelo DZ23 de títulos traz as 13 colunas do plano e o de saldos as 3', () => {
    expect(templateColumns('finance-titles').map((column) => column.field)).toEqual([
      'direction', 'party', 'description', 'category', 'costCenter', 'competence', 'dueDate', 'amount', 'paidAmount', 'paidOn', 'account', 'paymentMethod', 'documentNumber',
    ]);
    expect(templateCsv('finance-titles')).toContain('Direção;Pessoa;Descrição;Categoria;Centro de custo;Competência;Vencimento;Valor;Valor pago;Data do pagamento;Conta;Forma de pagamento;Documento');
    expect(templateColumns('bank-opening-balances').map((column) => column.field)).toEqual(['account', 'date', 'balance']);
  });

  it('Conta Azul, Bling e Omie têm layout de títulos; Tiny não (BLOCKED: sem modelo público)', () => {
    expect(getImportSourceTargets('conta_azul')).toContain('finance-titles');
    expect(getImportSourceTargets('bling')).toContain('finance-titles');
    expect(getImportSourceTargets('omie')).toContain('finance-titles');
    expect(getImportSourceTargets('tiny')).not.toContain('finance-titles');
  });
});

describe('F3-C7: saldos iniciais', () => {
  it('ajusta o saldo inicial e a abertura da conta sem movimento; desfazer volta o que era', async () => {
    const fx = await setup();
    const preview = await openingBalance(fx);
    expect(preview.counts).toEqual({ total: 1, valid: 1, invalid: 0, duplicates: 0 });
    const result = await fx.service.commit(fx.context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'saldos-0001', canUpdate: () => true });
    expect(result).toMatchObject({ status: 'concluida', created: 1 });
    const [account] = await fx.financeSetup.listBankAccounts(null, scope);
    expect(account).toMatchObject({ openingBalanceCents: 100_000, openingDate: '2026-10-01' });
    expect(fx.events.map((event) => event.action)).toContain('finance.bank_account.opening_import');

    const undo = await fx.service.undo(fx.context(), preview.batchId, { canRemove: () => true });
    expect(undo).toMatchObject({ removed: 1, kept: 0 });
    const [after] = await fx.financeSetup.listBankAccounts(null, scope);
    expect(after).toMatchObject({ openingBalanceCents: 0, openingDate: '2026-12-03' });
  });

  it('conta que já tem movimento ou que não existe → erro na prévia; conta repetida → duplicada', async () => {
    const fx = await setup();
    await fx.service.commit(fx.context(), (await openingBalance(fx)).batchId, { duplicateMode: 'pular', idempotencyKey: 'saldos-0002', canUpdate: () => true });
    const titles = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'ca.csv', content: csv([CONTA_AZUL_HEADER, CONTA_AZUL_ROWS[0]!]) });
    await fx.service.commit(fx.context(), titles.batchId, { duplicateMode: 'pular', idempotencyKey: 'titulos-0002', canUpdate: () => true });
    const preview = await fx.service.preview(fx.context(), { target: 'bank-opening-balances', fileName: 'saldos.csv',
      content: csv(['Conta;Data;Saldo', 'Caixa da empresa;01/09/2026;10,00', 'Banco Inexistente;01/09/2026;5,00', 'Caixa da empresa;01/09/2026;10,00']) });
    expect(preview.counts).toMatchObject({ total: 3, valid: 0, invalid: 3, duplicates: 0 });
    expect(preview.sampleErrors.join('\n')).toContain('já tem movimento');
    expect(preview.sampleErrors.join('\n')).toContain('Conta "Banco Inexistente" não encontrada');

    const fresh = await setup();
    const repeated = await fresh.service.preview(fresh.context(), { target: 'bank-opening-balances', fileName: 'saldos.csv',
      content: csv(['Conta;Data;Saldo', 'Caixa da empresa;01/09/2026;10,00', 'Caixa da empresa;01/09/2026;20,00']) });
    expect(repeated.counts).toMatchObject({ total: 2, valid: 1, duplicates: 1 });
  });
});

describe('F3-C7: títulos no layout da Conta Azul', () => {
  it('5 títulos (2 pagos) → prévia sem erro → 5 títulos e 2 baixas; mesma planilha de novo → nada novo; desfazer → cancelados, estornados, saldo de volta', async () => {
    const fx = await setup();
    await fx.service.commit(fx.context(), (await openingBalance(fx)).batchId, { duplicateMode: 'pular', idempotencyKey: 'saldos-0003', canUpdate: () => true });

    const preview = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER, ...CONTA_AZUL_ROWS]) });
    expect(preview.detectedSource).toBe('conta_azul');
    expect(preview.sampleErrors).toEqual([]);
    expect(preview.counts).toEqual({ total: 5, valid: 5, invalid: 0, duplicates: 0 });
    const rows = await fx.service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    expect(rows.items[0]!.normalized).toMatchObject({ direction: 'receber', partyId: fx.ids.cliente1, amountCents: 150_000, paidCents: 150_000, paidOn: '2026-11-10',
      competenceDate: '2026-11-01', dueDate: '2026-11-10', accountId: fx.account });
    expect(rows.items[1]!.normalized).toMatchObject({ partyId: fx.ids.cliente2 });
    expect(rows.items[3]!.normalized).toMatchObject({ direction: 'pagar', partyId: fx.ids.fornecedor, amountCents: 32_000, paidCents: 32_000 });

    const commit = await fx.service.commit(fx.context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'titulos-0003', canUpdate: () => true });
    expect(commit).toMatchObject({ status: 'concluida', created: 5, skipped: 0 });
    expect(await fx.documentIds()).toHaveLength(5);
    const created = await fx.service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
    const aggregates = await Promise.all(created.items.map((row) => fx.ledger.findDocument(null, scope, row.recordId!)));
    expect(aggregates.every((aggregate) => aggregate?.document.origin === 'importacao')).toBe(true);
    const settlements = aggregates.flatMap((aggregate) => aggregate!.settlements);
    expect(settlements).toHaveLength(2);
    expect(settlements.every((settlement) => settlement.source === 'migracao' && settlement.fineCents === 0 && settlement.interestCents === 0)).toBe(true);
    expect(await fx.cash()).toBe(150_000 - 32_000);
    expect(fx.events.filter((event) => event.action === 'finance.document.create')).toHaveLength(5);
    expect(fx.events.filter((event) => event.action === 'finance.settlement.create')).toHaveLength(2);

    // A mesma planilha de novo: tudo duplicado na prévia e nada gravado.
    const again = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER, ...CONTA_AZUL_ROWS]) });
    expect(again.counts).toEqual({ total: 5, valid: 0, invalid: 0, duplicates: 5 });
    const replay = await fx.service.commit(fx.context(), again.batchId, { duplicateMode: 'atualizar', idempotencyKey: 'titulos-0004', canUpdate: () => true });
    expect(replay).toMatchObject({ created: 0, updated: 0, skipped: 5 });
    expect(await fx.documentIds()).toHaveLength(5);
    expect(await fx.cash()).toBe(150_000 - 32_000);

    // Desfazer: estorna as baixas e cancela os títulos (o razão só ganha linhas).
    const entriesBefore = (await fx.ledger.listEntries(null, scope, {})).length;
    const undo = await fx.service.undo(fx.context(), preview.batchId, { canRemove: () => true });
    expect(undo).toMatchObject({ removed: 5, kept: 0 });
    const undone = await Promise.all(created.items.map((row) => fx.ledger.findDocument(null, scope, row.recordId!)));
    expect(undone.every((aggregate) => aggregate!.document.status === 'cancelado')).toBe(true);
    expect(undone.flatMap((aggregate) => aggregate!.settlements).filter((settlement) => settlement.kind === 'estorno')).toHaveLength(2);
    expect(await fx.cash()).toBe(0);
    expect((await fx.ledger.listEntries(null, scope, {})).length).toBeGreaterThan(entriesBefore);

    // Depois de desfeito, a mesma planilha volta a entrar (não é mais duplicada).
    const fresh = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER, ...CONTA_AZUL_ROWS]) });
    expect(fresh.counts).toMatchObject({ valid: 5, duplicates: 0 });
  });

  it('categoria desconhecida → erro na prévia com sugestão; pessoa sem cadastro → "Cadastre ou importe a pessoa antes"', async () => {
    const fx = await setup();
    const preview = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER,
      '01/11/2026;10/12/2026;;100,00;Prestacao de servico;Serviço;Cliente Sintético Um;;;',
      '01/11/2026;10/12/2026;;100,00;Prestação de serviços;Serviço;Pessoa Que Não Existe;;;',
      '01/11/2026;10/12/2026;;-100,00;Prestação de serviços;Serviço;Fornecedor Sintético;;;']) });
    expect(preview.counts).toMatchObject({ total: 3, valid: 0, invalid: 3 });
    const errors = preview.sampleErrors.join('\n');
    expect(errors).toContain('Categoria "Prestacao de servico" não existe');
    expect(errors).toContain('Prestação de serviços');
    expect(errors).toContain('Cadastre ou importe a pessoa antes');
    // A pagar com categoria de receita: erro, com a sugestão do tipo certo.
    expect(errors).toMatch(/Linha 4.*despesa/u);
  });

  it('F3-FIX6: categoria homônima em receita e despesa → resolvida pelo tipo da direção da linha', async () => {
    const fx = await setup();
    const receitas = await fx.financeSetup.saveCategory(null, scope, { name: 'Receitas diversas FIX6', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono');
    const outrosReceita = await fx.financeSetup.saveCategory(null, scope, { name: 'Outros FIX6', parentId: receitas.id, kind: 'receita', dreGroup: 'receita_bruta' }, 'dono');
    const outrosDespesa = await fx.financeSetup.saveCategory(null, scope, { name: 'Outros FIX6', kind: 'despesa', dreGroup: 'despesas_operacionais' }, 'dono');
    const preview = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER,
      '01/11/2026;10/12/2026;;100,00;Outros FIX6;Receita avulsa;Cliente Sintético Um;;;',
      '01/11/2026;10/12/2026;;-40,00;outros fix6;Despesa avulsa;Fornecedor Sintético;;;']) });
    expect(preview.sampleErrors).toEqual([]);
    expect(preview.counts).toMatchObject({ total: 2, valid: 2, invalid: 0 });
    const commit = await fx.service.commit(fx.context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'titulos-fix6-cat', canUpdate: () => true });
    expect(commit).toMatchObject({ created: 2 });
    const byCategory = (await fx.ledger.listEntries(null, scope, {})).map((entry) => entry.categoryId);
    expect(byCategory).toContain(outrosReceita.id);
    expect(byCategory).toContain(outrosDespesa.id);
    // Duas ativas do MESMO tipo continuam ambíguas (a de despesa não entra na conta).
    const extras = await fx.financeSetup.saveCategory(null, scope, { name: 'Receitas extras FIX6', kind: 'receita', dreGroup: 'receita_bruta' }, 'dono');
    await fx.financeSetup.saveCategory(null, scope, { name: 'Outros FIX6', parentId: extras.id, kind: 'receita', dreGroup: 'receita_bruta' }, 'dono');
    const ambiguous = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER,
      '01/11/2026;11/12/2026;;100,00;Outros FIX6;Receita avulsa 2;Cliente Sintético Um;;;',
      '01/11/2026;11/12/2026;;-40,00;Outros FIX6;Despesa avulsa 2;Fornecedor Sintético;;;']) });
    expect(ambiguous.counts).toMatchObject({ total: 2, valid: 1, invalid: 1 });
    expect(ambiguous.sampleErrors.join('\n')).toMatch(/Linha 2.*mais de uma categoria "Outros FIX6"/u);
  });

  it('pagamento antes da abertura da conta e pagamento no futuro → erro na prévia', async () => {
    const fx = await setup();
    const preview = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'conta-azul.csv', content: csv([CONTA_AZUL_HEADER,
      '01/11/2026;10/11/2026;10/11/2026;100,00;Prestação de serviços;Antes da abertura;Cliente Sintético Um;;;',
      '01/12/2026;10/12/2026;10/12/2026;100,00;Prestação de serviços;Futuro;Cliente Sintético Um;;;']) });
    expect(preview.counts).toMatchObject({ invalid: 2 });
    const errors = preview.sampleErrors.join('\n');
    expect(errors).toContain('antes da abertura da conta');
    expect(errors).toContain('no futuro');
  });
});

describe('F3-C7: modelo DZ23, Bling e Omie', () => {
  it('modelo DZ23: direção, valor pago parcial e conta; o pago a mais vira juros', async () => {
    const fx = await setup();
    await fx.service.commit(fx.context(), (await openingBalance(fx)).batchId, { duplicateMode: 'pular', idempotencyKey: 'saldos-0005', canUpdate: () => true });
    const header = 'Direção;Pessoa;Descrição;Categoria;Centro de custo;Competência;Vencimento;Valor;Valor pago;Data do pagamento;Conta;Forma de pagamento;Documento';
    const preview = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'dz23.csv', content: csv([header,
      'Receber;Cliente Sintético Um;Parcial;Prestação de serviços;;11/2026;05/11/2026;1.000,00;400,00;05/11/2026;Caixa da empresa;Pix;NF 10',
      'Pagar;529.982.247-25;Com juros;Aluguel;;2026-11;2026-11-05;500,00;510,00;2026-11-08;;Boleto;']) });
    expect(preview.detectedSource).toBe('dz23');
    expect(preview.sampleErrors).toEqual([]);
    await fx.service.commit(fx.context(), preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'titulos-0005', canUpdate: () => true });
    const rows = await fx.service.rows(scope, preview.batchId, { page: 1, pageSize: 10 });
    const partial = (await fx.ledger.findDocument(null, scope, rows.items[0]!.recordId!))!;
    expect(partial.installments[0]).toMatchObject({ status: 'parcial', paidCents: 40_000 });
    expect(partial.document).toMatchObject({ documentNumber: 'NF 10', competenceDate: '2026-11-01' });
    expect(partial.installments[0]!.paymentMethod).toBe('pix');
    const late = (await fx.ledger.findDocument(null, scope, rows.items[1]!.recordId!))!;
    expect(late.settlements[0]).toMatchObject({ principalCents: 50_000, interestCents: 1_000, method: 'boleto' });
  });

  it('perfil restrito a um centro de custo: título sem centro ou de outro centro → erro na prévia (falha fechada)', async () => {
    const fx = await setup();
    const header = 'Direção;Pessoa;Descrição;Categoria;Centro de custo;Competência;Vencimento;Valor';
    const centers = await fx.financeSetup.listCostCenters(null, scope);
    const center = centers[0] ?? await fx.financeSetup.saveCostCenter(null, scope, { name: 'Loja Centro' }, 'user-dono');
    const other = await fx.financeSetup.saveCostCenter(null, scope, { name: 'Loja Norte' }, 'user-dono');
    const preview = await fx.service.preview(fx.context(restricted([center.id]), 'user-restrito'), { target: 'finance-titles', fileName: 'dz23.csv', content: csv([header,
      `Receber;Cliente Sintético Um;Sem centro;Prestação de serviços;;11/2026;10/12/2026;10,00`,
      `Receber;Cliente Sintético Um;Outro centro;Prestação de serviços;${other.name};11/2026;10/12/2026;10,00`,
      `Receber;Cliente Sintético Um;No centro;Prestação de serviços;${center.name};11/2026;10/12/2026;10,00`]) });
    expect(preview.counts).toMatchObject({ valid: 1, invalid: 2 });
    expect(preview.sampleErrors.join('\n')).toContain('fora do seu acesso');
  });

  it('Bling (contas a receber) e Omie (contas a pagar) são detectados e a direção sai da coluna da pessoa', async () => {
    const fx = await setup();
    await fx.service.commit(fx.context(), (await openingBalance(fx)).batchId, { duplicateMode: 'pular', idempotencyKey: 'saldos-0006', canUpdate: () => true });
    const bling = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'bling.csv', content: csv([
      'ID;Cliente;Data de Emissão;Data de Vencimento;Data de Liquidação;Valor do Documento;Valor Pago;Situação;Nº Documento;Nº no Banco;Categoria;Histórico;Portador;Vencimento Original;Forma de pagamento;Competência;CNPJ',
      ';Cliente Sintético Dois;01/11/2026;10/11/2026;10/11/2026;200,00;200,00;pago;55;;Vendas de produtos;Venda balcão;Caixa da empresa;10/11/2026;Dinheiro;01/11/2026;11.222.333/0001-81',
      ';Cliente Sintético Um;01/11/2026;10/12/2026;;300,00;;aberto;56;;Prestação de serviços;;;;;;',
      ';Cliente Sintético Um;01/11/2026;10/12/2026;;300,00;;cancelada;57;;Prestação de serviços;;;;;;']) });
    expect(bling.detectedSource).toBe('bling');
    expect(bling.counts).toMatchObject({ total: 3, valid: 2, invalid: 1 });
    expect(bling.sampleErrors.join('\n')).toContain('cancelada');
    const blingRows = await fx.service.rows(scope, bling.batchId, { page: 1, pageSize: 10 });
    expect(blingRows.items[0]!.normalized).toMatchObject({ direction: 'receber', partyId: fx.ids.cliente2, paidCents: 20_000, documentNumber: '55', paymentMethod: 'dinheiro' });

    const omie = await fx.service.preview(fx.context(), { target: 'finance-titles', fileName: 'omie.csv', content: csv([
      'Fornecedor;Categoria;Conta Corrente;Valor da Conta;Data de Registro;Data de Vencimento;Nota Fiscal;Parcela;Observação',
      `${CPF_FORNECEDOR};Aluguel;Caixa da empresa;1.200,00;01/11/2026;10/12/2026;123;1;`]) });
    expect(omie.detectedSource).toBe('omie');
    expect(omie.sampleErrors).toEqual([]);
    const omieRows = await fx.service.rows(scope, omie.batchId, { page: 1, pageSize: 10 });
    expect(omieRows.items[0]!.normalized).toMatchObject({ direction: 'pagar', partyId: fx.ids.fornecedor, amountCents: 120_000, documentNumber: '123', accountId: fx.account });
  });
});
