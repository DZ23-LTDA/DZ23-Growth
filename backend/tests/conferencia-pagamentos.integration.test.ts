import { createHash, randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { FinanceLedgerService, postgresFinanceLedgerDeps } from '../api/src/finance/ledger/ledger.service.js';
import { DrizzleFinanceSetupRepository, defaultCategoryId, provisionFinanceDefaults } from '../api/src/finance/setup/index.js';
import { addDays } from '../api/src/payments/mandates/mandate-charges.job.js';
import { compareWithProvider, readPaymentsSnapshot } from '../api/src/payments/reconciliation/payments-reconciliation.job.js';
import { businessToday } from '../shared/src/business-date.js';
import { validEnv } from './helpers/env.js';
import { adminCompanyScope, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { PaymentsDivergence } from '../api/src/payments/reconciliation/payments-reconciliation.job.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * PEND-83 no Postgres real: cada diferença entre a cobrança, o razão e o extrato aparece com o valor dos dois lados; o que bate não aparece;
 * a empresa vizinha não entra; e a leitura roda em transação só de leitura. Dados SINTÉTICOS.
 */
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

describeWithDatabase('conferência dos pagamentos (PostgreSQL)', () => {
  const admin = new Client({ connectionString: process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL });
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const now = new Date(Date.now() + 2 * 3_600_000);
  const today = businessToday(now);
  const day = (back: number) => addDays(today, -back);
  let database: DatabaseService;
  let [a, b] = [] as unknown as [EstoqueScope, EstoqueScope];
  const contas = new Map<string, string>();
  const razao = new FinanceLedgerService(postgresFinanceLedgerDeps({ audit: async () => undefined }));
  const ator = { actorId: 'teste:conferencia', access: 'system', via: 'api' } as const;
  const no = <T>(scope: EstoqueScope, work: Parameters<typeof database.withTenantScope<T>>[1]) => database.withTenantScope(scope, work);

  const inserir = async (scope: EstoqueScope, table: string, fields: Record<string, unknown>) => {
    const row: Record<string, unknown> = { id: randomUUID(), tenant_id: scope.tenantId, company_id: scope.companyId, created_by: 'teste:conferencia', ...fields };
    await adminCompanyScope(admin, scope);
    await admin.query(`INSERT INTO public.${table} (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    return String(row.id);
  };
  const conta = async (scope: EstoqueScope, name: string) => (await no(scope, (tx) => new DrizzleFinanceSetupRepository().saveBankAccount(tx, scope, { name, kind: 'corrente', openingDate: '2026-01-01', openingBalanceCents: 0 }, 'teste:conferencia'))).id;

  /** Uma cobrança com a parcela dela; `baixa` é quanto o razão recebeu. */
  async function cobranca(scope: EstoqueScope, input: { status: 'ativa' | 'paga'; paga?: number; baixa?: number; semTitulo?: number; contaId?: string; dias?: number; estorno?: 'pendente' | 'resolvido' }) {
    const cliente = await inserir(scope, 'parties', { kind: 'pj', roles: ['customer'], name: 'Cliente SINTETICO', owner_id: 'teste:conferencia', updated_by: 'teste:conferencia' });
    const paidOn = day(input.dias ?? 1);
    const titulo = await no(scope, (tx) => razao.createDocument(tx, ator, scope, { direction: 'receber', partyId: cliente, description: 'Título SINTETICO', competenceDate: paidOn, origin: 'manual', ownerId: 'teste:conferencia',
      allocations: [{ categoryId: defaultCategoryId(scope, 'servicos'), costCenterId: null, amountCents: 1_000 }], installments: [{ dueDate: paidOn, amountCents: 1_000 }], idempotencyKey: `conf-${randomUUID()}` } as never));
    const installmentId = titulo.installments[0]!.id;
    const provider = randomUUID();
    const id = await inserir(scope, 'fin_charges', { installment_id: installmentId, kind: 'pix', provider: 'parceiro_teste', status: 'criando', simulated: true, amount_cents: 1_000,
      description: 'Cobrança SINTETICA', terms: '{}', payer: '{}', public_token_hash: sha(provider), idempotency_key: `conf-${provider}` });
    const pagaEm = input.status === 'paga' ? [new Date(Date.now() - (input.dias ?? 1) * 86_400_000), input.paga ?? 1_000] : [null, null];
    await admin.query('UPDATE public.fin_charges SET status = $2, provider_charge_id = $3, paid_at = $4, paid_cents = $5 WHERE id = $1', [id, input.status, provider, ...pagaEm]);
    let baixa: string | null = null;
    if (input.baixa) {
      const settled = await no(scope, (tx) => razao.settle(tx, ator, scope, { installmentId, paidOn, bankAccountId: input.contaId ?? contas.get(scope.companyId)!, method: 'pix', principalCents: input.baixa!, fineCents: 0, interestCents: 0, discountCents: 0,
        source: 'cobranca', sourceRef: provider, idempotencyKey: `cobranca:${id}` } as never)) as { settlement: { id: string } };
      baixa = settled.settlement.id;
    }
    if (input.semTitulo) await inserir(scope, 'fin_unapplied_payments', { charge_id: id, installment_id: installmentId, provider: 'parceiro_teste', provider_charge_id: provider, amount_cents: input.semTitulo, paid_at: new Date(), paid_on: paidOn, reason: 'valor_maior' });
    if (input.estorno) await inserir(scope, 'fin_unapplied_payments', { charge_id: id, installment_id: installmentId, provider: 'parceiro_teste', provider_charge_id: provider, amount_cents: 1_000, paid_at: new Date(), paid_on: paidOn, reason: 'estorno_no_provedor',
      ...(input.estorno === 'resolvido' ? { status: 'resolvido', resolution: 'devolvido_ao_cliente', resolved_at: new Date(), resolved_by: 'teste:conferencia' } : {}) });
    return { id, baixa, installmentId, provider };
  }
  const extrato = (scope: EstoqueScope, contaId: string, on: string, cents: number | null) => inserir(scope, 'fin_statement_imports', { bank_account_id: contaId, source: 'open_finance', period_from: on, period_to: on, total_lines: 0, new_lines: 0, duplicate_lines: 0,
    statement_balance_cents: cents, statement_balance_on: cents === null ? null : on });
  const linha = async (scope: EstoqueScope, contaId: string, postedOn: string, status = 'conciliada') => {
    const id = await inserir(scope, 'fin_bank_transactions', { bank_account_id: contaId, import_id: await extrato(scope, contaId, postedOn, null), posted_on: postedOn, amount_cents: 1_000, description: 'Linha SINTETICA', dedupe_key: `hash:${sha(randomUUID())}` });
    await admin.query('UPDATE public.fin_bank_transactions SET status = $2 WHERE id = $1', [id, status]);
    return id;
  };
  const desfazer = (scope: EstoqueScope, settlementId: string) => no(scope, (tx) => razao.reverseSettlement(tx, ator, scope, { settlementId, reason: 'Estorno SINTETICO', idempotencyKey: `desfaz-${settlementId}` }));
  const conferir = (scope: EstoqueScope) => database.getClient().transaction(async (tx) => {
    await tx.execute(sql`SELECT set_config('dz23.tenant_id', ${scope.tenantId}, true), set_config('dz23.company_id', ${scope.companyId}, true), set_config('dz23.business_unit_ids', '', true)`);
    return readPaymentsSnapshot(tx, scope, now, today);
  }, { isolationLevel: 'repeatable read', accessMode: 'read only' });

  beforeAll(async () => {
    await admin.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: process.env.TENANT_DATABASE_INTEGRATION_URL })));
    [a, b] = (await createTenantWithCompanies(admin, 'conferencia', 2)).scopes as [EstoqueScope, EstoqueScope];
    for (const scope of [a, b]) {
      await no(scope, (tx) => provisionFinanceDefaults(tx, scope));
      contas.set(scope.companyId, await conta(scope, 'Conta SINTETICA'));
    }
  }, 60_000);
  afterAll(async () => { await database?.shutdown(); await admin.end(); });

  it('o que bate não aparece, e as cobranças vivas e pagas vão para o provedor', async () => {
    const aberta = await cobranca(a, { status: 'ativa' });
    const certa = await cobranca(a, { status: 'paga', baixa: 1_000 });
    const comSobra = await cobranca(a, { status: 'paga', paga: 1_200, baixa: 1_000, semTitulo: 200 });
    const saida = await conferir(a);
    expect(saida.divergences).toEqual([]);
    expect(saida.charges.map(({ id }) => id).sort()).toEqual([aberta.id, certa.id, comSobra.id].sort());
    expect((await conferir(b)).charges).toEqual([]);
  });

  it('cada diferença aparece com os dois valores', async () => {
    const semBaixa = await cobranca(a, { status: 'paga' });
    const menor = await cobranca(a, { status: 'paga', paga: 1_500, baixa: 1_000 });
    const semPagamento = await cobranca(a, { status: 'ativa', baixa: 1_000 });
    const [coberta, recente, comSaldo, comPendencia] = [await conta(a, 'Coberta'), await conta(a, 'Recente'), await conta(a, 'Com saldo'), await conta(a, 'Com pendência')];
    const antiga = await cobranca(a, { status: 'paga', baixa: 1_000, contaId: coberta, dias: 12 });
    await linha(a, coberta, day(13));
    await linha(a, coberta, day(2));
    await cobranca(a, { status: 'paga', baixa: 1_000, contaId: recente, dias: 3 });
    await linha(a, recente, day(4));
    await linha(a, recente, day(2));
    await cobranca(a, { status: 'paga', baixa: 1_000, contaId: comSaldo, dias: 12 });
    await extrato(a, comSaldo, day(2), 700);
    await cobranca(a, { status: 'paga', baixa: 1_000, contaId: comPendencia, dias: 12 });
    await linha(a, comPendencia, day(3), 'pendente');
    await extrato(a, comPendencia, day(2), 700);
    const saida = await conferir(a);
    const esperadas: PaymentsDivergence[] = [
      { kind: 'paga_sem_razao', recordId: semBaixa.id, expectedCents: 1_000, foundCents: 0 },
      { kind: 'razao_sem_extrato', recordId: antiga.baixa!, expectedCents: 1_000, foundCents: null },
      { kind: 'razao_sem_pagamento', recordId: semPagamento.baixa!, expectedCents: null, foundCents: 1_000 },
      { kind: 'razao_valor_diferente', recordId: menor.id, expectedCents: 1_500, foundCents: 1_000 },
      { kind: 'saldo_diferente', recordId: comSaldo, expectedCents: 700, foundCents: 1_000 },
    ];
    expect(saida.divergences).toEqual(esperadas);
    expect(saida.counts).toEqual({ paga_sem_razao: 1, razao_sem_extrato: 1, razao_sem_pagamento: 1, razao_valor_diferente: 1, saldo_diferente: 1 });
    expect((await conferir(b)).divergences).toEqual([]);
  });

  it('estorno, tarifa, baixa parcial e virada do dia não viram alarme', async () => {
    await cobranca(b, { status: 'paga', baixa: 1_000, estorno: 'pendente' });
    const desfeita = await cobranca(b, { status: 'paga', baixa: 1_000, estorno: 'resolvido' });
    await desfazer(b, desfeita.baixa!);
    await cobranca(b, { status: 'paga', paga: 400, baixa: 400 });
    // Baixa refeita à mão na mesma parcela.
    const refeita = await cobranca(b, { status: 'paga', baixa: 1_000 });
    await desfazer(b, refeita.baixa!);
    await no(b, (tx) => razao.settle(tx, ator, b, { installmentId: refeita.installmentId, paidOn: day(1), bankAccountId: contas.get(b.companyId)!, method: 'pix', principalCents: 1_000, fineCents: 0, interestCents: 0, discountCents: 0,
      source: 'manual', idempotencyKey: `manual-${randomUUID()}` } as never));
    // A tarifa é uma baixa própria (a pagar) com a origem da cobrança: o extrato traz o líquido, e ela não tem linha só dela.
    const comTarifa = await conta(b, 'Com tarifa');
    const titulo = await no(b, (tx) => razao.createDocument(tx, ator, b, { direction: 'pagar', partyId: null, description: 'Tarifa SINTETICA', competenceDate: day(12), origin: 'manual', ownerId: 'teste:conferencia',
      allocations: [{ categoryId: defaultCategoryId(b, 'tarifas'), costCenterId: null, amountCents: 30 }], installments: [{ dueDate: day(12), amountCents: 30 }], idempotencyKey: `tarifa-${randomUUID()}` } as never));
    await no(b, (tx) => razao.settle(tx, ator, b, { installmentId: titulo.installments[0]!.id, paidOn: day(12), bankAccountId: comTarifa, method: 'outro', principalCents: 30, fineCents: 0, interestCents: 0, discountCents: 0,
      source: 'cobranca', idempotencyKey: `tarifa-baixa-${randomUUID()}` } as never));
    await linha(b, comTarifa, day(13));
    await linha(b, comTarifa, day(2));
    // Recebido às 23h30 na loja e às 00h30 em Brasília: a linha do extrato, já conciliada, é do dia seguinte ao do saldo.
    const virada = await conta(b, 'Virada do dia');
    const noite = await cobranca(b, { status: 'paga', baixa: 1_000, contaId: virada, dias: 12 });
    const doExtrato = await linha(b, virada, day(11));
    const conciliacao = randomUUID();
    await inserir(b, 'fin_reconciliations', { id: conciliacao, bank_transaction_id: doExtrato, group_id: conciliacao, kind: 'baixa_existente', auto: false, confidence: 100, idempotency_key: `conf-${conciliacao}` });
    await admin.query('INSERT INTO public.fin_reconciliation_items (tenant_id, company_id, reconciliation_id, line, settlement_id) VALUES ($1, $2, $3, 1, $4)', [b.tenantId, b.companyId, conciliacao, noite.baixa]);
    await extrato(b, virada, day(12), 0);
    // Linha ignorada por uma pessoa explica a diferença do saldo; linha à espera de conciliação explica a baixa sem extrato.
    const ignorada = await conta(b, 'Com linha ignorada');
    await linha(b, ignorada, day(9), 'ignorada');
    await extrato(b, ignorada, day(2), 1_000);
    const pendente = await conta(b, 'À espera');
    await cobranca(b, { status: 'paga', baixa: 1_000, contaId: pendente, dias: 12 });
    await linha(b, pendente, day(13));
    await linha(b, pendente, day(11), 'pendente');
    await linha(b, pendente, day(2));
    expect((await conferir(b)).divergences).toEqual([]);
  });

  it('o estorno não esconde a cobrança paga sem baixa, e a baixa desfeita sem estorno aparece', async () => {
    const escondida = await cobranca(b, { status: 'paga', estorno: 'pendente' });
    const metade = await cobranca(b, { status: 'paga', paga: 2_000, baixa: 1_000, estorno: 'resolvido' });
    const desfeita = await cobranca(b, { status: 'paga', baixa: 1_000 });
    await desfazer(b, desfeita.baixa!);
    expect((await conferir(b)).divergences).toEqual([
      { kind: 'baixa_desfeita_sem_estorno', recordId: desfeita.id, expectedCents: 1_000, foundCents: 0 },
      { kind: 'paga_sem_razao', recordId: escondida.id, expectedCents: 1_000, foundCents: 0 },
      { kind: 'razao_valor_diferente', recordId: metade.id, expectedCents: 2_000, foundCents: 1_000 },
    ]);
  });

  it('o aviso que parou ou ainda é reconsultado é da fila de Cobranças: a conferência não repete', async () => {
    const [parada, tentando, resolvida, encerrada] = [await cobranca(a, { status: 'ativa' }), await cobranca(a, { status: 'ativa' }), await cobranca(a, { status: 'paga', baixa: 1_000, estorno: 'pendente' }), await cobranca(a, { status: 'ativa' })];
    await admin.query("UPDATE public.fin_charges SET status = 'cancelada', cancel_reason = 'Teste SINTETICO', cancelled_at = now() WHERE id = $1", [encerrada.id]);
    const reconsulta = async (id: string, resolution: string | null) => {
      await adminCompanyScope(admin, a);
      await admin.query(`INSERT INTO public.fin_charge_payment_rechecks (tenant_id, company_id, charge_id, provider, provider_charge_id, first_notice_at, next_check_at, created_by, resolved_at, resolution)
        VALUES ($1, $2, $3, 'parceiro_teste', $4, now(), now(), 'teste:conferencia', $5, $6)`, [a.tenantId, a.companyId, id, randomUUID(), resolution ? new Date() : null, resolution]);
    };
    await reconsulta(parada.id, 'prazo_esgotado');
    await reconsulta(tentando.id, null);
    await reconsulta(resolvida.id, 'paga');
    const perguntas = new Map((await conferir(a)).charges.map((item) => [item.id, item]));
    expect([parada.id, tentando.id].some((id) => perguntas.has(id))).toBe(false);
    expect(perguntas.get(resolvida.id)).toMatchObject({ status: 'paga', refund: 'pendente', settled: true, unapplied: false });
    expect(perguntas.get(encerrada.id)).toMatchObject({ status: 'cancelada', refund: null, settled: false });
  });

  it('vários estornos da mesma cobrança, em qualquer situação e ordem, e o aviso ainda na fila: só alarma o que ninguém está resolvendo', { timeout: 300_000 }, async () => {
    const estornar = (alvo: { id: string; installmentId: string; provider: string }, cents: number, total: number, status: 'pendente' | 'resolvido') => inserir(a, 'fin_unapplied_payments', {
      charge_id: alvo.id, installment_id: alvo.installmentId, provider: 'parceiro_teste', provider_charge_id: alvo.provider, amount_cents: cents, refund_total_cents: total, paid_at: new Date(), paid_on: day(0), reason: 'estorno_no_provedor',
      ...(status === 'resolvido' ? { status, resolution: 'devolvido_ao_cliente', resolved_at: new Date(), resolved_by: 'teste:conferencia' } : {}) });
    const avisar = (alvo: { id: string; provider: string }, aviso: 'pendente' | 'em_processamento' | 'registrado') => inserir(a, 'fin_refund_notices', {
      charge_id: alvo.id, provider: 'parceiro_teste', provider_charge_id: alvo.provider, event_id: randomUUID(), payload_sha256: sha(randomUUID()), refund_total_cents: 1_000, occurred_at: new Date(), occurred_on: day(0),
      received_at: new Date(), next_attempt_at: new Date(),
      ...(aviso === 'registrado' ? { status: aviso, applied_at: new Date() } : { status: 'pendente', last_reason: aviso === 'pendente' ? null : aviso }) });
    const casos: Array<{ id: string; baixa: string | null; estornos: string[]; avisos: string[]; desfeita: boolean }> = [];
    const situacoes = ['pendente', 'resolvido'] as const;
    for (const estornos of [[], ...situacoes.map((um) => [um]), ...situacoes.flatMap((um) => situacoes.map((dois) => [um, dois]))]) {
      for (const avisos of [[], ['registrado'], ['pendente'], ['registrado', 'pendente'], ['registrado', 'em_processamento']] as const) {
        for (const desfeita of [false, true]) {
          const alvo = await cobranca(a, { status: 'paga', baixa: 1_000 });
          for (const [indice, status] of estornos.entries()) await estornar(alvo, 500, 500 * (indice + 1), status);
          for (const aviso of avisos) await avisar(alvo, aviso);
          if (desfeita) await desfazer(a, alvo.baixa!);
          casos.push({ id: alvo.id, baixa: alvo.baixa, estornos: [...estornos], avisos: [...avisos], desfeita });
        }
      }
    }
    const saida = await conferir(a);
    const perguntas = new Map(saida.charges.map((item) => [item.id, item]));
    for (const caso of casos) {
      const nome = JSON.stringify(caso);
      const naFila = caso.avisos.some((aviso) => aviso !== 'registrado');
      expect(saida.divergences.filter(({ recordId }) => recordId === caso.id).map(({ kind }) => kind), nome)
        .toEqual(caso.desfeita && caso.estornos.length === 0 && !naFila ? ['baixa_desfeita_sem_estorno'] : []);
      const pergunta = perguntas.get(caso.id);
      expect(pergunta === undefined, nome).toBe(naFila);
      if (!pergunta) continue;
      // O provedor já diz que devolveu tudo.
      expect(compareWithProvider(pergunta, { status: 'cancelada' })?.kind ?? null, nome).toBe(caso.estornos.length === 0 ? 'aqui_paga_provedor_nao'
        : caso.estornos.every((status) => status === 'resolvido') && !caso.desfeita ? 'estorno_sem_desfazer_baixa' : null);
    }
    // O aviso de estorno de uma cobrança que aqui continua aberta não cala o pagamento que o provedor confirma.
    const aberta = await cobranca(a, { status: 'ativa' });
    await avisar(aberta, 'pendente');
    expect((await conferir(a)).charges.map(({ id }) => id)).toContain(aberta.id);
  });

  it('a leitura não consegue gravar', async () => {
    await expect(database.getClient().transaction((tx) => tx.execute(sql`UPDATE public.fin_charges SET updated_at = now()`), { accessMode: 'read only' })).rejects.toThrow();
  });
});
