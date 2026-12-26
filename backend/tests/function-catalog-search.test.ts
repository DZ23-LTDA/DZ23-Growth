/**
 * F7-K1: a busca de funções, em português como o dono fala (REQ-F7-051; adendo da DEC-70, §0 regra 4 e §5).
 *
 * A F7 ainda não tem fichas de ação. Aqui elas são SINTETICAS onde o teste precisa de uma; as consultas e as listas são as de verdade.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { beforeAll, describe, expect, it } from 'vitest';

import { ROUTE_ACCESS_INVENTORY } from '../api/src/access-control/route-access-inventory.js';
import { ACTION_CARDS, CATALOG_LISTS, buildCatalog, buildReadCards } from '../api/src/function-catalog/index.js';

import type { FunctionCard, FunctionCatalog, FunctionVisibility, OpenApiSource } from '../api/src/function-catalog/index.js';

const openapi = JSON.parse(readFileSync(resolve(import.meta.dirname, '../docs/openapi/dz23-api-1.0.openapi.json'), 'utf8')) as OpenApiSource;
const everything: FunctionVisibility = () => true;
const onlyReads: FunctionVisibility = (card) => card.groups.every((group) => group === 'consultar');
const reads = buildReadCards(openapi);

let catalog: FunctionCatalog;
beforeAll(() => { catalog = buildCatalog(ROUTE_ACCESS_INVENTORY, openapi, [...reads, ...ACTION_CARDS]); });

const titles = (query: string, visible = everything, limit?: number) => catalog.search(query, visible, limit).map((item) => item.title);

/** O mesmo catálogo, com a rota de uma função em espera já com ficha. */
function catalogWith(card: FunctionCard): FunctionCatalog {
  const waiting = CATALOG_LISTS.waiting.filter((item) => item.route !== card.route);
  const paths = structuredClone(openapi.paths ?? {}) as Record<string, Record<string, Record<string, unknown>>>;
  const [method = '', path = ''] = card.route.split(' ');
  delete paths[path.replace(/:(\w+)/gu, '{$1}')]?.[method.toLowerCase()]?.requestBody;
  return buildCatalog(ROUTE_ACCESS_INVENTORY, { paths }, [...reads, card], { ...CATALOG_LISTS, waiting });
}
const issueCard: FunctionCard = {
  key: 'notas.emitir_da_venda', title: 'Emitir a nota de uma venda', description: 'Emite a nota fiscal de uma venda já registrada.',
  keywords: ['emitir nota', 'tirar nota', 'fazer nota', 'faturar'], route: 'POST /api/sales/:saleId/fiscal-documents', sendsOut: 'a nota segue para a SEFAZ', groups: ['fiscal'], area: 'fiscal',
  risk: 'alto', input: {}, noBody: true, foreignText: false, preview: { kind: 'rota', route: 'POST /api/sales/:saleId/fiscal-documents/preview' },
  records: (input) => [{ table: 'sales_documents', id: (input as { params: { saleId: string } }).params.saleId }], // F7-FIX-K4: toda ação que lê antes diz qual registro leu.
  releaseAfterWrite: 'a nota é gravada antes de ir à SEFAZ', // F7-FIX-K4B: toda ação diz se a rota grava de uma vez.
  describe: () => ({ summary: 'Emitir nota SINTETICO', effects: [], reversible: false }), amountCents: 'sem_valor', countItems: 'um', retry: { kind: 'unica' }, directory: false, since: 1, version: 1,
};

describe('busca de funções', () => {
  it.each([
    ['tirar nota', 'Emitir a nota de uma venda'],
    ['emitir nota', 'Emitir a nota de uma venda'],
    ['danfe', 'Arquivos da nota: DANFE em PDF e XML'],
    ['dar baixa', 'Dar baixa em uma parcela'],
    ['fiado', 'Contas a receber e a pagar'],
    ['quanto tenho para receber', 'Contas a receber e a pagar'],
    ['quanto tenho pra receber?', 'Contas a receber e a pagar'],
    ['quem me deve', 'Contas a receber e a pagar'],
    ['quanto devo', 'Contas a receber e a pagar'],
    ['contas vencidas', 'Contas a receber e a pagar'],
    ['lucro do mês', 'DRE: resultado da empresa'],
    ['quanto vendi', 'Relatório de vendas por período'],
    ['quem são meus melhores clientes', 'Relatório de vendas por período'],
    ['quanto tem em estoque', 'Saldo do estoque por depósito e lote'],
    ['gerar boleto', 'Gerar cobrança de uma parcela: boleto, Pix ou link de cartão'],
    ['cadastrar cliente', 'Cadastrar cliente, fornecedor ou transportadora'],
    ['cancelar nota', 'Cancelar uma nota fiscal'],
    ['fechar o caixa', 'Fechar o caixa'],
    ['nota recebida de fornecedor', 'Notas recebidas de fornecedores'],
  ])('"%s" traz "%s" entre os três primeiros', (query, title) => {
    expect(titles(query).slice(0, 3)).toContain(title);
  });

  it('acento, maiúscula e plural não mudam o resultado', () => {
    expect(titles('ORCAMENTOS')).toEqual(titles('orçamento'));
    expect(titles('Comissões')[0]).toBe(titles('comissao')[0]);
  });

  it('"emitir nota" e "tirar nota" acham a mesma ficha em primeiro', () => {
    const withCard = catalogWith(issueCard);
    const first = (query: string) => withCard.search(query, everything)[0];
    expect(first('emitir nota')).toMatchObject({ status: 'disponivel', key: 'notas.emitir_da_venda' });
    expect(first('tirar nota')).toEqual(first('emitir nota'));
  });

  it('função de grupo desligado não aparece', () => {
    const withCard = catalogWith(issueCard);
    expect(withCard.search('tirar nota', onlyReads).some((item) => item.title === issueCard.title)).toBe(false);
  });

  it('a permissão confere a área: grupo ligado sem a área não mostra', () => {
    const withCard = catalogWith(issueCard);
    const otherArea: FunctionVisibility = (card) => card.groups.includes('fiscal') && card.area === 'atendimento';
    expect(withCard.search('tirar nota', otherArea).filter((item) => item.status === 'disponivel')).toEqual([]);
  });

  it('consulta sensível e texto de fora vêm marcados', () => {
    expect(catalog.search('contas bancárias', everything).find((item) => item.title === 'Contas bancárias e caixas')).toMatchObject({ sensitive: true });
    expect(catalog.search('conversas do atendimento', everything).find((item) => item.title === 'Conversas do atendimento com as mensagens')).toMatchObject({ foreignText: true });
  });

  it('função adiada é encontrada, diz a verdade e leva à tela', () => {
    expect(catalog.search('abrir ordem de serviço', onlyReads)[0]).toEqual({
      status: 'ainda_nao', title: 'Abrir ordem de serviço', area: 'ordens_servico', note: 'Ainda não disponível pela IA; faça no DZ23.', screen: '/dashboard/ordens-de-servico',
    });
    expect(catalog.search('convidar funcionário', onlyReads)[0]).toMatchObject({ status: 'ainda_nao', screen: '/dashboard/configuracoes/usuarios-e-perfis' });
  });

  it('função adiada sem tela no DZ23 não inventa link', () => {
    const found = catalog.search('pausar uma loja virtual', everything)[0];
    expect(found).toMatchObject({ status: 'ainda_nao', title: 'Pausar uma loja virtual', screen: null, note: 'Ainda não disponível pela IA nem por tela no DZ23.' });
  });

  it('função que termina na tela avisa do toque', () => {
    const card: FunctionCard = { ...issueCard, sendsOut: undefined, key: 'financeiro.aprovar_lote', title: 'Aprovar o lote de pagamentos', keywords: ['pagar'], groups: ['financeiro'],
      area: 'financeiro', risk: 'tela', exception: 'aprovacao', route: 'POST /api/finance/payment-batches/:id/approve', preview: { kind: 'entrada' } };
    expect(catalogWith(card).search('aprovar lote de pagamentos', everything)[0]).toMatchObject({ key: 'financeiro.aprovar_lote', note: 'Termina com um toque no DZ23.' });
  });

  it('dado do sistema anterior fica depois do atual', () => {
    const found = titles('notas');
    expect(found).toContain('Lista de notas fiscais');
    expect(found).not.toContain('Notas do sistema anterior');

    // Empate de palavras: sem o desconto, "antiga" viria antes pela ordem do nome.
    const current: FunctionCard = {
      key: 'sintetico.nova', title: 'Lista nova', description: 'SINTETICO.', keywords: [], route: 'GET /api/nova', groups: ['consultar'], area: 'vendas', risk: 'leitura',
      input: {}, foreignText: false, retry: { kind: 'unica' }, directory: false, since: 1,
    };
    const old: FunctionCard = { ...current, key: 'sintetico.antiga', title: 'Lista antiga', route: 'GET /api/antiga', legacy: true };
    const small = buildCatalog({ 'GET /api/nova': {}, 'GET /api/antiga': {} }, {}, [old, current], { exclusions: [], waiting: [] });
    expect(small.search('lista', everything).map((item) => item.title)).toEqual(['Lista nova', 'Lista antiga']);
  });

  it('devolve no máximo 8, ou menos se pedirem, em ordem fixa', () => {
    expect(titles('nota')).toHaveLength(8);
    expect(titles('nota', everything, 3)).toHaveLength(3);
    expect(titles('nota', everything, 50)).toHaveLength(8);
    expect(titles('nota')).toEqual(titles('nota'));
  });

  it('busca vazia, só de palavras soltas ou sem sentido não devolve nada', () => {
    expect(titles('')).toEqual([]);
    expect(titles('  de a o ')).toEqual([]);
    expect(titles('zzzxqw')).toEqual([]);
  });

  it('o resultado não mostra o endereço da rota nem a fase do projeto', () => {
    const text = JSON.stringify([...catalog.search('nota', everything), ...catalog.search('estoque', everything), ...catalog.search('usuário', everything)]);
    expect(text).not.toMatch(/\/api\/|"F[789]"/u);
  });

  it('cada consulta é achada pelo próprio título', () => {
    const lost = reads.filter((card) => !catalog.search(card.title, everything).some((item) => item.status === 'disponivel' && item.key === card.key));
    expect(lost.map((card) => card.key)).toEqual([]);
  });

  it('cada função em espera é achada pelo próprio título', () => {
    const lost = CATALOG_LISTS.waiting.filter((item) => !titles(item.title).includes(item.title));
    expect(lost.map((item) => item.route)).toEqual([]);
  });

  it('chave leva à ficha', () => {
    expect(catalog.get('financeiro.titulos')?.route).toBe('GET /api/finance/titles');
    expect(catalog.get('nada.disso')).toBeUndefined();
  });
});
