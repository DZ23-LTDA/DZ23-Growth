import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { beforeEach, describe, expect, it } from 'vitest';

import { createSalePricePort, inMemoryFiscalOriginSources, withOriginDrafts } from '../api/src/fiscal/origins/index.js';
import { FiscalIssuanceService, createTaxFiscalDocumentComposer } from '../api/src/fiscal/issuance/index.js';
import { productionReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import { FiscalPreviewService } from '../api/src/fiscal/tax-engine/preview.service.js';
import { mergePartyPatch, normalizePartyInput } from '../api/src/parties/index.js';
import { SaleV2Service } from '../api/src/pos/sales-v2/index.js';
import { SalesService } from '../api/src/sales/sales.service.js';
import { BUYER_TYPES, buyerTypeFromLegalNature, looksLikePublicBuyer, needsBuyerType, publicBuyerRefusal } from '../shared/src/public-buyer.js';
import { MATRIZ, catalogRepository, officialCodeLookup, operationFor, profileFor, recordScenarioRules, resolverOf } from './helpers/fiscal-cenarios.js';
import { fakeQuota, fakeResolver, syntheticRequestVault } from './helpers/fiscal-issuance-fakes.js';
import { PRODUTO, companyId, fakeSaleV2Backend, shiftId, tenantId, terminalId } from './helpers/pos-sale-v2-fake.js';
import { InMemoryPriceCompositions } from './helpers/price-compositions.js';
import { NFE_RULE, salesFiscalHarness } from './helpers/sales-fiscal-harness.js';
import { RecordingCommissionsPort, RecordingInventoryPort, RecordingReceivablesPort } from './helpers/sales-test-ports.js';

import type { FiscalProfileVersion } from '../api/src/fiscal/profile/fiscal-profile.types.js';
import type { BuyerNaturePort } from '../api/src/fiscal/origins/buyer-nature.js';
import type { ReleaseGates } from '../api/src/fiscal/release-gates/index.js';
import type { SaleV2ActorContext } from '../api/src/pos/sales-v2/index.js';
import type { SalesDocumentKind } from '../shared/src/sales.js';
import type { BuyerType } from '../shared/src/public-buyer.js';
import type { SalesFiscalHarness } from './helpers/sales-fiscal-harness.js';

/*
 * R27-B6 (P9): venda a órgão público de 2027 em diante. O DZ23 ainda não calcula a redução das compras públicas: recusa no orçamento, na
 * venda, no caixa com internet e na nota, antes de cobrar, dizendo o que fazer. Em 2026, no Simples da guia única e no MEI nada muda.
 * Dados SINTETICOS.
 */
const SCOPE = { tenantId, companyId };
const EM_2027 = '2027-03-04';
const EM_2026 = '2026-12-31';
const ABERTA: ReleaseGates = { ...productionReleaseGates, screen: () => ({ open: true }), check: () => ({ open: true }) };
const REFORMA = { cstIbsCbs: '000', cclasstrib: '000001' };
const SIMPLES: Partial<FiscalProfileVersion> = { regime: 'simples_nacional', crt: '1', ibsCbsRegime: 'simples' };
const PUBLICOS = BUYER_TYPES.filter((type) => type !== 'particular');

let h: SalesFiscalHarness;
let composicoes: InMemoryPriceCompositions;
let seq = 0;

function montar(hoje: string, nature?: BuyerNaturePort) {
  const clock = { now: () => new Date(`${hoje}T15:00:00.000Z`) };
  const rules = catalogRepository();
  recordScenarioRules(rules, [
    { id: 'empresa.icms.interna.sp.SINTETICO', taxKind: 'icms', match: { ufOrigin: 'SP', ufDestination: 'SP' }, ratePpm: 180_000 },
    { id: 'empresa.icms.base-com-cbs-ibs.SINTETICO', taxKind: 'icms', match: { operationId: 'base-do-icms:cbs-ibs', ufOrigin: 'SP' }, ratePpm: null,
      etiquetas: ['efeito:cbs-ibs-fora-da-base-do-icms'], motivo: 'Escolha SINTETICO: orientação do contador para o estado' },
  ], SCOPE);
  const preview = new FiscalPreviewService({ context: h.context, resolver: resolverOf(rules, '2027-03-31T00:00:00.000Z'), codes: () => officialCodeLookup(), clock });
  const sources = inMemoryFiscalOriginSources({ sales: h.salesRepository, parties: h.parties, catalog: h.catalog, contracts: h.contracts, compositions: composicoes.rows });
  const price = createSalePricePort<unknown>({ sources, drafts: h.drafts, preview, profiles: h.context, compositions: composicoes, read: (_scope, work) => work(null), clock, gates: ABERTA, ...(nature ? { nature } : {}) });
  const vendas = new SalesService<unknown>({
    store: h.store as never, lookups: { parties: h.parties, catalog: h.catalog, pricing: { getPriceList: async () => null, getSalesperson: async () => null, findSalespersonByUserId: async () => null } as never },
    receivables: new RecordingReceivablesPort(SCOPE) as never, commissions: new RecordingCommissionsPort() as never, inventory: new RecordingInventoryPort() as never, today: () => hoje, price,
  });
  return { clock, preview, price, vendas };
}

const pedido = (kind: SalesDocumentKind, dia: string, extra: Record<string, unknown> = {}) => ({ kind, idempotencyKey: `chave-p9-${(seq += 1)}`, partyId: h.cliente.id, issueDate: dia,
  items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }], ...extra });
const comprador = (buyerType: BuyerType | null, name = 'Cliente Contribuinte SINTETICO') => h.parties.update(undefined, SCOPE, h.cliente.id, { buyerType, name }, 'dono');
const perfil = (patch: Partial<FiscalProfileVersion>) => h.context.state.profiles.set(MATRIZ, profileFor(MATRIZ, patch));
const erro = async (promise: Promise<unknown>) => promise.then(() => { throw new Error('esperava recusa'); }, (error: Error & { code?: string; statusCode?: number; details?: Record<string, unknown> }) => error);

beforeEach(async () => {
  h = await salesFiscalHarness(SCOPE);
  composicoes = new InMemoryPriceCompositions();
  h.context.state.operations.set(NFE_RULE, operationFor({ name: 'Venda de mercadoria SINTETICO', ibsCbs: REFORMA }));
});

describe('quem é órgão público', () => {
  it.each([
    ['Órgão Público do Poder Executivo Federal', 'DF', 'uniao'], ['Órgão Público do Poder Executivo Estadual ou do Distrito Federal', 'SP', 'estado'],
    ['Órgão Público do Poder Executivo Estadual ou do Distrito Federal', 'DF', 'distrito_federal'], ['103-1 - Órgão Público do Poder Executivo Municipal', 'MG', 'municipio'],
    ['Órgão Público do Poder Judiciário Estadual', 'RJ', 'estado'], ['Autarquia Municipal', 'PR', 'municipio'], ['Autarquia Federal', 'DF', 'uniao'],
    ['Fundação Pública de Direito Público Estadual ou do Distrito Federal', 'BA', 'estado'], ['Órgão Público Autônomo Municipal', 'SC', 'municipio'],
    ['Fundo Público da Administração Direta Municipal', 'SP', 'municipio'], ['Fundo Público da Administração Indireta Federal', 'DF', 'uniao'],
    ['União', 'DF', 'uniao'], ['Estado ou Distrito Federal', 'DF', 'distrito_federal'], ['Município', 'SP', 'municipio'],
    ['Consórcio Público de Direito Público (Associação Pública)', 'SP', 'consorcio_publico'],
    ['Empresa Pública', 'SP', 'particular'], ['Sociedade de Economia Mista', 'SP', 'particular'], ['Sociedade Empresária Limitada', 'SP', 'particular'], ['Associação Privada', 'SP', 'particular'],
    ['Fundação Pública de Direito Privado Municipal', 'SP', null], ['Consórcio Público de Direito Privado', 'SP', null], ['Comissão Polinacional', 'PR', null], ['', 'SP', null],
  ] as const)('natureza jurídica "%s" (%s): %s', (natureza, uf, tipo) => {
    expect(buyerTypeFromLegalNature(natureza, uf)).toBe(tipo);
  });

  // Anexo V da IN RFB 2.119/2022, a tabela inteira (original em referencia/tabelas-fiscais/originais/natureza-juridica).
  const DO_PODER_PUBLICO: Array<[string, BuyerType | null]> = [
    ['101-5 Órgão Público do Poder Executivo Federal', 'uniao'], ['102-3 Órgão Público do Poder Executivo Estadual ou do Distrito Federal', 'estado'], ['103-1 Órgão Público do Poder Executivo Municipal', 'municipio'],
    ['104-0 Órgão Público do Poder Legislativo Federal', 'uniao'], ['105-8 Órgão Público do Poder Legislativo Estadual ou do Distrito Federal', 'estado'], ['106-6 Órgão Público do Poder Legislativo Municipal', 'municipio'],
    ['107-4 Órgão Público do Poder Judiciário Federal', 'uniao'], ['108-2 Órgão Público do Poder Judiciário Estadual', 'estado'], ['110-4 Autarquia Federal', 'uniao'],
    ['111-2 Autarquia Estadual ou do Distrito Federal', 'estado'], ['112-0 Autarquia Municipal', 'municipio'], ['113-9 Fundação Pública de Direito Público Federal', 'uniao'],
    ['114-7 Fundação Pública de Direito Público Estadual ou do Distrito Federal', 'estado'], ['115-5 Fundação Pública de Direito Público Municipal', 'municipio'], ['116-3 Órgão Público Autônomo Federal', 'uniao'],
    ['117-1 Órgão Público Autônomo Estadual ou do Distrito Federal', 'estado'], ['118-0 Órgão Público Autônomo Municipal', 'municipio'], ['119-8 Comissão Polinacional', null],
    ['121-0 Consórcio Público de Direito Público (Associação Pública)', 'consorcio_publico'], ['122-8 Consórcio Público de Direito Privado', null], ['123-6 Estado ou Distrito Federal', 'estado'], ['124-4 Município', 'municipio'],
    ['125-2 Fundação Pública de Direito Privado Federal', null], ['126-0 Fundação Pública de Direito Privado Estadual ou do Distrito Federal', null], ['127-9 Fundação Pública de Direito Privado Municipal', null],
    ['128-7 Fundo Público da Administração Indireta Federal', 'uniao'], ['129-5 Fundo Público da Administração Indireta Estadual ou do Distrito Federal', 'estado'], ['130-9 Fundo Público da Administração Indireta Municipal', 'municipio'],
    ['131-7 Fundo Público da Administração Direta Federal', 'uniao'], ['132-5 Fundo Público da Administração Direta Estadual ou do Distrito Federal', 'estado'], ['133-3 Fundo Público da Administração Direta Municipal', 'municipio'],
    ['134-1 União', 'uniao'],
  ];
  const DE_PARTICULAR = ['201-1 Empresa Pública', '203-8 Sociedade de Economia Mista', '204-6 Sociedade Anônima Aberta', '205-4 Sociedade Anônima Fechada', '206-2 Sociedade Empresária Limitada',
    '207-0 Sociedade Empresária em Nome Coletivo', '208-9 Sociedade Empresária em Comandita Simples', '209-7 Sociedade Empresária em Comandita por Ações', '212-7 Sociedade em Conta de Participação', '213-5 Empresário Individual',
    '214-3 Cooperativa', '215-1 Consórcio de Sociedades', '216-0 Grupo de Sociedades', '217-8 Estabelecimento, no Brasil, de Sociedade Estrangeira', '221-6 Empresa Domiciliada no Exterior', '222-4 Fundo/Clube de Investimento',
    '223-2 Sociedade Simples Pura', '224-0 Sociedade Simples Limitada', '225-9 Sociedade Simples em Nome Coletivo', '226-7 Sociedade Simples em Comandita Simples', '229-1 Consórcio Simples', '232-1 Sociedade Unipessoal de Advogados',
    '233-0 Cooperativas de Consumo', '234-8 Empresa Simples de Inovação - Inova Simples', '235-6 Investidor Não Residente', '303-4 Serviço Notarial e Registral (Cartório)', '306-9 Fundação Privada', '307-7 Serviço Social Autônomo',
    '308-5 Condomínio Edilício', '310-7 Comissão de Conciliação Prévia', '311-5 Entidade de Mediação e Arbitragem', '313-1 Entidade Sindical', '320-4 Estabelecimento, no Brasil, de Fundação ou Associação Estrangeiras',
    '321-2 Fundação ou Associação Domiciliada no Exterior', '322-0 Organização Religiosa', '323-9 Comunidade Indígena', '324-7 Fundo Privado', '325-5 Órgão de Direção Nacional de Partido Político',
    '326-3 Órgão de Direção Regional de Partido Político', '327-1 Órgão de Direção Local de Partido Político', '328-0 Comitê Financeiro de Partido Político', '329-8 Frente Plebiscitária ou Referendária', '330-1 Organização Social (OS)',
    '399-9 Associação Privada', '401-4 Empresa Individual Imobiliária', '409-0 Candidato a Cargo Político Eletivo', '412-0 Produtor Rural (Pessoa Física)', '501-0 Organização Internacional', '502-9 Representação Diplomática Estrangeira',
    '503-7 Outras Instituições Extraterritoriais'];

  it('a tabela oficial inteira, com e sem o código na frente', () => {
    const esperado = [...DO_PODER_PUBLICO, ...DE_PARTICULAR.map((nome): [string, BuyerType | null] => [nome, 'particular'])];
    expect(esperado).toHaveLength(82);
    for (const forma of [(nome: string) => nome, (nome: string) => nome.replace(/^\S+ /u, '')]) {
      expect(esperado.map(([nome]) => [nome, buyerTypeFromLegalNature(forma(nome), 'SP')])).toEqual(esperado);
    }
  });

  it.each(['Natureza Nova Ainda Sem Nome', 'Agência Reguladora Municipal', 'Poder Executivo', '999-9'])('natureza fora da tabela ("%s") não decide: a pessoa responde', (natureza) => {
    expect(buyerTypeFromLegalNature(natureza, 'SP')).toBeNull();
  });

  it.each(['PREFEITURA MUNICIPAL DE EXEMPLO', 'Município de Exemplo', 'Câmara Municipal de Exemplo', 'Secretaria de Estado da Saúde', 'Universidade Federal de Exemplo', 'Fundo Municipal de Saúde',
    'Tribunal de Justiça do Estado', 'Estado de Exemplo', 'Ministério da Saúde'])('o nome "%s" faz perguntar', (nome) => {
    expect(looksLikePublicBuyer(nome)).toBe(true);
  });

  it.each(['Mercearia do Município Ltda', 'Associação dos Servidores da Prefeitura Municipal', 'Ministério da Fé Viva', 'União Comércio de Peças Ltda', 'Uniao Materiais', 'Padaria Estado Novo', 'Posto Federal S/A',
    'Clube da Polícia Militar'])('o nome "%s" não faz perguntar', (nome) => {
    expect(looksLikePublicBuyer(nome)).toBe(false);
  });

  it.each(['Hospital São José', 'Escola Técnica de Exemplo', 'Empresa de Saneamento de Exemplo', 'Mercearia do João ME', 'Ltda Comércio', 'Prefeitura Municipal de Exemplo'])('empresa sem resposta, "%s": pergunta', (name) => {
    expect(needsBuyerType({ kind: 'pj', name })).toBe(true);
    expect(publicBuyerRefusal({ kind: 'pj', name })).toMatchObject({ code: 'PUBLIC_BUYER_UNCONFIRMED' });
  });

  it.each(['Mercearia do João Ltda', 'PADARIA EXEMPLO LTDA.', 'Peças Exemplo Eireli', 'Posto Exemplo S/A', 'Posto Exemplo S.A.', 'Bar Exemplo Ltda ME', 'Oficina Limitada'])('a firma "%s" já diz que é particular: não pergunta', (name) => {
    expect(needsBuyerType({ kind: 'pj', name })).toBe(false);
  });

  it('só empresa sem resposta é perguntada; a resposta "particular" encerra a dúvida', () => {
    expect(needsBuyerType({ kind: 'pj', name: 'Prefeitura de Exemplo' })).toBe(true);
    expect(needsBuyerType({ kind: 'pj', name: 'Prefeitura de Exemplo', buyerType: 'particular' })).toBe(false);
    expect(publicBuyerRefusal({ kind: 'pf', name: 'Prefeitura de Exemplo' })).toBeNull();
    expect(publicBuyerRefusal({ kind: 'pj', name: 'Prefeitura de Exemplo', buyerType: 'particular' })).toBeNull();
    expect(publicBuyerRefusal(null)).toBeNull();
  });
});

describe('cadastro do cliente', () => {
  const empresa = { kind: 'pj' as const, roles: ['customer' as const], name: 'Prefeitura SINTETICA' };

  it('guarda, troca e limpa o tipo de comprador', async () => {
    const criada = await h.parties.create(undefined, SCOPE, { ...empresa, buyerType: 'municipio' }, 'dono');
    expect(criada.buyerType).toBe('municipio');
    await h.parties.update(undefined, SCOPE, criada.id, { buyerType: 'estado' }, 'dono');
    expect(await h.parties.get(SCOPE, criada.id)).toMatchObject({ buyerType: 'estado' });
    await h.parties.update(undefined, SCOPE, criada.id, { buyerType: null }, 'dono');
    expect(await h.parties.get(SCOPE, criada.id)).not.toHaveProperty('buyerType');
    expect(mergePartyPatch(criada, { name: 'Outra' })).toMatchObject({ buyerType: 'municipio' });
  });

  it('tipo desconhecido ou de quem não é empresa é recusado com o campo', () => {
    for (const input of [{ ...empresa, buyerType: 'outro' as never }, { ...empresa, kind: 'pf' as const, buyerType: 'municipio' as const }]) {
      expect(() => normalizePartyInput(input, 'dono')).toThrow(expect.objectContaining({ code: 'PARTY_INVALID', field: 'buyerType' }));
    }
  });
});

describe('orçamento, pedido e venda', () => {
  it.each(['orcamento', 'pedido', 'venda'] as const)('%s de 2027 para órgão público: recusa antes de gravar e diz o que fazer', async (kind) => {
    const { vendas } = montar(EM_2027);
    for (const tipo of PUBLICOS) {
      await comprador(tipo);
      const recusa = await erro(vendas.create(h.salesContext(), pedido(kind, EM_2027)));
      expect(recusa).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED', statusCode: 422, details: { reasons: [{ code: 'PUBLIC_BUYER_UNSUPPORTED', model: null }] } });
      expect(recusa.message).toMatch(/órgão público.*O que fazer: .*contador/u);
      expect(recusa.message).not.toContain('SINTETICO');
    }
    expect((await h.salesRepository.list(SCOPE, {})).total).toBe(0);
  });

  it('nome de prefeitura sem tipo: pergunta; respondido "particular", vende', async () => {
    const { vendas } = montar(EM_2027);
    await comprador(null, 'Prefeitura Municipal de Exemplo');
    const recusa = await erro(vendas.create(h.salesContext(), pedido('venda', EM_2027)));
    expect(recusa).toMatchObject({ code: 'PUBLIC_BUYER_UNCONFIRMED', statusCode: 422 });
    expect(recusa.message).toMatch(/tipo de comprador/u);
    await comprador('particular', 'Prefeitura Municipal de Exemplo');
    expect((await vendas.create(h.salesContext(), pedido('venda', EM_2027))).totals.totalCents).toBe(100_000);
  });

  it.each([['municipio', 'PUBLIC_BUYER_UNSUPPORTED'], ['particular', null], [null, 'PUBLIC_BUYER_UNCONFIRMED']] as const)('empresa que o cadastro não diz o que é: a base de CNPJ responde "%s" antes de perguntar', async (resposta, codigo) => {
    const consultas: string[] = [];
    const { vendas } = montar(EM_2027, { learn: async (_scope, partyId) => { consultas.push(partyId); if (resposta) await comprador(resposta, 'Hospital São José'); return resposta; } });
    await comprador(null, 'Hospital São José');
    const vender = () => vendas.create(h.salesContext(), pedido('venda', EM_2027));
    if (codigo) {
      const recusa = await erro(vender());
      expect(recusa).toMatchObject({ code: codigo, statusCode: 422 });
      if (codigo === 'PUBLIC_BUYER_UNCONFIRMED') expect(recusa.message).toMatch(/não diz se ele é particular ou órgão público.*tipo de comprador/u);
    } else expect((await vender()).totals.totalCents).toBe(100_000);
    expect(new Set(consultas)).toEqual(new Set([h.cliente.id]));
    const antes = consultas.length;
    if (resposta) await vender().catch(() => null);
    expect(consultas).toHaveLength(antes);
  });

  it('em 2026 ninguém é perguntado nem consultado', async () => {
    const consultas: string[] = [];
    await comprador(null, 'Hospital São José');
    await montar(EM_2026, { learn: async (_scope, partyId) => { consultas.push(partyId); return null; } }).vendas.create(h.salesContext(), pedido('venda', EM_2026));
    expect(consultas).toEqual([]);
  });

  it.each(['2027-01-04', '2027-02-28'])('%s, antes do início da cobrança: só a nota espera; com a ciência a venda sai no preço combinado, nos dois modos', async (dia) => {
    await comprador('municipio');
    const { vendas, price } = montar(dia);
    for (const priceTaxMode of ['inclui', 'sem'] as const) {
      await h.store.transaction(SCOPE, (tx) => h.salesRepository.saveSettings(tx, SCOPE, { priceTaxMode }, 'dono'));
      const aviso = await erro(vendas.create(h.salesContext(), pedido('venda', dia)));
      expect(aviso).toMatchObject({ code: 'SALES_FISCAL_NOT_READY', statusCode: 409 });
      const { readinessHash } = aviso.details as { readinessHash: string };
      const venda = await vendas.create(h.salesContext(), pedido('venda', dia, { acknowledgeFiscalBlock: { readinessHash } }));
      expect([venda.totals.totalCents, venda.installments.reduce((soma, parcela) => soma + parcela.amountCents, 0)]).toEqual([100_000, 100_000]);
    }
    expect(await price.buyerRefusal(SCOPE, h.cliente.id)).toBeNull();
  });

  it('não há ciência que libere: o aceite de nota que não sai não vale aqui', async () => {
    const { vendas } = montar(EM_2027);
    await comprador('municipio');
    expect(await erro(vendas.create(h.salesContext(), pedido('venda', EM_2027, { acknowledgeFiscalBlock: { readinessHash: 'a'.repeat(64) } })))).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED' });
  });

  it('orçamento de 2026 para órgão público sai; virar venda em 2027 recusa', async () => {
    await comprador('municipio');
    const orcamento = await montar(EM_2026).vendas.create(h.salesContext(), pedido('orcamento', EM_2026));
    expect(orcamento.totals.totalCents).toBe(100_000);
    const { vendas } = montar(EM_2027);
    expect(await erro(vendas.create(h.salesContext(), { ...pedido('venda', EM_2027), sourceDocumentId: orcamento.id } as never))).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED' });
  });

  it('orçamento de 2026 de cliente sem resposta: a conversão de 2027 pergunta sem mexer no orçamento; respondido, a venda sai com o mesmo conteúdo', async () => {
    await comprador(null, 'Hospital São José');
    const orcamento = await montar(EM_2026).vendas.create(h.salesContext(), pedido('orcamento', EM_2026, { notes: 'Entregar pela manhã' }));
    const { vendas } = montar(EM_2027);
    const converter = () => vendas.convert(h.salesContext(), orcamento.id, { to: 'venda', idempotencyKey: 'converte-SINTETICO' } as never);
    expect(await erro(converter())).toMatchObject({ code: 'PUBLIC_BUYER_UNCONFIRMED', statusCode: 422 });
    expect(await h.salesRepository.get(SCOPE, orcamento.id)).toEqual(orcamento);
    await comprador('particular', 'Hospital São José');
    const venda = await converter();
    expect(venda).toMatchObject({ kind: 'venda', notes: 'Entregar pela manhã', totals: orcamento.totals });
    expect(venda.items.map((item) => [item.itemId, item.quantity, item.unitPriceCents])).toEqual(orcamento.items.map((item) => [item.itemId, item.quantity, item.unitPriceCents]));
    // A resposta é do cliente: a próxima venda dele não pergunta.
    expect((await vendas.create(h.salesContext(), pedido('venda', EM_2027))).kind).toBe('venda');
  });

  it('cliente com CPF compra em 2027 sem pergunta e sem consulta', async () => {
    const consultas: string[] = [];
    await h.parties.update(undefined, SCOPE, h.cliente.id, { kind: 'pf', buyerType: null, name: 'Prefeitura da Silva', document: { kind: 'cpf', value: '52998224725' } } as never, 'dono');
    const { vendas } = montar(EM_2027, { learn: async (_scope, partyId) => { consultas.push(partyId); return null; } });
    expect((await vendas.create(h.salesContext(), pedido('venda', EM_2027))).totals.totalCents).toBe(100_000);
    expect(consultas).toEqual([]);
  });

  it('venda de 2026 para órgão público é idêntica em centavos à do cliente particular', async () => {
    const { vendas } = montar(EM_2026);
    await comprador('particular');
    const comum = await vendas.create(h.salesContext(), pedido('venda', EM_2026));
    await comprador('municipio');
    const publica = await vendas.create(h.salesContext(), pedido('venda', EM_2026));
    expect(publica.totals).toEqual(comum.totals);
    expect(publica.installments.map((row) => row.amountCents)).toEqual(comum.installments.map((row) => row.amountCents));
  });

  it.each([['Simples na guia única', SIMPLES], ['MEI', { regime: 'mei', crt: '4', ibsCbsRegime: 'simples' } as Partial<FiscalProfileVersion>]])('%s vende a órgão público em 2027: a redução não é deles', async (_nome, regime) => {
    perfil(regime);
    await comprador('municipio');
    await expect(montar(EM_2027).vendas.create(h.salesContext(), pedido('orcamento', EM_2027))).resolves.toMatchObject({ kind: 'orcamento' });
  });
});

describe('nota', () => {
  /** A venda já gravada (de antes da recusa, ou com o cadastro corrigido depois): a nota confere de novo. */
  async function vendida(dia: string) {
    await comprador('particular');
    return h.store.transaction(SCOPE, (tx) => h.sales.createConfirmedSaleInTransaction(tx, h.salesContext(), { idempotencyKey: `nota-p9-${(seq += 1)}`, origin: 'manual', partyId: h.cliente.id, issueDate: dia,
      items: [{ itemId: h.mesa.id, quantity: '1', unitPriceCents: 100_000 }] }));
  }
  function emissor(hoje: string) {
    const { clock, preview } = montar(hoje);
    const buyers = { of: async (_tx: unknown, scope: typeof SCOPE, partyId: string) => h.parties.get(scope, partyId) };
    const issuance = new FiscalIssuanceService({ backend: h.fiscal, origins: h.origins, composer: withOriginDrafts(createTaxFiscalDocumentComposer(preview), h.drafts), calculations: h.calculationSink,
      providers: fakeResolver(h.provider), quota: fakeQuota(), clock, requestVault: syntheticRequestVault(), releaseGates: ABERTA, buyers });
    return new (h.service.constructor as new (deps: unknown) => typeof h.service)({ backend: h.fiscal, origins: h.origins, drafts: h.drafts, preview, issuance, links: h.links, clock, buyers });
  }

  it('NF-e de 2027 para órgão público: a prévia avisa e trava o botão, e a emissão recusa sem chamar o emissor', async () => {
    const venda = await vendida(EM_2027);
    const service = emissor(EM_2027);
    await comprador('estado');
    const vista = await service.preview(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe' });
    expect(vista).toMatchObject({ blocked: true });
    expect(vista.preview.warnings.join(' ')).toMatch(/órgão público/u);
    const recusa = await erro(service.issue(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe', previewHash: vista.previewHash, idempotencyKey: `emitir-p9-${randomUUID()}` }));
    expect(recusa).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED', statusCode: 409 });
    expect(h.provider.issued).toEqual([]);
  });

  it('com o cadastro dizendo "particular" a mesma nota passa desta conferência', async () => {
    const venda = await vendida(EM_2027);
    const service = emissor(EM_2027);
    const vista = await service.preview(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe' });
    expect(vista.preview.warnings.join(' ')).not.toMatch(/órgão público/u);
    const resposta = await service.issue(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe', previewHash: vista.previewHash, idempotencyKey: `emitir-p9-${randomUUID()}` })
      .then(() => null, (error: { code?: string }) => error.code);
    expect(String(resposta)).not.toMatch(/^PUBLIC_BUYER/u);
  });

  it('nota de 2026 para órgão público: a prévia não muda', async () => {
    const venda = await vendida(EM_2026);
    const service = emissor(EM_2026);
    const antes = await service.preview(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe' });
    await comprador('municipio');
    const depois = await service.preview(h.actor(), { kind: 'venda', id: venda.id }, { type: 'nfe' });
    expect(depois).toEqual(antes);
  });
});

describe('caixa', () => {
  const ctx = (): SaleV2ActorContext => ({ scope: { tenantId, companyId, businessUnitIds: [] }, actorId: 'caixa-1', ownerOnly: false, foreignShift: 'not_found', audit: null });
  const carrinho = () => ({ terminalId, shiftId, clientId: h.cliente.id, items: [{ productId: PRODUTO, qtyMilli: 1_000, unitPriceCents: PRECO, discountCents: 0 }], discountCents: 0 });
  /** Preço do produto SINTETICO do caixa falso. */
  const PRECO = 3_333;
  function caixa(hoje: string) {
    const { price } = montar(hoje);
    const fake = fakeSaleV2Backend();
    const perguntas: string[] = [];
    const service = new SaleV2Service<unknown>({ ...fake.backend, repository: { ...fake.backend.repository, findParty: async (_tx: unknown, _scope: unknown, id: string) => ({ id }) } } as never, {
      buyerRefusal: (scope, partyId) => { perguntas.push(partyId); return price.buyerRefusal(scope, partyId); } });
    const vender = (extra: Record<string, unknown> = {}) => service.finalize(ctx(), { ...carrinho(), deviceId: randomUUID(), clientSaleId: randomUUID(), payments: [{ method: 'dinheiro', amountCents: PRECO }], changeCents: 0, ...extra } as never);
    return { service, vender, perguntas };
  }

  it('2027: a prévia do carrinho recusa antes do pagamento, e finalizar também', async () => {
    await comprador('municipio');
    const { service, vender } = caixa(EM_2027);
    for (const recusa of [await erro(service.preview(ctx(), carrinho())), await erro(vender())]) {
      expect(recusa).toMatchObject({ code: 'POS_PUBLIC_BUYER', statusCode: 422, details: { reason: 'PUBLIC_BUYER_UNSUPPORTED', field: 'clientId' } });
      expect(recusa.message).toMatch(/órgão público.*contador/u);
    }
  });

  it('venda feita sem internet e cartão já cobrado na maquininha nunca são recusados por isso', async () => {
    await comprador('municipio');
    const { vender } = caixa(EM_2027);
    await expect(vender({ offline: { soldAt: '2027-03-04T14:00:00.000Z' } })).resolves.toMatchObject({ replayed: false });
    await expect(vender({ payments: [{ method: 'credito', amountCents: PRECO, installments: 1, tefTransactionId: randomUUID() }] })).resolves.toMatchObject({ replayed: false });
  });

  it('vale o dia em que a venda aconteceu: a de 31/12/2026 que chega em janeiro não é avisada', async () => {
    await comprador('municipio');
    const { price } = montar(EM_2027);
    expect(await price.buyerRefusal(SCOPE, h.cliente.id, new Date('2026-12-31T20:00:00.000Z'))).toBeNull();
    expect(await price.buyerRefusal(SCOPE, h.cliente.id)).toMatchObject({ code: 'PUBLIC_BUYER_UNSUPPORTED' });
  });

  it('sem cliente nada é lido; em 2026 e no Simples da guia única a venda sai', async () => {
    const { service, perguntas } = caixa(EM_2027);
    await service.preview(ctx(), { ...carrinho(), clientId: undefined } as never);
    expect(perguntas).toEqual([]);
    await comprador('municipio');
    await expect(caixa(EM_2026).vender()).resolves.toMatchObject({ replayed: false });
    perfil(SIMPLES);
    await expect(caixa(EM_2027).vender()).resolves.toMatchObject({ replayed: false });
  });
});

describe('migração 20261228000320', () => {
  const script = (path: string) => readFileSync(new URL(`../api/src/database/migration/scripts/${path}20261228000320_r27_tipo_de_comprador.sql`, import.meta.url), 'utf8');

  it('só acrescenta a coluna, e a lista do banco é a do código', () => {
    const up = script('');
    expect(up.match(/ARRAY\[([^\]]+)\]/u)![1]!.match(/'(\w+)'/gu)!.map((item) => item.slice(1, -1))).toEqual([...BUYER_TYPES]);
    expect(up).not.toMatch(/\b(UPDATE public|DELETE|DROP|GRANT|REVOKE)\b/u);
  });

  it('a volta recusa fora de transação e com resposta gravada antes de tirar a coluna', () => {
    const down = script('down/');
    const at = ['DOWN_NOT_IN_TRANSACTION', 'DOWN_COM_DADOS', 'DROP COLUMN buyer_type'].map((piece) => down.indexOf(piece));
    expect(at[0]).toBeGreaterThan(0);
    expect(at).toEqual([...at].sort((a, b) => a - b));
  });
});
