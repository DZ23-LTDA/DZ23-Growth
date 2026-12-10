import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { InMemoryCatalogRepository } from '../api/src/catalog/index.js';
import { ImportService, inMemoryImportBackend } from '../api/src/imports/index.js';
import { IMPORT_SOURCE_DEFINITIONS, detectSource, getSourceDefinition, sourceColumnMap } from '../api/src/imports/sources/index.js';
import { InMemoryPartiesRepository } from '../api/src/parties/index.js';

import type { ImportContext, ImportTarget } from '../api/src/imports/index.js';

/*
 * F2-E2: migração de cadastros vindos de outro ERP (Conta Azul, Bling, Omie, Tiny) pelo motor da
 * E1. Cada fixture é SINTÉTICA e só copia os cabeçalhos do layout do sistema; o teste confere a
 * origem detectada, o mapeamento automático e que a prévia não tem erro. Cabeçalho desconhecido
 * não chuta origem: a tela pede o mapeamento manual.
 */
const scope = { tenantId: 'tenant-e2', companyId: 'empresa-a' };
const fixture = (name: string) => readFileSync(new URL(`./fixtures/imports/${name}`, import.meta.url));

function setup() {
  const parties = new InMemoryPartiesRepository();
  const catalog = new InMemoryCatalogRepository();
  const service = new ImportService(inMemoryImportBackend({ parties, catalog }));
  const context: ImportContext<unknown> = { scope, actorId: 'user-dono', audit: async () => undefined };
  return { parties, catalog, service, context };
}

async function previewRows(file: string, target: ImportTarget, source?: 'conta_azul' | 'bling' | 'omie' | 'tiny' | 'dz23' | 'planilha') {
  const { service, context, parties, catalog } = setup();
  const preview = await service.preview(context, { target, fileName: file, content: fixture(file), ...(source ? { source } : {}) });
  const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 50 });
  return { preview, rows: rows.items, service, context, parties, catalog };
}

const mapped = (columnMap: ReadonlyArray<{ header: string; field: string | null }>) =>
  Object.fromEntries(columnMap.filter((entry) => entry.field !== null).map((entry) => [entry.header, entry.field]));

describe('F2-E2: cada layout é reconhecido (confiança ≥ 0,8)', () => {
  const cases: Array<[string, ImportTarget, string]> = [
    ['conta-azul-clientes.csv', 'clientes', 'conta_azul'],
    ['conta-azul-produtos.xlsx', 'produtos', 'conta_azul'],
    ['bling-clientes.csv', 'clientes', 'bling'],
    ['bling-produtos.csv', 'produtos', 'bling'],
    ['omie-clientes.xlsx', 'clientes', 'omie'],
    ['omie-produtos.xlsx', 'produtos', 'omie'],
    ['tiny-produtos.xlsx', 'produtos', 'tiny'],
  ];
  it.each(cases)('%s → %s', async (file, target, source) => {
    const { preview } = await previewRows(file, target);
    expect(preview.detectedSource).toBe(source);
  });

  it.each(cases)('detectSource(%s) devolve a origem com confiança ≥ 0,8', async (file, target, source) => {
    const { preview } = await previewRows(file, target);
    const detected = detectSource(preview.columnMap.map((entry) => entry.header), target);
    expect(detected?.source).toBe(source);
    expect(detected!.confidence).toBeGreaterThanOrEqual(0.8);
  });

  it('o modelo do DZ23 continua "dz23" e a planilha qualquer continua "planilha"', async () => {
    expect((await previewRows('clientes-dz23.csv', 'clientes')).preview.detectedSource).toBe('dz23');
    expect((await previewRows('windows-1252.csv', 'clientes')).preview.detectedSource).toBe('planilha');
  });

  it('cabeçalhos desconhecidos → null (a tela pede o mapeamento manual)', () => {
    expect(detectSource(['Coluna A', 'Coluna B', 'Valor'], 'clientes')).toBeNull();
    expect(detectSource(['Nome', 'CPF', 'E-mail', 'Cidade'], 'clientes')).toBeNull();
    expect(detectSource([], 'produtos')).toBeNull();
  });

  it('cabeçalho de outro ERP só com colunas genéricas não vira esse ERP (precisa da assinatura)', () => {
    // "Fone" é cabeçalho do Bling, mas sem nenhum da assinatura (IE / RG, Tipo pessoa...) não é Bling.
    expect(detectSource(['Nome', 'E-mail', 'CEP', 'Cidade', 'Fone'], 'clientes')).toBeNull();
    // Todos rótulos do modelo do DZ23: continua o modelo do DZ23 (regra da E1).
    expect(detectSource(['Nome', 'E-mail', 'CEP', 'Cidade', 'Bairro'], 'clientes')).toEqual({ source: 'dz23', confidence: 1 });
  });

  it('o registro tem as quatro origens e o Tiny só para produtos (contatos sem layout público)', () => {
    expect(IMPORT_SOURCE_DEFINITIONS.map((definition) => definition.id)).toEqual(['conta_azul', 'bling', 'omie', 'tiny']);
    expect(getSourceDefinition('tiny')!.targets).toEqual(['produtos']);
    // F3-C7: a Conta Azul ganhou o layout de lançamentos financeiros (contas a pagar e a receber).
    expect(getSourceDefinition('conta_azul')!.targets).toEqual(['clientes', 'fornecedores', 'produtos', 'finance-titles']);
    expect(detectSource(['Código', 'Nome', 'Fantasia', 'Tipo pessoa', 'CPF/CNPJ'], 'fornecedores')?.source).not.toBe('tiny');
  });
});

describe('F2-E2: clientes de outro ERP pela importação da E1 (0 erros, campos mapeados)', () => {
  it('Conta Azul: CPF e CNPJ em colunas separadas, razão social, IE isento', async () => {
    const { preview, rows } = await previewRows('conta-azul-clientes.csv', 'clientes');
    expect(preview.counts).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0 });
    expect(preview.sampleErrors).toEqual([]);
    expect(mapped(preview.columnMap)).toMatchObject({
      'Nome do cliente': 'name', CPF: 'document', CNPJ: 'cnpj', 'E-mail': 'email', Telefone: 'phone', Celular: 'mobile', CEP: 'postalCode',
      'Endereço': 'street', 'Número': 'number', Bairro: 'district', Cidade: 'city', Estado: 'state',
    });
    for (const header of ['RG', 'Optante pelo SIMPLES', 'Código do cliente', 'Inscrição Municipal']) expect(mapped(preview.columnMap)[header]).toBeUndefined();
    expect(rows[0]!.normalized).toMatchObject({
      kind: 'pf', name: 'Ana Azul Sintética', document: { kind: 'cpf', value: '31415926590' }, email: 'ana@exemplo.test', phone: '1130000001',
      mobile: '(47) 99999-0001', birthDate: '1990-03-15', addresses: [{ postalCode: '89010000', street: 'Rua Fictícia', number: '10', city: 'Blumenau', state: 'SC' }],
    });
    expect(rows[1]!.normalized).toMatchObject({
      kind: 'pj', name: 'Padaria Azul Fictícia Ltda', tradeName: 'Padaria Azul', document: { kind: 'cnpj', value: '27182818000129' },
      stateRegistration: 'ISENTO', stateRegistrationUf: 'SC', taxpayerIndicator: 'isento',
    });
  });

  it('Conta Azul: CPF e CNPJ preenchidos na mesma linha → erro na linha, nada é descartado em silêncio', async () => {
    const { service, context } = setup();
    const content = Buffer.from('Nome do cliente,CNPJ,CPF,Optante pelo SIMPLES\r\nDupla,27182818000129,31415926590,Não\r\n');
    const preview = await service.preview(context, { target: 'clientes', fileName: 'ca.csv', content });
    expect(preview.detectedSource).toBe('conta_azul');
    expect(preview.counts.invalid).toBe(1);
    expect(preview.sampleErrors[0]).toBe('Linha 2, coluna CPF: preencha só o CPF (pessoa física) ou só o CNPJ (pessoa jurídica), não os dois.');
  });

  it('Bling (Windows-1252, ;): tipo de pessoa por extenso, IE/RG vira IE só na pessoa jurídica', async () => {
    const { preview, rows } = await previewRows('bling-clientes.csv', 'clientes');
    expect(preview.counts).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0 });
    expect(mapped(preview.columnMap)).toMatchObject({
      Nome: 'name', Fantasia: 'tradeName', 'Tipo pessoa': 'kind', 'CNPJ / CPF': 'document', 'IE / RG': 'stateRegistration', Fone: 'phone',
      Celular: 'mobile', 'E-mail': 'email', 'Endereço': 'street', CEP: 'postalCode', Cidade: 'city', UF: 'state', 'Observações': 'notes',
    });
    for (const header of ['ID', 'Código', 'Situação', 'Web Site']) expect(mapped(preview.columnMap)[header]).toBeUndefined();
    expect(rows[0]!.normalized).toMatchObject({ kind: 'pf', name: 'João Bling Sintético', document: { kind: 'cpf' }, addresses: [{ city: 'São Paulo', state: 'SP' }] });
    expect(rows[0]!.normalized).not.toHaveProperty('stateRegistration');
    expect(rows[1]!.normalized).toMatchObject({ kind: 'pj', tradeName: 'Mercearia do Teste', stateRegistration: 'ISENTO', notes: 'Paga em dia' });
  });

  it('Omie (XLSX): razão social, "Pessoa Física" S/N define o tipo', async () => {
    const { preview, rows } = await previewRows('omie-clientes.xlsx', 'clientes');
    expect(preview.counts).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0 });
    expect(mapped(preview.columnMap)).toMatchObject({
      'Razão Social': 'name', 'Nome Fantasia': 'tradeName', 'CNPJ/CPF': 'document', 'Pessoa Física': 'personFlag', 'E-mail': 'email',
      Telefone: 'phone', CEP: 'postalCode', 'Endereço': 'street', Cidade: 'city', Estado: 'state', 'Observação': 'notes',
    });
    expect(mapped(preview.columnMap)['Código de Integração']).toBeUndefined();
    expect(rows[0]!.normalized).toMatchObject({ kind: 'pj', name: 'Construtora Fictícia S.A.', tradeName: 'Construtora Teste', document: { kind: 'cnpj' } });
    expect(rows[1]!.normalized).toMatchObject({ kind: 'pf', name: 'Beatriz Omie Sintética', document: { kind: 'cpf' } });
  });

  it('fornecedores aceitam o mesmo layout de contatos', async () => {
    const { preview, rows } = await previewRows('bling-clientes.csv', 'fornecedores');
    expect(preview.detectedSource).toBe('bling');
    expect(preview.counts.invalid).toBe(0);
    expect(rows[1]!.normalized).toMatchObject({ roles: ['supplier'] });
  });

  it('gravar a migração cria os cadastros (mesmo motor, mesmo lote)', async () => {
    const { preview, service, context, parties } = await previewRows('conta-azul-clientes.csv', 'clientes');
    const result = await service.commit(context, preview.batchId, { duplicateMode: 'pular', idempotencyKey: 'e2-conta-azul-1', canUpdate: () => true });
    expect(result).toMatchObject({ status: 'concluida', created: 2, updated: 0, skipped: 0 });
    const page = await parties.list(scope, { roles: ['customer'], page: 1, pageSize: 10 });
    expect(page.items.map((party) => party.name).sort()).toEqual(['Ana Azul Sintética', 'Padaria Azul Fictícia Ltda']);
    expect(page.items.every((party) => party.importBatchId === preview.batchId)).toBe(true);
  });
});

describe('F2-E2: produtos de outro ERP (0 erros: SKU, nome, preço, NCM, unidade)', () => {
  it.each([
    ['conta-azul-produtos.xlsx', { 'Nome do produto': 'name', 'Código': 'sku', Unidade: 'unit', 'Valor de venda': 'salePrice', Custo: 'costPrice', NCM: 'ncm', Origem: 'origin' }, ['Quantidade', 'Peso líquido'],
      { name: 'Caneca Azul Sintética', sku: 'CA-CAN-01', unit: 'UN', salePriceCents: 2990, costPriceCents: 1200, fiscal: { ncm: '69120000', origin: 0 } }],
    ['bling-produtos.csv', { 'Código': 'sku', 'Descrição': 'name', Unidade: 'unit', NCM: 'ncm', Origem: 'origin', 'Preço': 'salePrice', 'Preço de custo': 'costPrice', 'GTIN/EAN': 'gtin', 'Descrição complementar': 'description' }, ['ID', 'Estoque', 'Situação', 'Observações'],
      { name: 'Camiseta Sintética P', sku: 'BL-CAM-P', unit: 'UN', salePriceCents: 4990, costPriceCents: 2000, description: 'Algodão de teste', fiscal: { ncm: '61091000', origin: 0 } }],
    ['omie-produtos.xlsx', { 'Código do Produto': 'sku', 'Descrição do Produto': 'name', 'Código NCM': 'ncm', Unidade: 'unit', 'Valor Unitário': 'salePrice', 'Código EAN (GTIN)': 'gtin', 'Origem da Mercadoria': 'origin' }, ['Local de Estoque', 'Tipo do Produto (Bloco K)'],
      { name: 'Parafuso Sintético 6 mm', sku: 'OM-PAR-01', unit: 'CX', salePriceCents: 1240, fiscal: { ncm: '73181500', origin: 0 } }],
    ['tiny-produtos.xlsx', { 'Código (SKU)': 'sku', 'Descrição': 'name', Unidade: 'unit', NCM: 'ncm', Origem: 'origin', 'Preço': 'salePrice', 'Preço de custo': 'costPrice', 'GTIN/EAN': 'gtin', 'Tipo de Produto': 'productKind' }, ['ID', 'Categoria', 'Imagem 1'],
      { name: 'Caderno Sintético 96 folhas', sku: 'TN-CAD-01', unit: 'UN', salePriceCents: 1590, costPriceCents: 700, fiscal: { ncm: '48202000', origin: 0 } }],
  ])('%s', async (file, expectedMap, ignored, firstRow) => {
    const { preview, rows } = await previewRows(file, 'produtos');
    expect(preview.counts).toEqual({ total: 2, valid: 2, invalid: 0, duplicates: 0 });
    expect(preview.sampleErrors).toEqual([]);
    expect(mapped(preview.columnMap)).toMatchObject(expectedMap);
    for (const header of ignored) expect(mapped(preview.columnMap)[header]).toBeUndefined();
    expect(rows[0]!.normalized).toMatchObject({ type: 'produto', format: 'simples', ...firstRow });
  });

  it('Omie: origem "0 - Nacional" vira o código 0; preço numérico do Excel vira centavos', async () => {
    const { rows } = await previewRows('omie-produtos.xlsx', 'produtos');
    expect(rows[1]!.normalized).toMatchObject({ sku: 'OM-POR-02', salePriceCents: 890, fiscal: { origin: 0 } });
  });

  it('Tiny: linha de variação ou kit é recusada com orientação (só item simples entra por planilha)', async () => {
    const { service, context } = setup();
    const content = Buffer.from('ID;Código (SKU);Descrição;Unidade;Preço;Tipo de Produto\r\n1;TN-1;Camiseta;UN;10,00;V\r\n2;TN-2;Kit presente;UN;20,00;K\r\n3;TN-3;Lápis;UN;1,00;S\r\n');
    const preview = await service.preview(context, { target: 'produtos', fileName: 'tiny.csv', content });
    expect(preview.detectedSource).toBe('tiny');
    expect(preview.counts).toEqual({ total: 3, valid: 1, invalid: 2, duplicates: 0 });
    expect(preview.sampleErrors[0]).toBe('Linha 2, coluna Tipo de Produto: variação e kit não entram por planilha. Importe o item simples e cadastre a variação ou o kit na tela do item.');
  });
});

describe('F2-E2: origem escolhida, cabeçalho abaixo de linhas de instrução e mapeamento manual', () => {
  it('origem escolhida pelo usuário manda no mapeamento, mesmo sem detectar', async () => {
    const { service, context } = setup();
    const content = Buffer.from('Nome;CNPJ / CPF;Fone\r\nCliente Avulso Sintético;;(11) 3000-0009\r\n');
    const preview = await service.preview(context, { target: 'clientes', fileName: 'contatos.csv', content, source: 'bling' });
    expect(preview.detectedSource).toBe('bling');
    expect(mapped(preview.columnMap)).toEqual({ Nome: 'name', 'CNPJ / CPF': 'document', Fone: 'phone' });
    expect(preview.counts.invalid).toBe(0);
  });

  it('linhas de título/instrução acima do cabeçalho do ERP são puladas (até 5)', async () => {
    const { service, context } = setup();
    const content = Buffer.from('Planilha de importação de produtos;;;\r\nPreencha a partir da linha 3;;;\r\nCódigo do Produto;Descrição do Produto;Código NCM;Unidade\r\nOM-1;Arruela Sintética;7318.22.00;UN\r\n');
    const preview = await service.preview(context, { target: 'produtos', fileName: 'omie.csv', content });
    expect(preview.detectedSource).toBe('omie');
    expect(preview.counts).toEqual({ total: 1, valid: 1, invalid: 0, duplicates: 0 });
    const rows = await service.rows(scope, preview.batchId, { page: 1, pageSize: 10 });
    expect(rows.items[0]).toMatchObject({ rowNumber: 4, status: 'valida' });
  });

  it('remapear aceita o campo auxiliar da origem (CNPJ da Conta Azul) e recusa campo inventado', async () => {
    const { service, context } = setup();
    const content = Buffer.from('Nome do cliente,Documento PJ,Optante pelo SIMPLES\r\nLoja Sintética,27182818000129,Sim\r\n');
    const preview = await service.preview(context, { target: 'clientes', fileName: 'ca.csv', content });
    expect(preview.detectedSource).toBe('conta_azul');
    const column = preview.columnMap.find((entry) => entry.header === 'Documento PJ')!.column;
    const remapped = await service.updateMapping(context, preview.batchId, [{ column, field: 'cnpj' }]);
    expect(remapped.counts).toMatchObject({ valid: 1, invalid: 0 });
    await expect(service.updateMapping(context, preview.batchId, [{ column, field: 'inventado' }])).rejects.toMatchObject({ code: 'IMPORT_MAPPING_INVALID' });
  });

  it('sourceColumnMap: a origem mapeia primeiro, os apelidos genéricos completam, ignorados ficam sem campo', () => {
    const map = sourceColumnMap('bling', 'produtos', ['Código', 'Descrição', 'Situação', 'Código de barras (GTIN)']);
    expect(map.map((entry) => entry.field)).toEqual(['sku', 'name', null, 'gtin']);
    expect(sourceColumnMap('planilha', 'produtos', ['Código', 'Descrição']).map((entry) => entry.field)).toEqual(['sku', 'description']);
  });
});
