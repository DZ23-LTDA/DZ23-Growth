import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createSalePricePort, inMemoryFiscalOriginSources, liveSaleEmitter } from '../api/src/fiscal/origins/index.js';
import { ProviderError } from '../api/src/fiscal/providers/index.js';
import { OpenNotasV2Adapter } from '../api/src/fiscal/providers/open-notas/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { salesServiceChargePort } from '../api/src/recurring-contracts/contract-charges.js';
import { ContractsService, inMemoryContractsStore } from '../api/src/recurring-contracts/contracts.service.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { startOpenNotasSimulator, type OpenNotasSimulator } from '../scripts/simuladores/open-notas-simulador.js';
import { catalogRepository, officialCodeLookup, operationFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFSE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';
import { TRAVA_FECHADA } from './helpers/r27-trava.js';

import type { FiscalEnvironment, FiscalProviderId } from '../api/src/fiscal/providers/index.js';
import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SalesDocumentCommand } from '../api/src/sales/sales.service.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27, REV-B6, achados 2 e 8: quem confirma a venda sabe ANTES se o emissor aceita a nota. O emissor é o simulador, por HTTP, com o adaptador
 * de verdade; o roteador só escolhe a conexão. Dados SINTETICOS.
 */
const SCOPE = { tenantId: 'tenant-SINTETICO-a2', companyId: 'company-SINTETICO-a2' };
const CNPJ = '11222333000181';
const NAO_DECLARA = 'chave-nao-declara-SINTETICO';
const DECLARA = 'chave-declara-SINTETICO';
const HOJE = '2027-03-04';
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }), check: () => ({ open: true }) };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };

let simulator: OpenNotasSimulator;
let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let titulos: RecordingReceivablesPort;
let seq = 0;

beforeAll(async () => { simulator = await startOpenNotasSimulator({ tenants: [{ apiKey: NAO_DECLARA, cnpj: CNPJ, emissorAnterior: true }, { apiKey: DECLARA, cnpj: CNPJ, pedidosEmAberto: ['pis_cofins_opcional'] }] }); });
afterAll(async () => { await simulator.close(); });

interface Emissor { apiKey?: string; baseUrl?: string; providerId?: FiscalProviderId; erro?: Error; ambiente?: FiscalEnvironment }

function porta(emissor: Emissor, gates: ReleaseGates = ABERTA, hoje = HOJE) {
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
  const rules = catalogRepository();
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], SCOPE);
  const baseUrl = emissor.baseUrl ?? simulator.url;
  const client = new OpenNotasV2Adapter({ mode: 'simulador', baseUrl });
  const emitter = liveSaleEmitter(() => ({
    async forIssue(scope, input) {
      if (emissor.erro) throw emissor.erro;
      // Como o roteador de verdade: modelo que o emissor não faz nem chega à conexão.
      if (!client.capabilities().documentTypes.includes(input.type)) throw new ProviderError('FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE');
      // O ambiente pedido pelo teste é o da rota; a conexão continua a do simulador.
      return { client: client as never, providerId: emissor.providerId ?? 'open_notas_br', environment: emissor.ambiente ?? 'simulacao',
        context: { ...scope, establishmentId: input.establishmentId, emitterCnpj: CNPJ, environment: 'simulacao', credential: { apiKey: emissor.apiKey ?? NAO_DECLARA, baseUrl, connectionRef: 'conexao-SINTETICO' } } };
    },
  }));
  return createSalePricePort<unknown>({
    sources: inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows }), drafts: h.drafts,
    preview: new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock }),
    profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates, emitter,
  });
}

const vendas = (emissor: Emissor, gates?: ReleaseGates, hoje = HOJE) => new SalesService<unknown>({
  store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
  receivables: titulos as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje, price: porta(emissor, gates, hoje),
});
type Extra = Partial<SalesDocumentCommand> & { expectedTotalCents?: number; acknowledgeFiscalBlock?: { readinessHash: string } };
const pedido = (extra: Extra = {}) => ({ kind: 'venda' as const, idempotencyKey: `chave-${(seq += 1)}`, partyId: h.cliente.id, issueDate: HOJE, items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], ...extra });
const servico = () => ({ items: [{ itemId: h.suporte.id, quantity: '1', unitPriceCents: 100_000 }] });
type Recusa = Error & { code?: string; statusCode?: number; details?: { readinessHash: string; reasons: Array<{ code: string; model: string; message: string; nextStep: string }> } };
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Recusa) => error);
const pedidos = () => simulator.requests.length;

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  titulos = new RecordingReceivablesPort(SCOPE);
  regraDoServico('nfse_nacional');
});

function regraDoServico(documentType: 'nfse' | 'nfse_nacional') {
  h.context.state.operations.set(NFSE_RULE, operationFor({ id: NFSE_RULE, name: 'Serviço SINTETICO', documentType, cfopInternal: null, cfopInterstate: null, cfopExport: null,
    icms: { cst: null }, pisCofins: { cst: '01' }, iss: { lc116: '0107', ratePpm: 50_000, retained: false }, ibsCbs: REFORMA }));
}

describe('venda de mercadoria do regime normal em 2027', () => {
  it('emissor que não declara a NF-e sem PIS e COFINS: avisa antes e nada é cobrado; ciente, a venda sai', async () => {
    const corpo = pedido();
    const recusa = await erro(vendas({}).create(h.salesContext(), corpo));
    expect(recusa).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', statusCode: 409, details: { reasons: [{ code: 'FISCAL_EMITTER_NOT_READY', model: 'nfe' }] } });
    const [motivo] = recusa.details!.reasons;
    expect(motivo!.message).toBe('A nota desta venda não vai sair: o PIS e a COFINS acabaram, e o emissor de notas ainda não informou que aceita a nota sem eles.');
    expect(motivo!.nextStep).toMatch(/contador/u);
    expect((await h.salesRepository.list(SCOPE, { kind: 'venda' })).total).toBe(0);
    const venda = await vendas({}).create(h.salesContext(), { ...corpo, acknowledgeFiscalBlock: { readinessHash: recusa.details!.readinessHash } });
    expect(venda.totals.totalCents).toBe(100_000);
  });

  it('emissor que declara: nenhum aviso', async () => {
    const venda = await vendas({ apiKey: DECLARA }).create(h.salesContext(), pedido());
    expect((await titulos.statusForSale(SCOPE, venda.id)).map((row) => row.amountCents)).toEqual([100_000]);
  });

  it('orçamento e pedido não param no aviso, porque nada é cobrado; virar venda para', async () => {
    const orcamento = await vendas({}).create(h.salesContext(), { ...pedido(), kind: 'orcamento' });
    const recusa = await erro(vendas({}).convert(h.salesContext(), orcamento.id, { to: 'venda', idempotencyKey: `chave-${(seq += 1)}` }));
    expect(recusa).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', details: { reasons: [{ code: 'FISCAL_EMITTER_NOT_READY' }] } });
  });

  it('emissor fora do ar: diz que não deu para confirmar, sem afirmar que a nota não sai', async () => {
    const recusa = await erro(vendas({ baseUrl: 'http://127.0.0.1:9' }).create(h.salesContext(), pedido()));
    expect(recusa.details!.reasons).toMatchObject([{ code: 'FISCAL_EMITTER_UNCONFIRMED', message: 'Não deu para confirmar agora se o emissor aceita a nota desta venda.' }]);
  });

  it('emissor não ligado: diz onde ligar', async () => {
    const recusa = await erro(vendas({ erro: new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED') }).create(h.salesContext(), pedido()));
    expect(recusa.details!.reasons).toMatchObject([{ code: 'FISCAL_PROVIDER_NOT_CONNECTED', model: 'nfe', nextStep: expect.stringMatching(/^Ligue o emissor em Configurações fiscais\./u) }]);
  });

  it('falha que não é do emissor sobe como ela é', async () => {
    await expect(vendas({ erro: new Error('leitura caiu SINTETICO') }).create(h.salesContext(), pedido())).rejects.toThrow('leitura caiu SINTETICO');
  });

  it('a liberação aberta para outro emissor ou outro modo de preço não serve: avisa', async () => {
    const aberta: ReleaseGates = { ...ABERTA, check: (question) => (question.provider === 'open_notas_br' && question.priceMode === 'inclui' ? { open: true } : TRAVA_FECHADA.check(question)) };
    expect((await vendas({ apiKey: DECLARA }, aberta).create(h.salesContext(), pedido())).totals.totalCents).toBe(100_000);
    const recusa = await erro(vendas({ providerId: 'focus_nfe' }, aberta).create(h.salesContext(), pedido()));
    expect(recusa.details!.reasons).toMatchObject([{ code: 'FISCAL_RELEASE_BLOCKED', model: 'nfe' }]);
  });

  it('a liberação só da homologação avisa antes de cobrar quando a empresa emite em produção, e na configuração também', async () => {
    const soHomologacao: ReleaseGates = { ...ABERTA,
      screen: (question) => (question.environment === 'producao' ? TRAVA_FECHADA.screen(question) : { open: true }),
      check: (question) => (question.environment === 'producao' ? TRAVA_FECHADA.check(question) : { open: true }) };
    expect((await vendas({ apiKey: DECLARA, ambiente: 'homologacao' }, soHomologacao).create(h.salesContext(), pedido())).totals.totalCents).toBe(100_000);
    const cobrados = titulos.calls.length;
    const recusa = await erro(vendas({ apiKey: DECLARA, ambiente: 'producao' }, soHomologacao).create(h.salesContext(), pedido()));
    expect(recusa).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', details: { reasons: [{ code: 'FISCAL_RELEASE_BLOCKED', model: 'nfe' }] } });
    expect(titulos.calls.length, 'nada é cobrado').toBe(cobrados);
    expect(await porta({ apiKey: DECLARA, ambiente: 'homologacao' }, soHomologacao).readiness(SCOPE, 'nfe')).toBeNull();
    expect(await porta({ apiKey: DECLARA, ambiente: 'producao' }, soHomologacao).readiness(SCOPE, 'nfe')).toMatchObject({ reasons: [{ code: 'FISCAL_RELEASE_BLOCKED' }] });
  });
});

describe('quando não se pergunta ao emissor', () => {
  it('venda de 2026 e venda com a trava fechada', async () => {
    const antes = pedidos();
    await vendas({}, TRAVA_FECHADA, '2026-12-20').create(h.salesContext(), { ...pedido(), issueDate: '2026-12-20' });
    const recusa = await erro(vendas({}, TRAVA_FECHADA).create(h.salesContext(), pedido()));
    expect(recusa.details!.reasons.map((reason) => reason.code)).toEqual(['FISCAL_RELEASE_BLOCKED']);
    expect(pedidos()).toBe(antes);
  });
});

describe('serviço, contrato e caixa', () => {
  it('NFS-e: o emissor que declara o conteúdo fiscal no pedido não gera aviso; o que não declara avisa antes e diz onde emitir', async () => {
    await vendas({ apiKey: DECLARA }).create(h.salesContext(), pedido(servico()));
    const recusa = await erro(vendas({ apiKey: NAO_DECLARA }).create(h.salesContext(), pedido(servico())));
    expect(recusa.details!.reasons).toMatchObject([{ code: 'FISCAL_EMITTER_NOT_READY', model: 'nfse_nacional', nextStep: expect.stringContaining('nfse.gov.br') }]);
    expect(recusa.message).not.toMatch(/open_notas_br/u);
  });

  it('NFS-e do município, que o emissor não faz: avisa antes', async () => {
    regraDoServico('nfse');
    const recusa = await erro(vendas({}).create(h.salesContext(), pedido(servico())));
    expect(recusa.details!.reasons).toMatchObject([{ code: 'FISCAL_PROVIDER_CAPABILITY_UNAVAILABLE', model: 'nfse', message: 'A nota desta venda não vai sair: o emissor da empresa não faz este tipo de nota.' }]);
  });

  it('contrato: ativar avisa que a nota não sai, mesmo com o total igual; confirmado, ativa', async () => {
    const contracts = new ContractsService<unknown>({
      store: inMemoryContractsStore(h.contracts) as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getSalesperson: async () => null } as never },
      indexProjection: { latestAccumulated12m: async () => null }, today: () => HOJE, now: () => new Date(`${HOJE}T15:00:00.000Z`), charges: salesServiceChargePort(vendas({ apiKey: NAO_DECLARA }), h.salesRepository),
    });
    const contexto = { scope: SCOPE, actorId: 'user-dono', audit: async () => undefined, authorize: () => undefined };
    const rascunho = await h.contracts.transaction((tx) => h.contracts.create(tx, SCOPE, {
      number: 1, partyId: h.cliente.id, status: 'rascunho', ownerId: 'user-dono', items: [{ itemId: h.suporte.id, description: 'Suporte mensal SINTETICO', quantity: '1', unitPriceCents: 100_000 }],
      billing: { frequency: 'mensal', dayOfMonth: 10, startDate: '2027-03-10', end: { mode: 'sem_fim' }, paymentMethod: 'boleto', generateDaysBefore: 0, installmentsPerBilling: 1 }, adjustment: null,
    } as never, 'user-dono'));
    const recusa = await erro(contracts.activate(contexto, rascunho.id));
    expect(recusa).toMatchObject({ code: 'CONTRACT_TOTAL_CHANGED', statusCode: 409, details: { totalCents: 100_000, fiscalBlock: { reasons: [{ code: 'FISCAL_EMITTER_NOT_READY' }] } } });
    expect(recusa.message).toMatch(/^A nota das cobranças deste contrato não vai sair/u);
    expect((await h.contracts.get(SCOPE, rascunho.id))!.status).toBe('rascunho');
    expect((await contracts.activate(contexto, rascunho.id, { expectedTotalCents: 100_000 })).status).toBe('ativo');
  });

  it('caixa: a abertura avisa quando o emissor não está ligado; a NFC-e não depende da declaração da NF-e', async () => {
    expect(await porta({ erro: new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED') }).readiness(SCOPE, 'nfce')).toMatchObject({ reasons: [{ code: 'FISCAL_PROVIDER_NOT_CONNECTED', model: 'nfce' }] });
    expect(await porta({}).readiness(SCOPE, 'nfce')).toBeNull();
  });
});

describe('o motivo só fala da empresa de quem pergunta (REQ-R27-022)', () => {
  const OUTRA = { tenantId: SCOPE.tenantId, companyId: 'company-SINTETICO-outra' };
  const SEGREDOS = ['Cliente Reservado', 'Produto Reservado', 'conexao-SINTETICO', CNPJ, NAO_DECLARA, DECLARA, OUTRA.companyId, SCOPE.companyId, '99888777000166'];
  const semDadoDeEmpresa = (recusa: Recusa) => {
    const texto = JSON.stringify({ mensagem: recusa.message, codigo: recusa.code, detalhes: recusa.details });
    for (const segredo of SEGREDOS) expect(texto).not.toContain(segredo);
  };

  async function daOutra() {
    const cliente = await h.parties.create(undefined, OUTRA, { kind: 'pf', roles: ['customer'], name: 'Cliente Reservado' } as never, 'dono-da-outra');
    const item = await h.catalog.transaction((tx) => h.catalog.create(tx, OUTRA, { type: 'produto', format: 'simples', name: 'Produto Reservado', sku: 'RES', unit: 'UN', salePriceCents: 77_777,
      fiscal: { ncm: '94036000', origin: 0 } } as never, 'dono-da-outra'));
    return { cliente, item };
  }

  it('item ou cliente de outra empresa responde igual ao que não existe', async () => {
    const { cliente, item } = await daOutra();
    const nada = '00000000-0000-4000-8000-00000000ffff';
    const linha = (itemId: string) => ({ items: [{ itemId, quantity: '1', unitPriceCents: 100_000 }] });
    const resposta = async (extra: Extra) => { const recusa = await erro(vendas({}).create(h.salesContext(), pedido(extra))); semDadoDeEmpresa(recusa);
      return { code: recusa.code, statusCode: recusa.statusCode, message: recusa.message, details: recusa.details }; };
    const trocar = (valor: unknown, de: string) => JSON.parse(JSON.stringify(valor).replaceAll(de, 'ID')) as unknown;
    expect(trocar(await resposta(linha(item.id)), item.id)).toEqual(trocar(await resposta(linha(nada)), nada));
    expect(trocar(await resposta({ partyId: cliente.id }), cliente.id)).toEqual(trocar(await resposta({ partyId: nada }), nada));
  });

  it('nenhum motivo traz nome, documento, chave ou conexão, mesmo quando o erro de dentro traz', async () => {
    const comDado = Object.assign(new ProviderError('FISCAL_PROVIDER_CREDENTIAL_REJECTED'), { message: `${OUTRA.companyId} Cliente Reservado 99888777000166 ${NAO_DECLARA}` });
    for (const emissor of [{}, { erro: new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED') }, { erro: comDado }, { baseUrl: 'http://127.0.0.1:9' }]) {
      const recusa = await erro(vendas(emissor).create(h.salesContext(), pedido()));
      expect(recusa.code).toBe('SALES_FISCAL_NOT_READY');
      semDadoDeEmpresa(recusa);
    }
    semDadoDeEmpresa(await erro(vendas({}, TRAVA_FECHADA).create(h.salesContext(), pedido())));
  });

  it('a pergunta ao emissor leva só a empresa de quem vende', async () => {
    const perguntas: unknown[] = [];
    const emitter = liveSaleEmitter(() => ({ forIssue: async (scope) => { perguntas.push(scope); throw new ProviderError('FISCAL_PROVIDER_NOT_CONNECTED'); } }));
    const pergunta = { model: 'nfe' as const, establishmentId: '0c5a0000-0000-4000-8000-00000000a001', crt: '3', issuedOn: HOJE };
    const [minha, dela] = [await emitter.ask(SCOPE, pergunta), await emitter.ask(OUTRA, pergunta)];
    expect(perguntas).toEqual([SCOPE, OUTRA]);
    expect(minha).toEqual(dela);
  });
});
