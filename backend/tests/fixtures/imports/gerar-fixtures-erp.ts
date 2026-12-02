import { writeFileSync } from 'node:fs';

import { UTF8_BOM } from '../../../api/src/imports/templates.js';
import { buildXlsx } from '../../helpers/xlsx-builder.js';

/*
 * F2-E2: gera as planilhas de exemplo dos outros ERPs (dados SINTÉTICOS: nomes inventados, CPF/CNPJ
 * calculados aqui com dígito válido só para teste, e-mails em `.test`). Só os CABEÇALHOS seguem o
 * layout de cada sistema (fontes em backend/api/src/imports/sources/*.ts e em
 * evidencias/F02/E2/layouts.md). Rode de novo só se mudar um layout:
 *   `npx tsx tests/fixtures/imports/gerar-fixtures-erp.ts` (a partir de backend/).
 * Tiny/Olist clientes não tem fixture: o layout de contatos não é documentado em texto (BLOCKED).
 */
const dir = new URL('./', import.meta.url);

function digits(seed: string, size: number): number[] {
  return [...seed.padEnd(size, '0').slice(0, size)].map(Number);
}

function cpf(seed: string): string {
  const base = digits(seed, 9);
  for (const length of [9, 10]) {
    const sum = base.slice(0, length).reduce((total, digit, index) => total + digit * (length + 1 - index), 0);
    const rest = (sum * 10) % 11;
    base.push(rest === 10 ? 0 : rest);
  }
  return base.join('');
}

function cnpj(seed: string): string {
  const base = digits(seed, 12);
  for (const weights of [[5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2], [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]]) {
    const sum = weights.reduce((total, weight, index) => total + base[index]! * weight, 0);
    const rest = sum % 11;
    base.push(rest < 2 ? 0 : 11 - rest);
  }
  return base.join('');
}

function csv(rows: Array<Array<string | null>>, delimiter: ';' | ','): string {
  return rows.map((row) => row.map((cell) => {
    const value = cell ?? '';
    return value.includes(delimiter) || value.includes('"') || value.includes('\n') ? `"${value.replace(/"/gu, '""')}"` : value;
  }).join(delimiter)).join('\r\n') + '\r\n';
}

/* Conta Azul — clientes (CSV com vírgula, UTF-8): CPF e CNPJ em colunas separadas. */
writeFileSync(new URL('conta-azul-clientes.csv', dir), csv([
  ['Nome do cliente', 'Razão Social', 'CNPJ', 'CPF', 'RG', 'Optante pelo SIMPLES', 'Inscrição Estadual', 'Indicador de inscrição estadual',
    'Inscrição Suframa', 'Inscrição Municipal', 'E-mail', 'Telefone', 'Celular', 'Data de nascimento / Fundação', 'CEP', 'Endereço', 'Número',
    'Complemento', 'Bairro', 'Cidade', 'Estado', 'Código do cliente', 'Observações'],
  ['Ana Azul Sintética', null, null, cpf('314159265'), '123456', null, null, null, null, null, 'ana@exemplo.test', '1130000001', '(47) 99999-0001',
    '15/03/1990', '89010000', 'Rua Fictícia', '10', null, 'Centro', 'Blumenau', 'SC', 'CLI-1', 'Cliente de teste'],
  ['Padaria Azul', 'Padaria Azul Fictícia Ltda', cnpj('271828180001'), null, null, 'Sim', null, 'Contribuinte isento', null, null,
    'padaria@exemplo.test', '4730000002', null, '01/02/2010', '89010001', 'Av. Exemplo', '200', 'Loja 1', 'Centro', 'Blumenau', 'SC', 'CLI-2', null],
], ','));

/* Conta Azul — produtos (XLSX). */
writeFileSync(new URL('conta-azul-produtos.xlsx', dir), buildXlsx([
  ['Nome do produto', 'Código', 'Unidade', 'Valor de venda', 'Custo', 'Quantidade', 'Peso líquido', 'Peso bruto', 'Origem', 'NCM', 'CEST', 'Código de barras'],
  ['Caneca Azul Sintética', 'CA-CAN-01', 'UN', '29,90', '12,00', '10', '0.3', '0.35', '0', '6912.00.00', null, null],
  ['Café Fictício 500 g', 'CA-CAF-02', 'PC', 18.5, 9.2, '1.5', null, null, '0', '09012100', null, null],
], { sharedStrings: true }));

/* Bling — contatos (CSV com ponto e vírgula, Windows-1252, como o Excel brasileiro salva). */
writeFileSync(new URL('bling-clientes.csv', dir), Buffer.from(csv([
  ['ID', 'Código', 'Nome', 'Fantasia', 'Endereço', 'Número', 'Complemento', 'Bairro', 'CEP', 'Cidade', 'UF', 'Fone', 'Celular', 'E-mail',
    'Web Site', 'Tipo pessoa', 'CNPJ / CPF', 'IE / RG', 'Situação', 'Observações'],
  ['101', 'B-1', 'João Bling Sintético', null, 'Rua Teste', '15', null, 'Vila Exemplo', '01310-100', 'São Paulo', 'SP', '(11) 3000-0003',
    '(11) 90000-0003', 'joao@exemplo.test', null, 'Pessoa Física', cpf('161803398'), '12.345.678-9', 'Ativo', null],
  ['102', 'B-2', 'Mercearia Fictícia Ltda', 'Mercearia do Teste', 'Rua das Flores', '300', 'Fundos', 'Centro', '13010-000', 'Campinas', 'SP',
    '(19) 3000-0004', null, 'contato@mercearia.test', 'www.mercearia.test', 'Pessoa Jurídica', cnpj('141421356001'), 'ISENTO', 'Ativo', 'Paga em dia'],
], ';'), 'latin1'));

/* Bling — produtos (CSV com ponto e vírgula, UTF-8). */
writeFileSync(new URL('bling-produtos.csv', dir), `${UTF8_BOM}${csv([
  ['ID', 'Código', 'Descrição', 'Unidade', 'NCM', 'Origem', 'Preço', 'Valor IPI fixo', 'Observações', 'Situação', 'Estoque', 'Preço de custo',
    'Cód no fornecedor', 'Fornecedor', 'Peso líquido (Kg)', 'Peso bruto (Kg)', 'GTIN/EAN', 'Descrição complementar'],
  ['501', 'BL-CAM-P', 'Camiseta Sintética P', 'UN', '6109.10.00', '0', '49,90', null, null, 'Ativo', '5', '20,00', null, null, '0,2', '0,25', null, 'Algodão de teste'],
  ['502', 'BL-BON-01', 'Boné Fictício', 'UN', '65050090', '2', '35,00', null, null, 'Ativo', '0', '15,50', null, null, null, null, null, null],
], ';')}`);

/* Omie — clientes e fornecedores (XLSX). */
writeFileSync(new URL('omie-clientes.xlsx', dir), buildXlsx([
  ['Código de Integração', 'Razão Social', 'Nome Fantasia', 'CNPJ/CPF', 'Pessoa Física', 'Inscrição Estadual', 'Inscrição Municipal', 'E-mail',
    'Telefone', 'CEP', 'Endereço', 'Número', 'Complemento', 'Bairro', 'Cidade', 'Estado', 'Observação'],
  ['OM-1', 'Construtora Fictícia S.A.', 'Construtora Teste', cnpj('173205080001'), 'N', null, null, 'obras@exemplo.test', '(31) 3000-0005',
    '30130-000', 'Av. Sintética', '1000', null, 'Funcionários', 'Belo Horizonte', 'MG', 'Cliente desde 2020'],
  ['OM-2', 'Beatriz Omie Sintética', null, cpf('223606797'), 'S', null, null, 'bia@exemplo.test', '(31) 3000-0006',
    '30130-001', 'Rua Teste', '12', 'Apto 3', 'Centro', 'Belo Horizonte', 'MG', null],
], { sharedStrings: true }));

/* Omie — produtos (XLSX). */
writeFileSync(new URL('omie-produtos.xlsx', dir), buildXlsx([
  ['Código de Integração', 'Código do Produto', 'Descrição do Produto', 'Código NCM', 'Unidade', 'Valor Unitário', 'Código EAN (GTIN)',
    'Local de Estoque', 'Tipo do Produto (Bloco K)', 'Origem da Mercadoria'],
  ['OP-1', 'OM-PAR-01', 'Parafuso Sintético 6 mm', '7318.15.00', 'CX', '12,40', null, 'Depósito', '00 - Mercadoria para Revenda', '0'],
  ['OP-2', 'OM-POR-02', 'Porca Fictícia 6 mm', '73181600', 'CX', 8.9, null, 'Depósito', '00 - Mercadoria para Revenda', '0 - Nacional'],
], { sharedStrings: true }));

/* Tiny (Olist) — produtos (XLSX). */
writeFileSync(new URL('tiny-produtos.xlsx', dir), buildXlsx([
  ['ID', 'Código (SKU)', 'Descrição', 'Unidade', 'NCM', 'Origem', 'Preço', 'Preço de custo', 'GTIN/EAN', 'Categoria', 'Tipo de Produto', 'Imagem 1'],
  ['9001', 'TN-CAD-01', 'Caderno Sintético 96 folhas', 'UN', '4820.20.00', '0', '15,90', '7,00', null, 'Papelaria >> Cadernos', 'S', null],
  ['9002', 'TN-LAP-02', 'Lápis Fictício HB', 'UN', '96091000', '0', '1,50', '0,40', null, 'Papelaria', 'S', null],
], { sharedStrings: true }));
