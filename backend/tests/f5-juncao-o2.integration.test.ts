import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { InventoryStockService } from '../api/src/inventory/index.js';
import { PosRepository } from '../api/src/pos/index.js';
import { PostgresShiftRepository, ShiftError, ShiftService, postgresShiftBackend } from '../api/src/pos/shifts/index.js';
import { TefService, TefSimulatorAdapter, postgresTefBackend } from '../api/src/pos/tef/index.js';
import { TerminalError, TerminalService, postgresTerminalBackend, translateTerminalError } from '../api/src/pos/terminals/index.js';
import { startTefSimulator, type TefSimulator } from '../scripts/simuladores/tef-simulador.js';
import { validEnv } from './helpers/env.js';
import { undoLooseCardCharges } from './helpers/f5-cartao-avulso.js';
import { assertRaceProvedSomething, parseFlaw, parseRounds, refusalTolerated, roundMode } from './helpers/f5-corrida.js';
import { adminCompanyScope, cleanupEstoqueTenant, createBusinessUnit, createCatalogProduct, createTenantWithCompanies } from './helpers/f5-estoque-integracao.js';
import { runDownInSingleMessage, runDownStatementByStatement } from './helpers/f5-down-transacao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { ShiftScope, ShiftTerminalRow } from '../api/src/pos/shifts/index.js';
import type { CardAuthorizeInput } from '../api/src/pos/tef/index.js';
import type { LooseChargesTef } from './helpers/f5-cartao-avulso.js';
import type { RaceMode } from './helpers/f5-corrida.js';
import type { EstoqueScope } from './helpers/f5-estoque-integracao.js';

/*
 * Junção da onda 2 da F5 no Postgres real (dz23_app com RLS forçado), com TODAS as migrações aplicadas:
 *
 * 1. Ordem de travas B2 × D2 × D4 (item 10e do pedido da junção). Ao MESMO TEMPO, no mesmo produto e no mesmo terminal
 *    ("Caixa 1" do caminho antigo), N rodadas de:
 *      - venda antiga do PDV (D2: trava o turno FOR SHARE ANTES do estoque; o estoque passa pelo razão da B2);
 *      - fechamento do turno (D2: FOR UPDATE só no turno);
 *      - cobrança no cartão pela maquininha (D4, simulador local: turno FOR SHARE por último);
 *      - movimento manual de estoque (B2: empresa → depósito FOR SHARE → saldo do depósito).
 *    Prova: nenhum impasse (40P01) nem falha de serialização/trava (40001/55P03), nem os 409 *_CONCURRENT_UPDATE que os
 *    traduzem; nenhuma venda nem cobrança cai num turno já fechado; o dinheiro esperado no fechamento é o inicial mais o
 *    dinheiro das vendas gravadas no turno; o saldo da empresa, o razão e o saldo por depósito batem.
 * 2. FIX-F5-O1 × D2: a recusa do banco de turno em terminal desativado (gatilho da 000300) e de desativar o "Caixa 1"
 *    legado viram 409 do domínio, em português — inclusive na corrida em que o terminal é desativado depois da conferência
 *    do serviço.
 * 3. FIX-F5-O2 (item 9): a guarda "fora de transação" dos down/ 000100–000450 sem relógio (marcador de transação).
 * FIX-F5-O2 (item 3): a corrida valida F5_JUNCAO_O2_ROUNDS (inteiro ≥ 3), alterna rodadas determinísticas (venda antes do
 * fechamento e o inverso) além das simultâneas, inclui uma rodada com caixa de UNIDADE (inventory_stock_balances), só tolera
 * recusa com o turno relido fechando/fechado/divergente e reprova se não houve venda, cobrança aprovada e recusa tolerada.
 * Dados SINTETICOS; limpeza no fim (cleanupEstoqueTenant); nenhuma transação fica aberta.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);

// FIX-F5-O2 (item 3): rodadas validadas (inteiro ≥ 3; vazio, zero ou texto → o arquivo falha com a mensagem) e vício de
// propósito só para provar que o teste reprova (padrão: nenhum).
const ROUNDS = parseRounds(process.env.F5_JUNCAO_O2_ROUNDS);
const FLAW = parseFlaw(process.env.F5_JUNCAO_O2_VICIO);
const INITIAL_CASH = 100; // reais do caminho antigo → 10000 centavos
const SALE_PRICE = 5;
const INITIAL_STOCK = 1000;
const UNIT_INITIAL_STOCK = 100;
const DEADLOCK_CODES = new Set(['40P01', '40001', '55P03']);

type Outcome = { op: string; ok: boolean; code?: string; status?: number; message?: string; pg?: string; shiftStatusAfter?: string | null };

async function settle(op: string, work: () => Promise<unknown>): Promise<Outcome> {
  try {
    await work();
    return { op, ok: true };
  } catch (error) {
    const failure = error as { code?: unknown; statusCode?: number; message?: string; cause?: { code?: string } };
    const pg = typeof failure.cause?.code === 'string' ? failure.cause.code : typeof failure.code === 'string' && /^[0-9A-Z]{5}$/u.test(failure.code) ? failure.code : undefined;
    return {
      op, ok: false, ...(typeof failure.code === 'string' ? { code: failure.code } : {}), ...(failure.statusCode !== undefined ? { status: failure.statusCode } : {}),
      ...(failure.message ? { message: failure.message.slice(0, 200) } : {}), ...(pg ? { pg } : {}),
    };
  }
}

const jitter = () => new Promise<void>((resolve) => setTimeout(resolve, Math.floor(Math.random() * 15)));

describeWithDatabase('junção F5 onda 2: travas B2 × D2 × D4 e recusas do terminal (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const reader = new Client({ connectionString: migrationUrl });
  let database: DatabaseService;
  let pos: PosRepository;
  let inventory: InventoryStockService;
  let tef: TefService<DatabaseTransaction>;
  let simulator: TefSimulator;
  let tenantId = '';
  let scope: EstoqueScope;
  let productId = '';
  let unitId = '';

  const posScope = () => ({ ...scope, businessUnitIds: [] as string[] });
  const unitPosScope = () => ({ ...scope, businessUnitId: unitId, businessUnitIds: [unitId] });

  beforeAll(async () => {
    await admin.connect();
    await reader.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({
      DATABASE_URL: appUrl, DATABASE_POOL_MAX: '12', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '20000',
    })));
    pos = new PosRepository(database);
    inventory = new InventoryStockService(database);
    simulator = await startTefSimulator();
    tef = new TefService({ backend: postgresTefBackend(database), provider: new TefSimulatorAdapter({ baseUrl: simulator.url, timeoutMs: 5_000 }) });
    const created = await createTenantWithCompanies(admin, 'juncao-o2', 1);
    tenantId = created.tenantId;
    scope = created.scopes[0]!;
    productId = await createCatalogProduct(admin, scope, { name: 'Caneta da corrida', salePrice: '5.00', costPrice: '2.00' });
    await inventory.recordManualMovement({
      ...scope, productId, type: 'entrada', quantity: INITIAL_STOCK, actorId: 'estoquista-1', idempotencyKey: `juncao-o2-abertura-${randomUUID()}`,
    });
    // FIX-F5-O2: unidade de negócio com saldo próprio (a rodada do caixa ligado a unidade confere inventory_stock_balances).
    unitId = await createBusinessUnit(admin, scope, 'CORRIDA1');
    await inventory.recordManualMovement({
      ...scope, businessUnitId: unitId, productId, type: 'entrada', quantity: UNIT_INITIAL_STOCK, actorId: 'estoquista-1', idempotencyKey: `juncao-o2-abertura-unidade-${randomUUID()}`,
    });
  }, 60_000);

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, [scope.companyId]);
    await simulator?.close();
    await database?.shutdown().catch(() => undefined);
    await reader.end();
    await admin.end();
  });

  /** O migrador no escopo da empresa E da unidade da corrida (as tabelas do PDV filtram por unidade para todo papel). */
  async function companyAndUnit(client: Client): Promise<void> {
    await adminCompanyScope(client, scope);
    await client.query("SELECT set_config('dz23.business_unit_ids', $1, false)", [unitId]);
  }

  async function adminRows<T>(text: string, params: unknown[]): Promise<T[]> {
    await companyAndUnit(admin);
    return (await admin.query(text, params)).rows as T[];
  }

  /** Estado do turno relido NA HORA (conexão própria, sem transação aberta): a recusa só vale com ele fechando/fechado. */
  async function shiftStatusNow(registerId: string): Promise<string | null> {
    await companyAndUnit(reader);
    const { rows } = await reader.query<{ status: string }>('SELECT status FROM public.pos_cash_registers WHERE id = $1', [registerId]);
    return rows[0]?.status ?? null;
  }

  /* ------------------------------------------------------------------------------------------------
   * 1. Corrida de venda antiga × fechamento × cobrança no cartão × movimento manual de estoque
   * ---------------------------------------------------------------------------------------------- */

  it(`${ROUNDS} rodadas (venda antes, fechamento antes e simultâneas) + 1 com caixa de unidade: sem impasse, sem venda/cobrança em turno fechado, caixa e estoque coerentes`, async () => {
    const failures: string[] = [];
    const sold = { company: 0, unit: 0 };
    const manual = { company: 0, unit: 0 };
    let approvedOrUndoneCards = 0;
    const heldByCard: Partial<Record<RaceMode, number>> = {};
    const waitedInFlight: Partial<Record<RaceMode, number>> = {};
    const tolerated = new Map<string, number>();
    const modes = new Map<string, number>();

    const runRound = async (round: number, mode: RaceMode, unit: boolean) => {
      const shiftScope = unit ? unitPosScope() : posScope();
      const register = await pos.openRegister(shiftScope, {
        operator: 'Operadora SINTETICO da corrida', initialAmount: INITIAL_CASH, actorId: 'caixa-1', ...(unit ? { businessUnitId: unitId } : {}),
      });
      const [terminal] = await adminRows<{ terminal_id: string; business_unit_id: string | null }>(
        'SELECT terminal_id::text, business_unit_id::text FROM public.pos_cash_registers WHERE id = $1', [register.id]);
      expect(terminal!.business_unit_id, `rodada ${round}: unidade do turno`).toBe(unit ? unitId : null);
      const ctx = { scope: shiftScope, actorId: 'caixa-1', ownOnly: false, audit: async () => undefined };
      const sale = (k: number) => settle('venda', async () => {
        if (mode === 'simultaneo') await jitter();
        await pos.finalizeSale(shiftScope, {
          idempotencyKey: `juncao-o2-venda-${round}-${k}-${randomUUID()}`, actorId: 'caixa-1', ...(unit ? { businessUnitId: unitId } : {}),
          items: [{ productId, name: 'Caneta da corrida', unitPrice: SALE_PRICE, quantity: 1 }],
          payments: [{ method: 'dinheiro', amount: SALE_PRICE }], discount: 0, subtotal: SALE_PRICE, total: SALE_PRICE,
        });
      });
      const card = (k: number) => settle('cartao', async () => {
        if (mode === 'simultaneo') await jitter();
        await tef.start(ctx, {
          terminalId: terminal!.terminal_id, shiftId: register.id, cartRef: `carrinho-juncao-o2-${round}-${k}`, method: 'debito', installments: 1, amountCents: 1_000,
        }, `juncao-o2-cartao-${round}-${k}-${randomUUID()}`);
      });
      const stock = (k: number, type: 'saida' | 'entrada') => settle(`estoque-${type}`, async () => {
        if (mode === 'simultaneo') await jitter();
        await inventory.recordManualMovement({
          ...scope, ...(unit ? { businessUnitId: unitId } : {}), productId, type, quantity: 1, actorId: 'estoquista-1', idempotencyKey: `juncao-o2-estoque-${round}-${k}-${randomUUID()}`,
        });
      });
      // FIX-O10B (1B-B-02) na junção O10: o turno não fecha com cobrança de cartão aprovada sem venda (nem pendente/incerta) —
      // 409 POS_SHIFT_HAS_OPEN_CARD_CHARGES. As cobranças desta corrida são AVULSAS de propósito: quando a guarda segura o
      // fechamento, a pessoa do caixa desfaz cada uma na maquininha (simulador) e fecha de novo (até 5 vezes: na rodada
      // simultânea outra cobrança pode entrar entre o desfazer e o fechar).
      // JUNCAO-O11 (triagem O10, T10-3): a guarda também segura a INCERTA — ela é reconsultada na maquininha (vira aprovada ou
      // negada) e, aprovada, desfeita; sem isso a corrida podia gastar as 5 tentativas com uma incerta parada.
      // FIX-O12F (CI #50675961653, rodada 2 = simultânea): a guarda também segura a PENDENTE cuja autorização ainda está na
      // maquininha; desfazê-la é recusado de propósito (409 POS_TEF_UNCERTAIN) e o ajudante antigo derrubava o fechamento. O
      // ajudante compartilhado espera a maquininha responder e só então desfaz (sem forçar: a trava continua inteira).
      const undoLooseCharges = async () => {
        const report = await undoLooseCardCharges(tef, ctx, register.id, { keyPrefix: 'juncao-o2-desfazer' });
        waitedInFlight[mode] = (waitedInFlight[mode] ?? 0) + report.waitedInFlight;
      };
      const close = () => settle('fechamento', async () => {
        if (mode === 'simultaneo') await jitter();
        for (let attempt = 1; ; attempt += 1) {
          try {
            await pos.closeRegister(shiftScope, { registerId: register.id, informedAmount: INITIAL_CASH, notes: 'Fechamento SINTETICO no meio da corrida', actorId: 'caixa-1' });
            return;
          } catch (error) {
            if ((error as { code?: unknown }).code !== 'POS_SHIFT_HAS_OPEN_CARD_CHARGES' || attempt >= 5) throw error;
            heldByCard[mode] = (heldByCard[mode] ?? 0) + 1;
            await undoLooseCharges();
          }
        }
      });
      // Relê o turno logo depois de cada recusa de venda/cobrança (o estado daquele instante).
      const withStatus = async (pending: Promise<Outcome>): Promise<Outcome> => {
        const outcome = await pending;
        return outcome.ok || (outcome.op !== 'venda' && outcome.op !== 'cartao') ? outcome : { ...outcome, shiftStatusAfter: await shiftStatusNow(register.id) };
      };
      const others = () => [sale(0), sale(1), sale(2), card(0), card(1), stock(0, 'saida'), stock(1, 'entrada')].map(withStatus);
      let outcomes: Outcome[];
      if (mode === 'venda-antes') {
        const before = await Promise.all(others());
        outcomes = [...before, await close()];
      } else if (mode === 'fechamento-antes') {
        const closed = await close();
        outcomes = [closed, ...(await Promise.all(others()))];
      } else {
        outcomes = await Promise.all([...others(), close()]);
      }
      // Vício de propósito (prova de que o teste reprova): uma venda "recusada por turno fechado" com o turno ainda aberto.
      // (Numa rodada SIMULTÂNEA, onde recusa com o turno fechado é tolerada: só o estado relido "aberto" a reprova.)
      if (FLAW === 'recusa-com-turno-aberto' && mode === 'simultaneo' && !unit) {
        outcomes.push({ op: 'venda', ok: false, code: 'POS_SHIFT_CLOSED', shiftStatusAfter: 'aberto' });
      }
      modes.set(mode, (modes.get(mode) ?? 0) + 1);

      for (const outcome of outcomes) {
        const deadlock = (outcome.pg && DEADLOCK_CODES.has(outcome.pg)) || /CONCURRENT_UPDATE$/u.test(outcome.code ?? '') || /deadlock/iu.test(outcome.message ?? '');
        if (deadlock) failures.push(`rodada ${round} (${mode}): ${JSON.stringify(outcome)}`);
        else if (!outcome.ok) {
          // Venda antes do fechamento nunca é recusada; nas outras, só com o turno MESMO fechando/fechado/divergente.
          if (mode === 'venda-antes' || !refusalTolerated(outcome, outcome.shiftStatusAfter ?? null)) {
            failures.push(`rodada ${round} (${mode}): recusa inesperada ${JSON.stringify(outcome)}`);
          } else tolerated.set(`${outcome.op}:${outcome.code}`, (tolerated.get(`${outcome.op}:${outcome.code}`) ?? 0) + 1);
        }
      }
      const closing = outcomes.find((outcome) => outcome.op === 'fechamento');
      expect(closing?.ok, `rodada ${round} (${mode}): o fechamento tem de concluir — ${JSON.stringify(closing)}`).toBe(true);
      const salesOk = outcomes.filter((outcome) => outcome.op === 'venda' && outcome.ok).length;
      const cardsOk = outcomes.filter((outcome) => outcome.op === 'cartao' && outcome.ok).length;
      if (mode === 'venda-antes') expect([salesOk, cardsOk], `rodada ${round}: venda antes do fechamento grava tudo`).toEqual([3, 2]);
      if (mode === 'fechamento-antes') expect([salesOk, cardsOk], `rodada ${round}: depois do fechamento nada grava`).toEqual([0, 0]);
      const bucket = unit ? 'unit' : 'company';
      sold[bucket] += salesOk;
      for (const outcome of outcomes) {
        if (outcome.ok && outcome.op === 'estoque-saida') manual[bucket] -= 1;
        if (outcome.ok && outcome.op === 'estoque-entrada') manual[bucket] += 1;
      }

      // O turno fechou e tudo o que foi gravado nele entrou ANTES do fechamento (nada caiu em turno fechado).
      const [shift] = await adminRows<{ status: string; sales: number; late_sales: number; cards: number; approved_or_undone: number; late_cards: number }>(
        `SELECT r.status,
                (SELECT count(*)::int FROM public.pos_sales s WHERE s.register_id = r.id AND s.status = 'concluida') AS sales,
                (SELECT count(*)::int FROM public.pos_sales s WHERE s.register_id = r.id AND s.created_at > r.closed_at) AS late_sales,
                (SELECT count(*)::int FROM public.pos_card_transactions c WHERE c.register_id = r.id) AS cards,
                (SELECT count(*)::int FROM public.pos_card_transactions c WHERE c.register_id = r.id AND c.status IN ('aprovada', 'cancelada')) AS approved_or_undone,
                (SELECT count(*)::int FROM public.pos_card_transactions c WHERE c.register_id = r.id AND c.created_at > r.closed_at) AS late_cards
           FROM public.pos_cash_registers r WHERE r.id = $1`, [register.id]);
      expect(['fechado', 'divergente'], `rodada ${round}`).toContain(shift!.status);
      expect({ sales: shift!.sales, lateSales: shift!.late_sales, cards: shift!.cards, lateCards: shift!.late_cards }, `rodada ${round}`)
        .toEqual({ sales: salesOk, lateSales: 0, cards: cardsOk, lateCards: 0 });
      // `approved_or_undone` (JUNCAO-O11, T10-4: o nome diz o que conta) soma as aprovadas e as desfeitas antes do fechamento (cancelada = aprovada e depois desfeita: tef.cancel só
      // desfaz aprovada/pendente com referência da maquininha).
      approvedOrUndoneCards += shift!.approved_or_undone;
      // Dinheiro esperado do fechamento = inicial + dinheiro das vendas gravadas no turno (sem troco nem sangria aqui).
      const [cash] = await adminRows<{ expected: string; informed: string }>(
        `SELECT expected_cents::text AS expected, informed_cents::text AS informed FROM public.pos_shift_closing_lines
          WHERE register_id = $1 AND method = 'dinheiro' ORDER BY closing_seq DESC LIMIT 1`, [register.id]);
      expect(Number(cash!.expected), `rodada ${round}: esperado em dinheiro`).toBe((INITIAL_CASH + salesOk * SALE_PRICE) * 100);
      expect(Number(cash!.informed)).toBe(INITIAL_CASH * 100);
    };

    for (let round = 0; round < ROUNDS; round += 1) await runRound(round, roundMode(round, FLAW), false);
    // Rodada com o caixa ligado a UNIDADE (o "Caixa 1" da unidade), venda antes do fechamento (determinística: as 3 vendas e as
    // saídas/entradas manuais caem NA unidade e o saldo dela em inventory_stock_balances é conferido no fim).
    await runRound(ROUNDS, FLAW === 'so-fechamento-antes' ? 'fechamento-antes' : 'venda-antes', true);
    if (FLAW !== 'so-fechamento-antes') expect(sold.unit, 'vendas no caixa da unidade').toBe(3);
    expect(failures, `impasses ou falhas inesperadas:\n${failures.join('\n')}`).toEqual([]);
    if (FLAW !== 'so-fechamento-antes') expect([...modes.keys()].sort()).toEqual(['fechamento-antes', 'simultaneo', 'venda-antes']);
    // FIX-O10B (1B-B-02): nas rodadas "venda antes" as 2 cobranças avulsas entram antes do fechamento — a guarda tem de segurá-lo.
    if (FLAW !== 'so-fechamento-antes') expect(heldByCard['venda-antes'] ?? 0, 'fechamentos segurados pela cobrança avulsa').toBeGreaterThan(0);
    expect(heldByCard['fechamento-antes'] ?? 0, 'fechamento antes de qualquer cobrança nunca é segurado').toBe(0);

    // Estoque: empresa = abertura (empresa + unidade) − vendidos + manuais; o razão e os depósitos somam o mesmo; a UNIDADE
    // (inventory_stock_balances) = abertura dela − vendidos no caixa dela + manuais dela; nunca negativo.
    const expectedCompany = INITIAL_STOCK + UNIT_INITIAL_STOCK - sold.company - sold.unit + manual.company + manual.unit;
    const expectedUnit = UNIT_INITIAL_STOCK - sold.unit + manual.unit;
    const [stock] = await adminRows<{ company: string; ledger: string; locations: string; unit: string; negative: number }>(
      `SELECT (SELECT stock::text FROM public.inventory_item_stock WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3) AS company,
              (SELECT sum(quantity)::numeric(15,3)::text FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3) AS ledger,
              (SELECT sum(on_hand)::numeric(15,3)::text FROM public.inventory_location_balances WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3) AS locations,
              (SELECT stock::text FROM public.inventory_stock_balances WHERE tenant_id = $1 AND company_id = $2 AND business_unit_id = $4 AND product_id = $3) AS unit,
              (SELECT count(*)::int FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3
                 AND (resulting_stock < 0 OR resulting_unit_stock < 0)) AS negative`,
      [scope.tenantId, scope.companyId, productId, unitId]);
    const asText = (value: number) => value.toFixed(3);
    expect(stock).toEqual({ company: asText(expectedCompany), ledger: asText(expectedCompany), locations: asText(expectedCompany), unit: asText(expectedUnit), negative: 0 });
    // Cada venda gravada baixou exatamente 1 unidade no razão (pos_sale) e nada mais; as do caixa da unidade, na unidade.
    const [byOrigin] = await adminRows<{ all: string; unit: string }>(
      `SELECT COALESCE(-sum(quantity), 0)::numeric(15,3)::text AS all,
              COALESCE(-sum(quantity) FILTER (WHERE business_unit_id = $4), 0)::numeric(15,3)::text AS unit
         FROM public.inventory_stock_movements WHERE tenant_id = $1 AND company_id = $2 AND product_id = $3 AND movement_type = 'pos_sale'`,
    [scope.tenantId, scope.companyId, productId, unitId]);
    expect(byOrigin).toEqual({ all: asText(sold.company + sold.unit), unit: asText(sold.unit) });

    // A corrida precisa ter PROVADO algo: venda gravada, cobrança aprovada e recusa tolerada (senão reprova).
    const toleratedCount = [...tolerated.values()].reduce((total, value) => total + value, 0);
    assertRaceProvedSomething({ soldUnits: sold.company + sold.unit, approvedCards: approvedOrUndoneCards, tolerated: toleratedCount, rounds: ROUNDS + 1 });
    // Registro do que foi recusado de propósito (venda/cobrança depois do fechamento), para o relatório.
    const report = process.env.F5_JUNCAO_O2_REPORT;
    if (report) {
      writeFileSync(report, `${JSON.stringify({
        rounds: ROUNDS, unitRound: 1, modes: Object.fromEntries(modes), sold, manual, approvedOrUndoneCards, heldByCard, waitedInFlight, finalStock: { company: expectedCompany, unit: expectedUnit },
        expectedRefusals: Object.fromEntries(tolerated),
      }, null, 1)}\n`);
    }
  }, 600_000);

  /*
   * FIX-O12F: a janela da rodada simultânea que derrubou o CI #50675961653, sem depender da sorte. A maquininha é segurada
   * (barreira) com a cobrança já gravada `pendente`: o fechamento recusa com 409 POS_SHIFT_HAS_OPEN_CARD_CHARGES (a trava da
   * O10B vale também para a cobrança em voo), desfazer a cobrança em voo recusa com 409 POS_TEF_UNCERTAIN (sem a referência da
   * maquininha não há o que desfazer) — recusas do domínio, nenhum impasse nem 500. A pessoa do caixa espera a maquininha
   * responder, desfaz a aprovada e o turno fecha sem nenhuma cobrança depois do fechamento e com o dinheiro esperado intacto.
   */
  it('FIX-O12F: cobrança ainda na maquininha segura o fechamento; desfazer espera a resposta e o turno fecha (sem forçar)', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    class HeldCardTerminal extends TefSimulatorAdapter {
      override async authorize(input: CardAuthorizeInput) {
        await held;
        return super.authorize(input);
      }
    }
    const heldTef = new TefService<DatabaseTransaction>({ backend: postgresTefBackend(database), provider: new HeldCardTerminal({ baseUrl: simulator.url, timeoutMs: 5_000 }) });
    const shiftScope = posScope();
    const register = await pos.openRegister(shiftScope, { operator: 'Operadora SINTETICO da janela', initialAmount: INITIAL_CASH, actorId: 'caixa-1' });
    const [terminal] = await adminRows<{ terminal_id: string }>('SELECT terminal_id::text FROM public.pos_cash_registers WHERE id = $1', [register.id]);
    const ctx = { scope: shiftScope, actorId: 'caixa-1', ownOnly: false, audit: async () => undefined };
    const started = heldTef.start(ctx, {
      terminalId: terminal!.terminal_id, shiftId: register.id, cartRef: 'carrinho-fix-o12f', method: 'debito', installments: 1, amountCents: 1_000,
    }, `fix-o12f-cartao-${randomUUID()}`);
    started.catch(() => undefined);
    const pendingCharge = async () => (await adminRows<{ id: string }>(
      "SELECT id::text FROM public.pos_card_transactions WHERE register_id = $1 AND status = 'pendente'", [register.id]))[0]?.id;
    let chargeId: string | undefined;
    for (let poll = 0; poll < 400 && !chargeId; poll += 1) {
      chargeId = await pendingCharge();
      if (!chargeId) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(chargeId, 'a cobrança foi gravada pendente antes da maquininha responder').toBeDefined();

    const close = () => pos.closeRegister(shiftScope, { registerId: register.id, informedAmount: INITIAL_CASH, notes: 'Fechamento SINTETICO da janela', actorId: 'caixa-1' });
    await expect(close()).rejects.toMatchObject({ code: 'POS_SHIFT_HAS_OPEN_CARD_CHARGES', statusCode: 409 });
    await expect(heldTef.cancel(ctx, chargeId!, { reason: 'Cobrança avulsa SINTETICO', idempotencyKey: `fix-o12f-desfazer-${randomUUID()}` }))
      .rejects.toMatchObject({ code: 'POS_TEF_UNCERTAIN', statusCode: 409 });

    // A pessoa do caixa espera: a maquininha responde enquanto o ajudante aguarda, e só então a aprovada é desfeita.
    // JUNCAO-O13 (T-O12-04): a maquininha é liberada por um SINAL, não por relógio — a PRIMEIRA recusa POS_TEF_UNCERTAIN do ajudante
    // (o momento em que ele de fato esperou a cobrança em voo). Sob carga a primeira volta do ajudante pode demorar o que for: a
    // autorização só conclui depois dela. O prazo de 5 s é só para nunca travar (e, se for ele que liberar, o teste falha abaixo).
    let releasedBySignal = false;
    const safety = setTimeout(release, 5_000);
    const signalingTef: LooseChargesTef = {
      list: (listScope, query) => heldTef.list(listScope, query),
      get: (getScope, id, ownerId) => heldTef.get(getScope, id, ownerId),
      check: (checkCtx, id) => heldTef.check(checkCtx, id),
      cancel: async (cancelCtx, id, input) => {
        try {
          return await heldTef.cancel(cancelCtx, id, input);
        } catch (error) {
          if ((error as { code?: unknown }).code === 'POS_TEF_UNCERTAIN' && !releasedBySignal) {
            releasedBySignal = true;
            release();
          }
          throw error;
        }
      },
    };
    const report = await undoLooseCardCharges(signalingTef, ctx, register.id, { keyPrefix: 'fix-o12f-desfazer' });
    clearTimeout(safety);
    expect(releasedBySignal, 'a maquininha foi liberada pela recusa do ajudante, não pelo prazo de segurança').toBe(true);
    expect((await started).transaction).toMatchObject({ id: chargeId, status: 'aprovada' });
    expect(report.undone).toBe(1);
    expect(report.waitedInFlight).toBeGreaterThan(0);

    await expect(close()).resolves.toMatchObject({ id: register.id });
    const [shift] = await adminRows<{ status: string; card: string; late_cards: number }>(
      `SELECT r.status, (SELECT c.status FROM public.pos_card_transactions c WHERE c.id = $2) AS card,
              (SELECT count(*)::int FROM public.pos_card_transactions c WHERE c.register_id = r.id AND c.created_at > r.closed_at) AS late_cards
         FROM public.pos_cash_registers r WHERE r.id = $1`, [register.id, chargeId]);
    expect(shift).toEqual({ status: 'fechado', card: 'cancelada', late_cards: 0 });
    const [cash] = await adminRows<{ expected: string }>(
      `SELECT expected_cents::text AS expected FROM public.pos_shift_closing_lines WHERE register_id = $1 AND method = 'dinheiro' ORDER BY closing_seq DESC LIMIT 1`, [register.id]);
    expect(Number(cash!.expected)).toBe(INITIAL_CASH * 100);
  }, 60_000);

  /* ------------------------------------------------------------------------------------------------
   * 2. FIX-F5-O1 × D2: recusas do banco no terminal e no turno → 409 do domínio
   * ---------------------------------------------------------------------------------------------- */

  describe('FIX-F5-O1 × D2: terminal desativado e "Caixa 1" legado', () => {
    const terminalCtx = () => ({ scope: posScope(), actorId: 'dono-1', audit: async () => undefined });

    it('desativar o "Caixa 1" legado → 409 POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN pelo serviço; a recusa crua do banco traduz para o mesmo', async () => {
      const [legacy] = await adminRows<{ id: string }>(
        'SELECT id::text FROM public.pos_terminals WHERE tenant_id = $1 AND company_id = $2 AND is_legacy_default AND business_unit_id IS NULL', [scope.tenantId, scope.companyId]);
      const service = new TerminalService(postgresTerminalBackend(database));
      await expect(service.update(terminalCtx(), legacy!.id, { active: false })).rejects.toMatchObject({ code: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN', statusCode: 409 });
      // A recusa do gatilho (sem a conferência do serviço): o erro do Postgres vira o mesmo 409.
      const raw = await database.withTenantScope(posScope(), (tx) => tx.execute(sql`UPDATE public.pos_terminals SET active = false WHERE id = ${legacy!.id}::uuid`))
        .then(() => null, (error: unknown) => error);
      expect(raw).not.toBeNull();
      const translated = translateTerminalError(raw);
      expect(translated).toBeInstanceOf(TerminalError);
      expect(translated).toMatchObject({ code: 'POS_LEGACY_TERMINAL_DEACTIVATION_FORBIDDEN', statusCode: 409 });
      expect((translated as TerminalError).message).toMatch(/Caixa 1 é usado pelo PDV antigo/u);
      const [still] = await adminRows<{ active: boolean }>('SELECT active FROM public.pos_terminals WHERE id = $1', [legacy!.id]);
      expect(still!.active).toBe(true);
    });

    it('turno em terminal desativado → 409 POS_TERMINAL_INACTIVE, também na corrida (desativado depois da conferência do serviço)', async () => {
      const terminals = new TerminalService(postgresTerminalBackend(database));
      const created = await terminals.create(terminalCtx(), { name: 'Caixa 9 SINTETICO', code: `CAIXA-9-${randomUUID().slice(0, 6).toUpperCase()}` }, `juncao-o2-terminal-${randomUUID()}`);
      await terminals.update(terminalCtx(), created.terminal.id, { active: false });
      const shiftCtx = { scope: posScope() as ShiftScope, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found' as const };
      // Conferência do serviço (memória e Postgres iguais).
      const service = new ShiftService(postgresShiftBackend(database));
      await expect(service.open(shiftCtx, { terminalId: created.terminal.id, initialAmountCents: 0, operator: 'Operadora SINTETICO' }, `juncao-o2-abrir-${randomUUID()}`))
        .rejects.toMatchObject({ code: 'POS_TERMINAL_INACTIVE', statusCode: 409 });
      // Corrida: o serviço leu o terminal ATIVO e alguém o desativou antes da gravação → o gatilho da 000300 recusa e o
      // serviço devolve o MESMO 409 do domínio (antes da junção: erro cru do banco, 500).
      class StaleTerminalRepository extends PostgresShiftRepository {
        override async findTerminal(tx: DatabaseTransaction, shiftScope: ShiftScope, terminalId: string): Promise<ShiftTerminalRow | null> {
          const row = await super.findTerminal(tx, shiftScope, terminalId);
          return row ? { ...row, active: true } : row;
        }
      }
      const raced = new ShiftService({ ...postgresShiftBackend(database), repository: new StaleTerminalRepository() });
      const failure = await raced.open(shiftCtx, { terminalId: created.terminal.id, initialAmountCents: 0, operator: 'Operadora SINTETICO' }, `juncao-o2-abrir-${randomUUID()}`)
        .then(() => null, (error: unknown) => error);
      expect(failure).toBeInstanceOf(ShiftError);
      expect(failure).toMatchObject({ code: 'POS_TERMINAL_INACTIVE', statusCode: 409 });
      expect((failure as ShiftError).message).toMatch(/terminal está desativado/u);
      const [none] = await adminRows<{ n: number }>('SELECT count(*)::int AS n FROM public.pos_cash_registers WHERE terminal_id = $1', [created.terminal.id]);
      expect(none!.n).toBe(0);
    });
  });

  /* ------------------------------------------------------------------------------------------------
   * 3. FIX-F5-O2 (item 9): a guarda "fora de transação" dos down/ da F5 não depende do relógio
   * ---------------------------------------------------------------------------------------------- */

  describe('FIX-F5-O2 (item 9): guarda de transação dos down/ 000100–000450 sem relógio', () => {
    const DOWNS: Array<[string, string]> = [
      ['20261213000100_f5_recursos_de_acesso.sql', 'DZ23_F5_ACESSO_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000200_f5_razao_de_estoque_v2.sql', 'DZ23_F5_RAZAO_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000250_f5_compras.sql', 'DZ23_F5_COMPRAS_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000300_f5_pdv_centavos_terminais.sql', 'DZ23_F5_PDV_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000350_f5_ordens_de_servico.sql', 'DZ23_F5_ORDENS_SERVICO_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000360_f5_guarda_ordem_servico.sql', 'DZ23_F5_GUARDA_OS_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000370_f5_razao_subtransacao.sql', 'DZ23_F5_RAZAO_SUBTRANSACAO_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000380_f5_pdv_evento_estorno.sql', 'DZ23_F5_PDV_EVENTO_ESTORNO_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000400_f5_agenda.sql', 'DZ23_F5_AGENDA_DOWN_NOT_IN_TRANSACTION'],
      ['20261213000450_f5_transacoes_cartao.sql', 'DZ23_F5_TEF_DOWN_NOT_IN_TRANSACTION'],
    ];
    const downsDir = new URL('../api/src/database/migration/scripts/down/', import.meta.url);
    const readDown = (file: string) => {
      const path = new URL(file, downsDir);
      if (!existsSync(path)) throw new Error(`down ausente: ${file}`);
      return readFileSync(path, 'utf8').replace(/\r\n/gu, '\n');
    };
    const schemaFingerprint = async () => (await admin.query<{ n: string }>(
      `SELECT pg_catalog.md5(pg_catalog.string_agg(c.relname || ':' || c.relkind::text, ',' ORDER BY c.relname))::text AS n
         FROM pg_catalog.pg_class AS c WHERE c.relnamespace = 'public'::regnamespace`)).rows[0]!.n;

    it('psql sem BEGIN (cada comando na sua transação) → recusa antes de mudar; o arquivo inteiro numa mensagem só (BEGIN … ROLLBACK) → a guarda deixa passar', async () => {
      const before = await schemaFingerprint();
      for (const [file, code] of DOWNS) {
        const downSql = readDown(file);
        // Mensagem única com BEGIN e ROLLBACK (antes recusada pela guarda do relógio): a guarda passa — o down roda (ou
        // recusa por OUTRO motivo, como migração posterior aplicada) e nada fica gravado.
        const single = await runDownInSingleMessage(admin, downSql);
        expect(single?.message ?? 'rodou e foi desfeito', file).not.toMatch(/NOT_IN_TRANSACTION/u);
        // Comando a comando (o marcador numa transação, o resto noutra): recusa com o código do arquivo.
        const refused = await runDownStatementByStatement(admin, downSql);
        expect([refused.code, refused.message], file).toEqual(['P0001', code]);
      }
      expect(await schemaFingerprint()).toBe(before);
      const open = await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
      expect(open.rows[0]!.n).toBe(0);
    }, 120_000);
  });
});