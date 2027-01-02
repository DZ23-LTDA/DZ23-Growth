import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { postgresFiscalOriginSources } from '../api/src/fiscal/origins/origin-sources.js';
import { postgresStoreNoticeReader } from '../api/src/fiscal/payment-integration/store-notice.js';
import { PostgresTefRepository, TefService, linkTefToSale, lockApprovedTefForSale, postgresTefBackend } from '../api/src/pos/tef/index.js';
import { validEnv } from './helpers/env.js';
import { cleanupEstoqueTenant, createBusinessUnit, createTenantWithCompanies, type EstoqueScope } from './helpers/f5-estoque-integracao.js';
import { describeWithIntegrationDatabase } from './helpers/integration-database.js';

import type { DatabaseTransaction } from '../api/src/database/index.js';
import type { CardAuthorization, CardTerminalProvider } from '../api/src/pos/tef/index.js';

/*
 * FISCAL-LOJA (F1) no Postgres real: a nota da venda do caixa lê a venda e a cobrança da maquininha em qualquer unidade da empresa, só as desta
 * empresa, e só diz "integrado" com a autorização de um provedor que não é o simulador. Migração 20261228000350: a coluna é gravada uma vez, na
 * aprovação; up → down → up; o down recusa com dado.
 */
const appUrl = process.env.TENANT_DATABASE_INTEGRATION_URL;
const migrationUrl = process.env.TENANT_MIGRATION_DATABASE_INTEGRATION_URL;
const describeWithDatabase = describeWithIntegrationDatabase(['TENANT_DATABASE_INTEGRATION_URL', 'TENANT_MIGRATION_DATABASE_INTEGRATION_URL']);
const scripts = new URL('../api/src/database/migration/scripts/', import.meta.url);
const upSql = readFileSync(new URL('20261228000350_loja_credenciadora_do_cartao.sql', scripts), 'utf8');
const downSql = readFileSync(new URL('down/20261228000350_loja_credenciadora_do_cartao.sql', scripts), 'utf8');
const CREDENCIADORA = '11222333000181';
const OWNER = 'operadora-1';

/** Maquininha SINTETICA: aprova tudo, em memória; `id` diz quem ela finge ser. */
function maquininha(id: string, acquirerCnpj: string | null): CardTerminalProvider {
  const seen = new Map<string, CardAuthorization>();
  const change = (ref: string, patch: Partial<CardAuthorization>) => {
    const found = [...seen.entries()].find(([, entry]) => entry.transactionRef === ref)!;
    seen.set(found[0], { ...found[1], ...patch });
    return seen.get(found[0])!;
  };
  return {
    id, isSimulator: true,
    async authorize(input) {
      seen.set(input.idempotencyKey, { status: 'aprovada', transactionRef: `ref-${randomUUID()}`, amountCents: input.amountCents, nsu: '123456', authorizationCode: 'AUT123',
        brand: 'VISA', cardLast4: '1234', acquirerCnpj, declineReason: null, confirmed: false });
      return seen.get(input.idempotencyKey)!;
    },
    status: async ({ idempotencyKey }) => seen.get(idempotencyKey) ?? null,
    confirm: async ({ transactionRef }) => change(transactionRef, { confirmed: true }),
    cancel: async ({ transactionRef }) => change(transactionRef, { status: 'cancelada' }),
  };
}

describeWithDatabase('FISCAL-LOJA: pagamento integrado na nota do caixa (Postgres real)', () => {
  const admin = new Client({ connectionString: migrationUrl });
  const app = new Client({ connectionString: appUrl });
  let database: DatabaseService;
  let tenantId = '';
  let scopes: EstoqueScope[] = [];
  const caixas: Array<{ scope: EstoqueScope; unit: string; terminal: string; shift: string }> = [];

  async function asApp<T>(caixa: { scope: EstoqueScope; unit: string }, work: () => Promise<T>): Promise<T> {
    await app.query('BEGIN');
    try {
      await app.query("SELECT set_config('dz23.tenant_id', $1, true), set_config('dz23.company_id', $2, true), set_config('dz23.business_unit_ids', $3, true)",
        [caixa.scope.tenantId, caixa.scope.companyId, caixa.unit]);
      const result = await work();
      await app.query('COMMIT');
      return result;
    } catch (error) {
      await app.query('ROLLBACK');
      throw error;
    }
  }

  const venda = async (caixa: (typeof caixas)[number], totalCents: number, extra: { changeCents?: number; status?: string } = {}) => {
    const id = randomUUID();
    await asApp(caixa, () => app.query(
      `INSERT INTO public.pos_sales (id, tenant_id, company_id, register_id, business_unit_id, discount_cents, subtotal_cents, total_cents, change_cents, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 0, $6, $6, $7, $8, $9)`,
      [id, caixa.scope.tenantId, caixa.scope.companyId, caixa.shift, caixa.unit, totalCents, extra.changeCents ?? 0, extra.status ?? 'concluida', OWNER]));
    return id;
  };

  const cobrar = async (caixa: (typeof caixas)[number], provider: CardTerminalProvider, amountCents: number, saleId?: string) => {
    const service = new TefService({ backend: postgresTefBackend(database), provider });
    const scope = { ...caixa.scope, businessUnitIds: [caixa.unit] };
    const { transaction } = await service.start({ scope, actorId: OWNER, ownOnly: false, audit: async () => undefined },
      { terminalId: caixa.terminal, shiftId: caixa.shift, cartRef: `carrinho-${randomUUID()}`, method: 'credito', installments: 1, amountCents }, `chave-${randomUUID()}`);
    expect(transaction.status).toBe('aprovada');
    if (saleId) {
      await database.withTenantScope(scope, async (tx) => {
        const repository = new PostgresTefRepository();
        const row = await lockApprovedTefForSale(repository, tx, scope, { transactionId: transaction.id, shiftId: caixa.shift, method: 'credito', installments: 1, amountCents });
        await linkTefToSale(repository, tx, scope, row, saleId, OWNER);
      });
    }
    return transaction.id;
  };

  /** A mesma transação da nota: inquilino e empresa, sem unidade nenhuma. */
  const naNota = <T>(scope: EstoqueScope, work: (tx: DatabaseTransaction, sources: ReturnType<typeof postgresFiscalOriginSources>) => Promise<T>) =>
    database.withTenantScope(scope, (tx) => work(tx, postgresFiscalOriginSources(database)));

  beforeAll(async () => {
    await admin.connect();
    await app.connect();
    database = new DatabaseService(ConfigService.fromEnv(validEnv({ DATABASE_URL: appUrl, DATABASE_POOL_MAX: '4', DATABASE_CONNECTION_TIMEOUT: '15000', DATABASE_STATEMENT_TIMEOUT: '15000' })));
    ({ tenantId, scopes } = await createTenantWithCompanies(admin, 'loja-f1', 2));
    for (const scope of [scopes[0]!, scopes[0]!, scopes[1]!]) {
      const code = `L${randomUUID().slice(0, 6)}`.toUpperCase();
      const caixa = { scope, unit: await createBusinessUnit(admin, scope, code), terminal: randomUUID(), shift: randomUUID() };
      await asApp(caixa, async () => {
        await app.query(`INSERT INTO public.pos_terminals (id, tenant_id, company_id, business_unit_id, name, code, created_by, updated_by) VALUES ($1, $2, $3, $4, 'Terminal SINTETICO', $5, 'teste', 'teste')`,
          [caixa.terminal, scope.tenantId, scope.companyId, caixa.unit, `CX-${code}`]);
        await app.query(`INSERT INTO public.pos_cash_registers (id, tenant_id, company_id, business_unit_id, terminal_id, operator, status, initial_amount_cents, opened_at, created_by)
          VALUES ($1, $2, $3, $4, $5, 'Operadora SINTETICO', 'aberto', 0, now(), $6)`, [caixa.shift, scope.tenantId, scope.companyId, caixa.unit, caixa.terminal, OWNER]);
      });
      caixas.push(caixa);
    }
  }, 120_000);

  afterAll(async () => {
    if (tenantId) await cleanupEstoqueTenant(admin, tenantId, scopes.map((scope) => scope.companyId));
    await database?.shutdown().catch(() => undefined);
    await app.end();
    await admin.end();
  });

  it('a nota vê a situação e o troco da venda de qualquer unidade da empresa', async () => {
    for (const caixa of caixas.slice(0, 2)) {
      const feita = await venda(caixa, 5_000, { changeCents: 700 });
      const cancelada = await venda(caixa, 5_000, { status: 'cancelada' });
      expect(await naNota(caixa.scope, async (tx, sources) => [await sources.posSaleStatus!(tx, caixa.scope, feita), await sources.posSaleChange!(tx, caixa.scope, feita),
        await sources.posSaleStatus!(tx, caixa.scope, cancelada)])).toEqual(['concluida', 700, 'cancelada']);
    }
  });

  it('a venda e a cobrança de outra empresa do mesmo inquilino não aparecem', async () => {
    const outra = caixas[2]!;
    const id = await venda(outra, 5_000, { changeCents: 700 });
    await cobrar(outra, maquininha('provedor-sintetico', CREDENCIADORA), 5_000, id);
    const ler = (scope: EstoqueScope) => naNota(scope, async (tx, sources) => [await sources.posSaleStatus!(tx, scope, id), await sources.posSaleChange!(tx, scope, id),
      (await sources.posCardCharges!(tx, scope, id)).length]);
    expect(await ler(scopes[0]!)).toEqual([null, 0, 0]);
    expect(await ler(outra.scope)).toEqual(['concluida', 700, 1]);
  });

  it('a leitura devolve a transação às unidades de antes', async () => {
    const caixa = caixas[0]!;
    const id = await venda(caixa, 1_000);
    for (const units of [[], [caixa.unit]]) {
      const after = await database.withTenantScope({ ...caixa.scope, businessUnitIds: units }, async (tx) => {
        const sources = postgresFiscalOriginSources(database);
        await sources.posSaleStatus!(tx, caixa.scope, id);
        await sources.posCardCharges!(tx, caixa.scope, id);
        return (await tx.execute(sql`SELECT current_setting('dz23.business_unit_ids', true) AS units`)).rows[0]!.units;
      });
      expect(after ?? '').toBe(units.join(','));
    }
  });

  it('a nota lê a cobrança autorizada por provedor ligado e presa à venda, e diz quando falta o CNPJ da credenciadora', async () => {
    const caixa = caixas[0]!;
    const id = await venda(caixa, 9_000);
    await cobrar(caixa, maquininha('provedor-sintetico', CREDENCIADORA), 3_000, id);
    await cobrar(caixa, maquininha('provedor-sintetico', null), 2_000, id);
    await cobrar(caixa, maquininha('simulador', CREDENCIADORA), 4_000, id);
    await cobrar(caixa, maquininha('provedor-sintetico', CREDENCIADORA), 1_000);
    expect(await naNota(caixa.scope, (tx, sources) => sources.posCardCharges!(tx, caixa.scope, id)))
      .toEqual([{ method: 'credito', amountCents: 3_000, acquirerCnpj: CREDENCIADORA, authorizationCode: 'AUT123' },
        { method: 'credito', amountCents: 2_000, acquirerCnpj: null, authorizationCode: 'AUT123' }]);
  });

  it('a cobrança em desfazimento e a que não está mais aprovada ficam fora da nota', async () => {
    const caixa = caixas[0]!;
    const provider = maquininha('provedor-sintetico', CREDENCIADORA);
    const id = await venda(caixa, 6_000);
    const cobranca = await cobrar(caixa, provider, 6_000, id);
    const scope = { ...caixa.scope, businessUnitIds: [caixa.unit] };
    const naVenda = () => naNota(caixa.scope, async (tx, sources) => (await sources.posCardCharges!(tx, caixa.scope, id)).length);
    const situacao = async () => (await admin.query('SELECT status, pending_operation FROM public.pos_card_transactions WHERE id = $1', [cobranca])).rows[0];
    expect(await naVenda()).toBe(1);
    // O pedido que o cancelamento da venda grava (F5-D3); a maquininha é chamada depois.
    const repository = new PostgresTefRepository();
    await database.withTenantScope(scope, async (tx) => {
      const row = (await repository.lock(tx, scope, cobranca))!;
      expect(await repository.update(tx, scope, row.id, row.version, { pendingOperation: 'cancelamento', cancelIdempotencyKey: `chave-${randomUUID()}`,
        cancelFingerprint: 'a'.repeat(64), cancelReason: 'Venda cancelada SINTETICO' }, OWNER)).not.toBeNull();
    });
    expect(await situacao()).toEqual({ status: 'aprovada', pending_operation: 'cancelamento' });
    expect(await naVenda()).toBe(0);
    await new TefService({ backend: postgresTefBackend(database), provider }).completeSaleCancellation({ scope, actorId: OWNER, ownOnly: false, audit: async () => undefined }, cobranca);
    expect(await situacao()).toMatchObject({ status: 'cancelada' });
    expect(await naVenda()).toBe(0);
  });

  it('o aviso à loja lê o estabelecimento e o perfil fiscal da própria empresa, sem unidade na sessão', async () => {
    const erros: unknown[] = [];
    const ler = (scope: EstoqueScope, now: string) => postgresStoreNoticeReader(database, { now: () => new Date(now) }, { error: (payload) => { erros.push(payload); } })(scope);
    await admin.query(`INSERT INTO public.company_establishments (tenant_id, company_id, is_head_office, name, cnpj, uf, time_zone, created_by)
      VALUES ($1, $2, true, 'Loja SINTETICO', $3, 'GO', 'America/Sao_Paulo', 'teste')`, [tenantId, scopes[0]!.companyId, CREDENCIADORA]);
    expect(await ler(scopes[0]!, new Date().toISOString())).toMatchObject([{ uf: 'GO', source: { label: 'IN 1.608/2025-GSE' } }]);
    expect(await ler(scopes[1]!, new Date().toISOString())).toEqual([]);
    expect(erros).toEqual([]);
  });

  it('o CNPJ gravado na aprovação não muda nem some, e não entra depois dela', async () => {
    const caixa = caixas[0]!;
    const com = await cobrar(caixa, maquininha('provedor-sintetico', CREDENCIADORA), 1_100);
    const sem = await cobrar(caixa, maquininha('provedor-sintetico', null), 1_200);
    for (const [id, valor] of [[com, '99888777000166'], [com, null], [sem, CREDENCIADORA]] as const) {
      await expect(asApp(caixa, () => app.query('UPDATE public.pos_card_transactions SET acquirer_cnpj = $2 WHERE id = $1', [id, valor]))).rejects.toMatchObject({ code: '42501', message: 'POS_TEF_IMMUTABLE' });
    }
  });

  it('down recusa com dado; up → down → up volta ao mesmo desenho', async () => {
    await admin.query('BEGIN');
    try {
      await admin.query('SAVEPOINT recusa');
      await expect(admin.query(downSql)).rejects.toThrow(/DZ23_LOJA_CREDENCIADORA_DOWN_COM_DADOS/u);
      await admin.query('ROLLBACK TO SAVEPOINT recusa');
      await admin.query('ALTER TABLE public.pos_card_transactions DISABLE TRIGGER USER');
      await admin.query('ALTER TABLE public.pos_card_transactions NO FORCE ROW LEVEL SECURITY');
      await admin.query('UPDATE public.pos_card_transactions SET acquirer_cnpj = NULL');
      await admin.query('ALTER TABLE public.pos_card_transactions FORCE ROW LEVEL SECURITY');
      await admin.query('ALTER TABLE public.pos_card_transactions ENABLE TRIGGER USER');
      const shape = async () => (await admin.query(`SELECT (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.pos_card_transactions'::regclass AND attname = 'acquirer_cnpj' AND NOT attisdropped) AS coluna,
        (SELECT count(*)::int FROM pg_trigger WHERE tgname = 'trg_pos_card_transactions_acquirer') AS gatilho, (SELECT count(*)::int FROM pg_proc WHERE proname = 'pos_card_transactions_acquirer_guard') AS funcao`)).rows[0];
      await admin.query(downSql);
      expect(await shape()).toEqual({ coluna: 0, gatilho: 0, funcao: 0 });
      await admin.query(upSql);
      expect(await shape()).toEqual({ coluna: 1, gatilho: 1, funcao: 1 });
    } finally {
      await admin.query('ROLLBACK');
    }
  });
});
