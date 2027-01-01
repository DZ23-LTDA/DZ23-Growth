import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type typescript from 'typescript';
import { describe, expect, it } from 'vitest';

import { InMemoryStockLedgerRepository, StockLedgerService, businessEndOfDay } from '../api/src/inventory/ledger/index.js';
import { InMemoryLotRepository, LotService } from '../api/src/inventory/lots/index.js';
import { PosSalesReportService, posSalesReportCsv } from '../api/src/pos/reports/index.js';
import { quoteLinkExpiry } from '../api/src/sales/quote-share.service.js';
import { salesTimeZoneOf } from '../api/src/sales/sales.service.js';

import type { PosReportSaleRow, PosSalesReportReadQuery, PosSalesReportReader } from '../api/src/pos/reports/index.js';

// Mesmo carregamento de `f5-sem-segunda-conexao.test.ts` (sem passar o compilador pelo transformador do vite).
const ts = createRequire(import.meta.url)('typescript') as typeof typescript;

/*
 * FUSO-EMPRESA (R-F6-31, P-O16-01), sem banco:
 *   1. VIGIA do levantamento: nenhum arquivo do backend usa fuso fixo fora da lista abaixo. Desde a FUSO-3 a lista só tem
 *      regra de OUTRO fuso (banco, fiscal, pessoa) e a definição do padrão; cada linha diz qual. Uso novo → este teste falha: use `readCompanyTimeZone` + `businessToday`/`businessDateOf`.
 *   2. o serviço do caixa, o CSV, os lotes e o link do orçamento usam o fuso que recebem.
 * A virada do dia no Postgres real está em `fuso-empresa.integration.test.ts`. Dados SINTETICOS.
 */
const FIXED_ZONE_ALLOWED: Readonly<Record<string, string>> = {
  // --- a definição única do padrão (empresa sem fuso gravado); todo o resto importa a constante ---
  'shared/src/business-date.ts': 'define o padrão do produto: a empresa sem fuso gravado',
  // --- regra de OUTRO fuso: banco e Pix ---
  'shared/src/ofx.ts': 'dia do banco: o extrato traz a hora do banco (ADR-0002 §2.1-4)',
  'api/src/payments/pix-bcb/pix-bcb.adapter.ts': 'dia do Pix: o Banco Central conta o vencimento da cobrança em Brasília',
  'api/src/payments/webhooks/payment-webhook.service.ts': 'data pura do provedor de pagamento: meio-dia de Brasília cai no mesmo dia em todo fuso do Brasil',
  // --- regra de OUTRO fuso: fiscal ---
  'api/src/fiscal/archive/archive.repository.ts': 'guarda do XML: prazo legal por dia civil de Brasília (mudar poderia liberar a exclusão antes)',
  'api/src/fiscal/archive/archive.service.ts': 'guarda do XML: prazo legal por dia civil de Brasília (mudar poderia liberar a exclusão antes)',
  'api/src/fiscal/delivery/batch-export.service.ts': 'fiscal: mês máximo do pacote da contabilidade no calendário da SEFAZ (Brasília)',
  'api/src/fiscal/delivery/delivery-message.ts': 'a mensagem escreve "horário de Brasília" ao lado da hora',
  'api/src/fiscal/events/void-numbers-rules.ts': 'fiscal: cronograma da SEFAZ, em horário de Brasília',
  'api/src/fiscal/manifest/mdfe-events.service.ts': 'fiscal: leiaute do MDF-e (dtEnc)',
  // --- regra de OUTRO fuso: a conta e a assinatura do próprio DZ23, sem empresa ---
  'api/src/auth/account-flows/password-reset-email.dispatcher.ts': 'o e-mail da conta escreve "horário de Brasília" ao lado da hora',
  'api/src/billing/subscriptions/subscription.service.ts': 'data da assinatura do DZ23: contrato com a plataforma, no calendário de Brasília',
  // --- regra de OUTRO fuso: o da pessoa ---
  'api/src/plugins/public-profile.ts': 'fuso da PESSOA (preferência do perfil), não o da empresa',
  'api/src/users/repositories/user.persistence.ts': 'fuso da PESSOA (preferência do perfil), não o da empresa',
};
/** Chamadas SEM o fuso (caem no padrão de Brasília sem avisar): arquivo → a regra de outro fuso. */
const IMPLICIT_DEFAULT_ALLOWED: Readonly<Record<string, string>> = {
  'api/src/banking/open-finance/http.ts': 'dia do banco: extrato com hora do Open Finance (ADR-0002 §2.3)',
  'api/src/fiscal-reference/fiscal-reference.import.ts': 'tabelas fiscais nacionais, sem empresa: vigência em Brasília',
  'api/src/integrations/health/providers/bcb-sgs.health.ts': 'mês do índice do Banco Central, sem empresa: Brasília',
  'shared/src/boleto.ts': 'fator de vencimento do boleto: calendário da FEBRABAN (Brasília)',
};
const ZONE_ARGUMENT: Readonly<Record<string, number>> = { businessToday: 2, businessDateOf: 2, businessHourOf: 2, localTimeOf: 2, msUntilNextBusinessDay: 2, zonedInstant: 3 };

const root = fileURLToPath(new URL('../', import.meta.url));

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return name === 'node_modules' || name === 'dist' ? [] : sources(path);
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Textos do código (nunca comentário) com o fuso de Brasília escrito, e as chamadas a `todayInBrazil`. */
function fixedZoneUses(): { literals: Set<string>; brazil: Set<string>; implicit: Set<string> } {
  const implicit = new Set<string>();
  const literals = new Set<string>();
  const brazil = new Set<string>();
  for (const path of [...sources(join(root, 'api/src')), ...sources(join(root, 'shared/src'))]) {
    const name = relative(root, path).replaceAll('\\', '/');
    const text = readFileSync(path, 'utf8');
    if (!/Sao_Paulo|-03:00|OffsetHours|todayInBrazil|business(?:Today|DateOf|HourOf)|localTimeOf|msUntilNextBusinessDay|zonedInstant/u.test(text)) continue;
    const visit = (node: typescript.Node): void => {
      const literal = ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) ? node.text : null;
      // Texto de mensagem ou de documentação que só CITA o fuso não conta: o valor usado é o texto inteiro ou o fim de um instante.
      if (literal !== null && (literal === 'America/Sao_Paulo' || /AT TIME ZONE 'America\/Sao_Paulo'/u.test(literal) || /T\d{2}:\d{2}:\d{2}(?:\.\d+)?-03:00$/u.test(literal))) literals.add(name);
      if (ts.isIdentifier(node) && node.text === 'brasiliaOffsetHours') literals.add(name);
      if (ts.isIdentifier(node) && node.text === 'todayInBrazil') brazil.add(name);
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length < (ZONE_ARGUMENT[node.expression.text] ?? 0)) implicit.add(name);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true));
  }
  return { literals, brazil, implicit };
}

describe('FUSO-EMPRESA: vigia do levantamento', () => {
  const { literals, brazil, implicit } = fixedZoneUses();

  it('fuso fixo no código só nos lugares da lista, e a lista não tem linha velha', () => {
    expect([...literals].sort()).toEqual(Object.keys(FIXED_ZONE_ALLOWED).sort());
  });

  it('a função fixa de Brasília (`todayInBrazil`) não existe mais', () => {
    expect([...brazil]).toEqual([]);
  });

  it('chamada sem o fuso (padrão calado) só nos lugares da lista', () => {
    expect([...implicit].sort()).toEqual(Object.keys(IMPLICIT_DEFAULT_ALLOWED).sort());
  });
});

const SCOPE = { tenantId: 'inquilino-SINTETICO', companyId: 'empresa-SINTETICO', businessUnitIds: [] };
const saleAt = (createdAt: string): PosReportSaleRow => ({
  id: 'venda-SINTETICO', createdAt, businessDate: '2026-12-09', status: 'concluida', ownerId: 'u-1', operator: 'Ana SINTETICO', vendor: null, clientId: null, terminalId: null, terminalName: null,
  shiftId: 'turno-SINTETICO', totalCents: 1000, discountCents: 0, changeCents: 0,
});

describe('relatório do caixa no fuso da empresa', () => {
  function reader(businessTimeZone?: PosSalesReportReader['businessTimeZone']): PosSalesReportReader & { queries: PosSalesReportReadQuery[] } {
    const queries: PosSalesReportReadQuery[] = [];
    return { queries, ...(businessTimeZone ? { businessTimeZone } : {}), async read(_scope, query) { queries.push(query); return { kind: 'ok', sales: [saleAt('2026-12-10T04:30:00.000Z')], items: [], payments: [] }; } };
  }
  const period = { from: '2026-12-09', to: '2026-12-09' };
  const viewer = { actorId: 'u-1', ownOnly: false };

  it('o fuso lido vai para a consulta, para a resposta e para a hora do CSV', async () => {
    const source = reader(async () => 'America/Rio_Branco');
    const service = new PosSalesReportService({ reader: source });
    expect((await service.report(SCOPE, period, viewer)).timeZone).toBe('America/Rio_Branco');
    expect((await service.csv(SCOPE, period, viewer)).body).toContain('09/12/2026 23:30;');
    expect(source.queries.map((query) => query.timeZone)).toEqual(['America/Rio_Branco', 'America/Rio_Branco']);
  });

  it('leitor sem fuso (memória): o padrão, com o CSV de sempre; fuso ilegível sobe o erro, nunca vira São Paulo calado', async () => {
    expect((await new PosSalesReportService({ reader: reader() }).report(SCOPE, period, viewer)).timeZone).toBe('America/Sao_Paulo');
    expect(posSalesReportCsv([saleAt('2026-12-10T04:30:00.000Z')], [])).toContain('10/12/2026 01:30;');
    const broken = reader(async () => { throw Object.assign(new Error('fuso'), { code: 'BUSINESS_TIME_ZONE_INVALID' }); });
    await expect(new PosSalesReportService({ reader: broken }).report(SCOPE, period, viewer)).rejects.toMatchObject({ code: 'BUSINESS_TIME_ZONE_INVALID' });
    expect(broken.queries).toEqual([]);
  });
});

describe('estoque e orçamento no fuso da empresa', () => {
  it('fim do dia do lote: a meia-noite de cada fuso (Noronha 02h, São Paulo 03h, Manaus 04h, Rio Branco 05h em UTC)', () => {
    expect(['America/Noronha', 'America/Sao_Paulo', 'America/Manaus', 'America/Rio_Branco'].map((zone) => businessEndOfDay('2026-12-09', zone)))
      .toEqual(['02', '03', '04', '05'].map((hour) => `2026-12-10T${hour}:00:00.000Z`));
  });

  it('link do orçamento: até o último instante do dia da validade na empresa', () => {
    const now = new Date('2026-12-01T12:00:00.000Z');
    expect(quoteLinkExpiry('2026-12-09', now, 'America/Rio_Branco')?.toISOString()).toBe('2026-12-10T04:59:59.999Z');
    expect(quoteLinkExpiry('2026-12-09', now)?.toISOString()).toBe('2026-12-10T02:59:59.999Z');
  });

  it('aviso de validade do sino: "vence hoje" até a meia-noite da empresa, com o relógio injetado', async () => {
    const scope = { tenantId: 'inquilino-SINTETICO', companyId: 'empresa-SINTETICO' };
    const memory = new InMemoryStockLedgerRepository();
    const [product, location] = ['10000000-0000-4000-8000-0000000000f1', '20000000-0000-4000-8000-0000000000f1'];
    memory.seedProduct(scope, { productId: product, name: 'Iogurte SINTETICO', tracksLots: true, tracksExpiry: true });
    memory.seedLocation(scope, { id: location, code: 'PRINCIPAL', isDefaultForSales: true });
    const ledger = new StockLedgerService<unknown>(memory, { now: () => new Date('2026-12-01T12:00:00.000Z') });
    const [entry] = await memory.transaction((tx) => ledger.post(tx, scope, 'teste', [{
      kind: 'entry', productId: product, locationId: location, lotId: null, newLot: { code: 'L1', expiresOn: '2026-12-09' }, qtyMilli: 1_000, valueCents: 100,
      origin: { kind: 'teste', id: 'e1' }, effectKey: 'teste:e1', reason: 'Entrada SINTETICO',
    }]));
    const lots = Object.assign(new InMemoryLotRepository(memory), { businessTimeZone: async () => 'America/Rio_Branco' });
    await lots.transaction((tx) => lots.insertExpiryAlert(tx, scope, 'teste', { id: '30000000-0000-4000-8000-0000000000f1', lotId: entry!.lotId!, productId: product,
      thresholdDays: 0, expiresOn: '2026-12-09', onHandMilli: 1_000, businessDate: '2026-12-09' }));
    const daysLeft = async (at: string) => (await new LotService<unknown>({ repository: lots, transaction: (_scope, work) => lots.transaction(work), auditTransaction: () => undefined, now: () => new Date(at) })
      .expiryAlerts(scope, { locationIds: [location], limit: 5 })).alerts.map((alert) => alert.daysLeft);
    expect(await daysLeft('2026-12-10T04:30:00.000Z')).toEqual([0]);
    expect(await daysLeft('2026-12-10T05:30:00.000Z')).toEqual([-1]);
  });

  it('Vendas lê o fuso na transação aberta de quem chama (nunca outra conexão)', async () => {
    const seen: unknown[] = [];
    const store = { businessTimeZone: async (_scope: unknown, tx?: unknown) => { seen.push(tx); return 'America/Manaus'; } };
    const tx = { transacao: 'SINTETICA' };
    expect(await salesTimeZoneOf(store, SCOPE, tx)).toBe('America/Manaus');
    expect(await salesTimeZoneOf({}, SCOPE)).toBe('America/Sao_Paulo');
    expect(seen).toEqual([tx]);
  });
});
