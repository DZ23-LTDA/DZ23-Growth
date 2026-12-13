import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, gunzipSync } from 'node:zlib';

import { afterEach, describe, expect, it } from 'vitest';

import { readFiscalReferenceDirectory } from '../api/src/fiscal-reference/index.js';
import { normalizeFiscalCode } from '../shared/src/fiscal-codes.js';
import {
  ConversaoFiscalError,
  csvDaTabela,
  escreverEntrega,
  gzipDeterministico,
  lerJsonOuNulo,
  serialExcelParaIso,
} from '../scripts/tabelas-fiscais/b2-comum.js';
import { converterCfop } from '../scripts/tabelas-fiscais/converter-cfop.js';
import {
  CONTAGENS_ESPERADAS_MOC,
  atributosDaDescricao,
  atributosIbsCbs,
  conferirContagensMoc,
  converterCstIbsCbs,
  converterCstsDoMoc,
  extrairDominiosMoc,
} from '../scripts/tabelas-fiscais/converter-cst.js';
import { lerXlsx } from '../scripts/tabelas-fiscais/b2-xlsx.js';

import type { LinhaTabela } from '../scripts/tabelas-fiscais/b2-comum.js';
import type { PecaPdf } from '../scripts/tabelas-fiscais/converter-cst.js';

/*
 * F4-B2: CFOP e CST/CSOSN oficiais. Parte 1 e 2 testam os conversores com planilhas e páginas de PDF
 * SINTETICAS (nada de dado oficial aqui dentro); a parte 3 confere os seis CSV versionados que o
 * importador da F2/B1 vai carregar (contagem, hash, forma do código, amostras do original).
 */
const dataDir = fileURLToPath(new URL('../data/tabelas-fiscais/', import.meta.url));

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dz23-f4b2-'));
  temps.push(dir);
  return dir;
}

// ---------------------------------------------------------------------------------------------
// Construtor de .xlsx sintético (zip + XML mínimo) para provar o leitor e os conversores.
// ---------------------------------------------------------------------------------------------
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: Record<string, string>): Buffer {
  const locais: Buffer[] = [];
  const centrais: Buffer[] = [];
  let deslocamento = 0;
  for (const [nome, texto] of Object.entries(files)) {
    const nomeBytes = Buffer.from(nome, 'utf8');
    const dados = Buffer.from(texto, 'utf8');
    const comprimido = deflateRawSync(dados);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc32(dados), 14);
    local.writeUInt32LE(comprimido.length, 18);
    local.writeUInt32LE(dados.length, 22);
    local.writeUInt16LE(nomeBytes.length, 26);
    locais.push(local, nomeBytes, comprimido);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(crc32(dados), 16);
    central.writeUInt32LE(comprimido.length, 20);
    central.writeUInt32LE(dados.length, 24);
    central.writeUInt16LE(nomeBytes.length, 28);
    central.writeUInt32LE(deslocamento, 42);
    centrais.push(central, nomeBytes);
    deslocamento += 30 + nomeBytes.length + comprimido.length;
  }
  const diretorio = Buffer.concat(centrais);
  const fim = Buffer.alloc(22);
  fim.writeUInt32LE(0x06054b50, 0);
  fim.writeUInt16LE(Object.keys(files).length, 8);
  fim.writeUInt16LE(Object.keys(files).length, 10);
  fim.writeUInt32LE(diretorio.length, 12);
  fim.writeUInt32LE(deslocamento, 16);
  return Buffer.concat([...locais, diretorio, fim]);
}

type Celula = string | number | null;
type AbaSintetica = { nome: string; linhas: Celula[][] };

const esc = (texto: string): string => texto.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;');

function xlsx(abas: AbaSintetica[]): Buffer {
  const compartilhados: string[] = [];
  const indice = (texto: string): number => {
    const achado = compartilhados.indexOf(texto);
    if (achado >= 0) return achado;
    compartilhados.push(texto);
    return compartilhados.length - 1;
  };
  const arquivos: Record<string, string> = {
    '[Content_Types].xml': '<Types/>',
    'xl/workbook.xml': `<workbook xmlns:r="x"><sheets>${abas.map((aba, i) => `<sheet name="${esc(aba.nome)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships>${abas.map((_aba, i) => `<Relationship Id="rId${i + 1}" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}</Relationships>`,
  };
  abas.forEach((aba, i) => {
    const linhas = aba.linhas.map((linha, r) => {
      const celulas = linha.map((valor, c) => {
        const ref = `${String.fromCharCode(65 + c)}${r + 1}`;
        if (valor === null) return `<c r="${ref}" s="1"/>`;
        if (typeof valor === 'number') return `<c r="${ref}"><v>${valor}</v></c>`;
        return `<c r="${ref}" t="s"><v>${indice(valor)}</v></c>`;
      });
      return `<row r="${r + 1}">${celulas.join('')}</row>`;
    });
    arquivos[`xl/worksheets/sheet${i + 1}.xml`] = `<worksheet><sheetData>${linhas.join('')}<row r="${aba.linhas.length + 1}"/></sheetData></worksheet>`;
  });
  arquivos['xl/sharedStrings.xml'] = `<sst>${compartilhados.map((texto) => `<si><t xml:space="preserve">${esc(texto)}</t></si>`).join('')}</sst>`;
  return zip(arquivos);
}

// ---------------------------------------------------------------------------------------------
// Parte 1: leitor de planilha e conversor do CFOP.
// ---------------------------------------------------------------------------------------------
const CFOP_CABECALHO = ['CFOP', 'Início de vigência', 'Fim de vigência', 'indNFe', 'indComunica', 'indTransp', 'indDevol', 'indRetor', 'indAnula', 'indRemes', 'indComb', 'indExcIBSCBS', 'Título do CFOP', 'Descrição (nota explicativa)'];

/** [codigo, inicio, fim, indNFe, indComunica, indTransp, indDevol, indRetor, indAnula, indRemes, indComb, indExcIBSCBS, título] */
function cfopLinha(codigo: string | number, inicio: number, fim: number | null, flags: number[], titulo: string): Celula[] {
  return [codigo, inicio, fim, ...flags, titulo, `Nota explicativa SINTETICO de ${String(codigo)}`];
}

const SEM_FLAGS = [1, 0, 0, 0, 0, 0, 0, 0, 0];

function cfopPlanilha(linhas: Celula[][], cabecalho: string[] = CFOP_CABECALHO): Buffer {
  return xlsx([{ nome: 'CFOP', linhas: [cabecalho, ...linhas] }]);
}

describe('F4-B2: leitor de planilha e CFOP (planilha SINTETICA)', () => {
  it('lê abas, texto compartilhado, números, entidades XML e ignora linhas vazias', () => {
    const abas = lerXlsx(xlsx([{ nome: 'Aba & 1', linhas: [['A', 'B"<x>'], [5102, null, 'terceira']] }, { nome: 'Outra', linhas: [['só']] }]));
    expect(abas.map((aba) => aba.nome)).toEqual(['Aba & 1', 'Outra']);
    expect(abas[0]!.linhas).toEqual([
      { numero: 1, celulas: { A: 'A', B: 'B"<x>' } },
      { numero: 2, celulas: { A: '5102', C: 'terceira' } },
    ]);
  });

  it('recusa arquivo que não é zip e entrada de zip truncada', () => {
    expect(() => lerXlsx(Buffer.from('isto não é um xlsx'))).toThrow(/zip/u);
    const bom = xlsx([{ nome: 'CFOP', linhas: [['x']] }]);
    expect(() => lerXlsx(bom.subarray(0, bom.length - 40))).toThrow();
  });

  it('converte a série de data do Excel e recusa texto que não seja série', () => {
    expect(serialExcelParaIso('38718')).toBe('2006-01-01');
    expect(serialExcelParaIso('43830')).toBe('2019-12-31');
    expect(() => serialExcelParaIso('2006-01-01')).toThrow(/série do Excel/u);
    expect(() => serialExcelParaIso('99999')).toThrow(/fora do intervalo/u);
  });

  it('deriva direção e abrangência pelo 1º dígito (MOC I08) e devolução/remessa dos indicadores oficiais', () => {
    const tabela = converterCfop(cfopPlanilha([
      cfopLinha('5102', 38718, null, SEM_FLAGS, 'Venda SINTETICO'),
      cfopLinha('1202', 38718, null, [1, 0, 0, 1, 0, 0, 0, 0, 0], 'Devolução SINTETICO'),
      cfopLinha('6102', 38718, null, SEM_FLAGS, 'Venda interestadual SINTETICO'),
      cfopLinha('2102', 38718, null, SEM_FLAGS, 'Compra interestadual SINTETICO'),
      cfopLinha('3102', 38718, null, SEM_FLAGS, 'Importação SINTETICO'),
      cfopLinha('7101', 38718, null, SEM_FLAGS, 'Exportação SINTETICO'),
      cfopLinha('5949', 38718, 43830, [1, 0, 0, 0, 0, 0, 1, 0, 0], 'Remessa SINTETICO'),
    ]));
    const por = (codigo: string): LinhaTabela => tabela.linhas.find((linha) => linha.code === codigo)!;
    expect(por('5102').attributes).toMatchObject({ direcao: 'saida', abrangencia: 'interna', devolucao: false, remessa: false });
    expect(por('1202').attributes).toMatchObject({ direcao: 'entrada', abrangencia: 'interna', devolucao: true, remessa: false });
    expect(por('6102').attributes).toMatchObject({ direcao: 'saida', abrangencia: 'interestadual' });
    expect(por('2102').attributes).toMatchObject({ direcao: 'entrada', abrangencia: 'interestadual' });
    expect(por('3102').attributes).toMatchObject({ direcao: 'entrada', abrangencia: 'exterior' });
    expect(por('7101').attributes).toMatchObject({ direcao: 'saida', abrangencia: 'exterior' });
    expect(por('5949').attributes).toMatchObject({ remessa: true, devolucao: false });
    expect(por('5949')).toMatchObject({ validFrom: '2006-01-01', validTo: '2019-12-31', description: 'Remessa SINTETICO' });
    expect(por('5102').validTo).toBeNull();
    expect(tabela.tipo).toBe('cfop');
  });

  it('guarda também os demais indicadores oficiais com nome claro', () => {
    const tabela = converterCfop(cfopPlanilha([cfopLinha('1201', 38718, null, [1, 1, 1, 1, 1, 1, 0, 2, 1], 'Tudo SINTETICO')]));
    expect(tabela.linhas[0]!.attributes).toEqual({
      abrangencia: 'interna',
      anulacao: true,
      combustivel: 2,
      comunicacao: true,
      devolucao: true,
      direcao: 'entrada',
      exclusivo_ibscbs: true,
      nfe: true,
      remessa: false,
      retorno: true,
      transporte: true,
    });
  });

  it('recusa planilha com cabeçalho diferente do oficial', () => {
    const cabecalho = [...CFOP_CABECALHO];
    cabecalho[6] = 'indDevolucao';
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 38718, null, SEM_FLAGS, 'x')], cabecalho))).toThrow(/cabeçalho/u);
  });

  it('recusa indicador fora do domínio, código fora da forma, repetido e título vazio', () => {
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 38718, null, [2, 0, 0, 0, 0, 0, 0, 0, 0], 'x')]))).toThrow(/indNFe/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 38718, null, [1, 0, 0, 0, 0, 0, 0, 3, 0], 'x')]))).toThrow(/indComb/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('4102', 38718, null, SEM_FLAGS, 'x')]))).toThrow(/CFOP/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('510', 38718, null, SEM_FLAGS, 'x')]))).toThrow(/CFOP/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 38718, null, SEM_FLAGS, 'x'), cfopLinha('5102', 38718, null, SEM_FLAGS, 'y')]))).toThrow(/repetido/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 38718, null, SEM_FLAGS, '  ')]))).toThrow(/título/u);
    expect(() => converterCfop(cfopPlanilha([cfopLinha('5102', 43830, 38718, SEM_FLAGS, 'x')]))).toThrow(/fim de vigência/u);
    expect(() => converterCfop(cfopPlanilha([]))).toThrow(/nenhuma linha/u);
  });

  it('o CSV sai ordenado, com aspas e ponto e vírgula escapados, e o gzip repete os mesmos bytes', () => {
    const tabela = converterCfop(cfopPlanilha([
      cfopLinha('6102', 38718, null, SEM_FLAGS, 'Com; ponto e vírgula e "aspas" SINTETICO'),
      cfopLinha('1102', 38718, null, SEM_FLAGS, 'Compra SINTETICO'),
    ]));
    const texto = csvDaTabela(tabela.linhas);
    const linhas = texto.split('\n');
    expect(linhas[0]).toBe('code;description;valid_from;valid_to;attributes');
    expect(linhas[1]!.startsWith('1102;Compra SINTETICO;2006-01-01;;')).toBe(true);
    expect(linhas[2]!.startsWith('6102;"Com; ponto e vírgula e ""aspas"" SINTETICO";2006-01-01;;')).toBe(true);
    expect(texto.endsWith('\n')).toBe(true);
    const gz = gzipDeterministico(texto);
    expect(gz.subarray(0, 10).toString('hex')).toBe('1f8b080000000000 02ff'.replace(' ', ''));
    expect(gzipDeterministico(texto).equals(gz)).toBe(true);
    expect(gunzipSync(gz).toString('utf8')).toBe(texto);
  });
});

// ---------------------------------------------------------------------------------------------
// Parte 2: CST/CSOSN do MOC (peças de texto SINTETICAS no formato do pdf.js: [texto, x, y, largura]).
// ---------------------------------------------------------------------------------------------
type LinhaDeTabela = { y: number; pai: string; campo: string; obs: string[] };

function cabecalhoMoc(tamX = 547): PecaPdf[] {
  return [['ID', tamX - 466, 530, 10], ['Campo', tamX - 418, 530, 30], ['Ele', tamX - 131, 530, 15], ['Pai', tamX - 100, 530, 15], ['Tipo', tamX - 70, 530, 15], ['Ocor.', tamX - 40, 530, 20], ['Tam.', tamX, 530, 20], ['Observação', tamX + 119, 530, 40]];
}

function paginaMoc(linhas: LinhaDeTabela[], opcoes: { tamX?: number; acima?: string[] } = {}): PecaPdf[] {
  const tamX = opcoes.tamX ?? 547;
  const obsX = tamX + 32;
  const pecas: PecaPdf[] = [...cabecalhoMoc(tamX)];
  pecas.push(['Nota Fiscal Eletrônica', 71, 570, 100], ['Página 1 / 153', 737, 15, 40]);
  (opcoes.acima ?? []).forEach((texto, i) => pecas.push([texto, obsX, 518 - 11 * i, 200]));
  for (const linha of linhas) {
    pecas.push(['E', tamX - 128, linha.y, 5], [linha.pai, tamX - 101, linha.y, 20], ['N', tamX - 65, linha.y, 5], ['1-1', tamX - 35, linha.y, 15], [linha.campo, 138, linha.y, 20], ['Tributação do ICMS', 190, linha.y, 90]);
    linha.obs.forEach((texto, i) => pecas.push([texto, obsX, linha.y - 11 * i, 300]));
  }
  return pecas;
}

const camposLinha = (y: number, pai: string, obs: string[], campo = 'CST'): LinhaDeTabela => ({ y, pai, campo, obs });

describe('FIX-O2: arquivo de entrega dos blocos (--bloco)', () => {
  it('arquivo ausente começa vazio; arquivo corrompido é recusado e NÃO é sobrescrito (nenhum bloco some calado)', () => {
    const dir = tempDir();
    expect(lerJsonOuNulo(join(dir, 'nao-existe.json'))).toBeNull();
    const corrupt = join(dir, 'bloco.json');
    writeFileSync(corrupt, '{"tabelas":[{"tipo":"cfop"', 'utf8');
    expect(() => lerJsonOuNulo(corrupt)).toThrow(ConversaoFiscalError);
    const linhas: LinhaTabela[] = [{ code: '5102', description: 'Venda SINTETICA', validFrom: '2026-01-01', validTo: null, attributes: {} }];
    const tabela = { tipo: 'cfop', linhas } as unknown as Parameters<typeof escreverEntrega>[1][number]['tabela'];
    expect(() => escreverEntrega({ originais: dir, saida: join(dir, 'saida'), bloco: corrupt, evidencia: null },
      [{ tabela, arquivos: { texto: 'x', gz: Buffer.from('x') } }], { arquivo: 'SINTETICO' })).toThrow(ConversaoFiscalError);
    expect(readFileSync(corrupt, 'utf8')).toBe('{"tabelas":[{"tipo":"cfop"');
  });
});

describe('F4-B2: extração dos domínios CST/CSOSN do MOC (peças SINTETICAS)', () => {
  it('lê a linha CST pela coluna Observação, junta as continuações e classifica pelo grupo pai', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'N02', ['00=Tributada integralmente SINTETICO.']), camposLinha(200, 'N03', ['10=Tributada e com cobrança do ICMS por', 'substituição tributária SINTETICO'])]),
    ]);
    expect(dominios.cst_icms.map((d) => [d.codigo, d.descricao, d.paginasPdf])).toEqual([
      ['00', 'Tributada integralmente SINTETICO', [1]],
      ['10', 'Tributada e com cobrança do ICMS por substituição tributária SINTETICO', [1]],
    ]);
    expect(dominios.csosn).toEqual([]);
  });

  it('classifica CSOSN, IPI, PIS e COFINS pelo campo e pelo grupo pai', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([
        camposLinha(320, 'N10c', ['101=Tributada pelo Simples SINTETICO'], 'CSOSN'),
        camposLinha(250, 'O07', ['00=Entrada com recuperação SINTETICO']),
        camposLinha(200, 'Q02', ['01=Operação Tributável SINTETICO']),
        camposLinha(150, 'S02', ['01=Operação Tributável SINTETICO']),
      ]),
    ]);
    expect(dominios.csosn.map((d) => d.codigo)).toEqual(['101']);
    expect(dominios.cst_ipi.map((d) => d.codigo)).toEqual(['00']);
    expect(dominios.cst_pis_cofins.map((d) => [d.codigo, d.gruposLeiaute])).toEqual([['01', ['Q02', 'S02']]]);
  });

  it('separa várias entradas da mesma linha, aceita traço no lugar do igual e ignora o texto de abertura', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([
        camposLinha(320, 'N06', ['40=Isenta; 41=Não tributada; 50=Suspensão.']),
        camposLinha(250, 'N10f', ['202=Tributada sem crédito SINTETICO;', '203- Isenção SINTETICO e com cobrança (v2.0)'], 'CSOSN'),
        camposLinha(150, 'O08', ['Código da situação tributária do IPI:', '01=Entrada tributada com alíquota zero', '02=Entrada isenta']),
      ]),
    ]);
    expect(dominios.cst_icms.map((d) => [d.codigo, d.descricao])).toEqual([['40', 'Isenta'], ['41', 'Não tributada'], ['50', 'Suspensão']]);
    expect(dominios.csosn.map((d) => [d.codigo, d.descricao])).toEqual([['202', 'Tributada sem crédito SINTETICO'], ['203', 'Isenção SINTETICO e com cobrança']]);
    expect(dominios.cst_ipi.map((d) => d.codigo)).toEqual(['01', '02']);
  });

  it('tira as anotações de versão do MOC e mantém os parênteses que são do texto oficial', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([
        camposLinha(320, 'N10d', ['400=Não tributada pelo Simples Nacional (v2.0) (v2.0)', '(Incluído NT2016.002)', '(Atualizado NT2016.002)'], 'CSOSN'),
        camposLinha(200, 'Q04', ['04=Operação Tributável (tributação monofásica (alíquota', 'zero));']),
      ]),
    ]);
    expect(dominios.csosn[0]!.descricao).toBe('Não tributada pelo Simples Nacional');
    expect(dominios.cst_pis_cofins[0]!.descricao).toBe('Operação Tributável (tributação monofásica (alíquota zero))');
  });

  it('ignora linhas de outros domínios (motDesICMS) e campos que não são CST nem CSOSN', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([
        camposLinha(320, 'N04', ['20=Com redução de base de cálculo SINTETICO']),
        camposLinha(250, 'N04', ['10=Deficiente Condutor SINTETICO', '11=Deficiente Não Condutor SINTETICO'], 'motDesICMS'),
        camposLinha(150, 'N04', ['99=Qualquer SINTETICO'], 'orig'),
      ]),
    ]);
    expect(dominios.cst_icms.map((d) => d.codigo)).toEqual(['20']);
  });

  it('usa a coluna Observação de cada página mesmo quando ela muda de posição', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'N10e', ['201=Tributada pelo Simples SINTETICO'], 'CSOSN')], { tamX: 561 }),
    ]);
    expect(dominios.csosn.map((d) => d.codigo)).toEqual(['201']);
  });

  it('a lista continua na página seguinte e a página de origem é a do início da entrada', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([camposLinha(60, 'Q05', ['49=Outras Operações de Saída SINTETICO;', '50=Operação com Direito a Crédito - Vinculada'])]),
      paginaMoc([camposLinha(300, 'Q06', ['x=nada'], 'orig')], { acima: ['Exclusivamente a Receita Tributada SINTETICO;', '51=Outra SINTETICO;'] }),
    ]);
    expect(dominios.cst_pis_cofins.map((d) => [d.codigo, d.descricao, d.paginasPdf])).toEqual([
      ['49', 'Outras Operações de Saída SINTETICO', [1]],
      ['50', 'Operação com Direito a Crédito - Vinculada Exclusivamente a Receita Tributada SINTETICO', [1]],
      ['51', 'Outra SINTETICO', [2]],
    ]);
  });

  it('o mesmo código em mais de um grupo guarda todas as páginas e usa o texto do primeiro grupo', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'N03', ['10=Tributada e com cobrança do ICMS por substituição tributária'])]),
      paginaMoc([camposLinha(320, 'N10a', ['10=Tributada e com cobrança do ICMS por substituição tributária;', '90=Outros.'])]),
    ]);
    const dez = dominios.cst_icms.find((d) => d.codigo === '10')!;
    expect(dez.paginasPdf).toEqual([1, 2]);
    expect(dez.gruposLeiaute).toEqual(['N03', 'N10a']);
    expect(dominios.cst_icms.find((d) => d.codigo === '90')!.descricao).toBe('Outros');
  });

  it('aceita divergência só de pontuação e recusa divergência de conteúdo que não está prevista', () => {
    const pontuacao = extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'Q04', ['04=Operação Tributável (tributação monofásica (alíquota zero));'])]),
      paginaMoc([camposLinha(320, 'S04', ['04=Operação Tributável (tributação monofásica, alíquota zero);'])]),
    ]);
    expect(pontuacao.cst_pis_cofins).toHaveLength(1);
    expect(() => extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'N02', ['00=Tributada integralmente'])]),
      paginaMoc([camposLinha(320, 'N10a', ['00=Isenta'])]),
    ])).toThrow(/00.*diverg/u);
  });

  it('as duas divergências conhecidas do MOC (41 e 60 no grupo de repasse do ICMS ST) são aceitas e registradas', () => {
    const dominios = extrairDominiosMoc([
      paginaMoc([camposLinha(320, 'N06', ['40=Isenta; 41=Não tributada; 50=Suspensão.']), camposLinha(200, 'N08', ['60=ICMS cobrado anteriormente por substituição tributária'])]),
      paginaMoc([camposLinha(320, 'N10b', ['41=Não Tributado (v2.0).', '60= cobrado anteriormente por substituição tributária', '(Incluído NT2016.002)'])]),
    ]);
    const sessenta = dominios.cst_icms.find((d) => d.codigo === '60')!;
    expect(sessenta.descricao).toBe('ICMS cobrado anteriormente por substituição tributária');
    expect(sessenta.variantes).toEqual([{ pai: 'N10b', pagina: 2, descricao: 'cobrado anteriormente por substituição tributária' }]);
    expect(dominios.cst_icms.find((d) => d.codigo === '41')!.descricao).toBe('Não tributada');
  });

  it('falha fechada: entrada sem descrição, código repetido no mesmo grupo e página sem nenhuma linha CST', () => {
    expect(() => extrairDominiosMoc([paginaMoc([camposLinha(320, 'N02', ['00='])])])).toThrow(/sem descrição/u);
    expect(() => extrairDominiosMoc([paginaMoc([camposLinha(320, 'N02', ['00=Um', '00=Dois'])])])).toThrow(/repetid/u);
    expect(() => extrairDominiosMoc([[['nada', 10, 10, 10]]])).toThrow(/nenhuma linha CST/u);
  });

  it('conferirContagensMoc exige exatamente as contagens do MOC 7.0 e diz qual tabela destoa', () => {
    expect(CONTAGENS_ESPERADAS_MOC).toEqual({ cst_icms: 11, csosn: 10, cst_ipi: 14, cst_pis_cofins: 33 });
    const dominios = extrairDominiosMoc([paginaMoc([camposLinha(320, 'N02', ['00=Tributada integralmente SINTETICO'])])]);
    expect(() => conferirContagensMoc(dominios)).toThrow(/cst_icms: esperava 11/u);
  });

  it('converte para linhas com valid_from do MOC, páginas de origem e atributos pela descrição oficial', () => {
    const resultado = converterCstsDoMoc(
      extrairDominiosMoc([paginaMoc([camposLinha(320, 'N04', ['20=Com redução de base de cálculo']), camposLinha(200, 'N06', ['40=Isenta'])])]),
    );
    expect(resultado.cst_icms.linhas).toEqual([
      { code: '20', description: 'Com redução de base de cálculo', validFrom: '2020-11-01', validTo: null, attributes: { paginas_pdf: [1], reducao_base: true } },
      { code: '40', description: 'Isenta', validFrom: '2020-11-01', validTo: null, attributes: { isento: true, paginas_pdf: [1] } },
    ]);
    expect(resultado.cst_icms.tipo).toBe('cst_icms');
    expect(resultado.csosn.tipo).toBe('csosn');
    expect(resultado.cst_ipi.tipo).toBe('cst_ipi');
    expect(resultado.cst_pis_cofins.tipo).toBe('cst_pis_cofins');
    expect(resultado.cst_icms.origem.arquivo_original).toMatch(/^moc-anexo1__/u);
  });
});

describe('F4-B2: atributos que o motor usa, só a partir do texto oficial', () => {
  const casos: Array<[string, Record<string, boolean>]> = [
    ['Tributada integralmente', { tributado: true }],
    ['Tributada e com cobrança do ICMS por substituição tributária', { tributado: true, st: true }],
    ['Com redução de base de cálculo', { reducao_base: true }],
    ['Isenta ou não tributada e com cobrança do ICMS por substituição tributária', { isento: true, st: true }],
    ['Isenta', { isento: true }],
    ['Não tributada', {}],
    ['Suspensão', { suspensao: true }],
    ['Diferimento', { diferimento: true }],
    ['ICMS cobrado anteriormente por substituição tributária', { st_anterior: true }],
    ['Com redução de base de cálculo e cobrança do ICMS por substituição tributária', { reducao_base: true, st: true }],
    ['Outros', {}],
    ['Tributada pelo Simples Nacional com permissão de crédito', { tributado: true }],
    ['Isenção do ICMS no Simples Nacional para faixa de receita bruta', { isento: true }],
    ['Imune', { imune: true }],
    ['Não tributada pelo Simples Nacional', {}],
    ['ICMS cobrado anteriormente por substituição tributária (substituído) ou por antecipação', { st_anterior: true }],
    ['Entrada tributada com alíquota zero', { tributado: true }],
    ['Entrada com recuperação de crédito', {}],
    ['Saída tributada', { tributado: true }],
    ['Saída com suspensão', { suspensao: true }],
    ['Operação Tributável (Substituição Tributária)', { tributado: true, st: true }],
    ['Operação Isenta da Contribuição', { isento: true }],
    ['Operação com Suspensão da Contribuição', { suspensao: true }],
    ['Operação de Aquisição por Substituição Tributária', { st: true }],
    ['Operação com Direito a Crédito - Vinculada Exclusivamente a Receita Tributada no Mercado Interno', {}],
    ['Operação Sem Incidência da Contribuição', {}],
  ];
  it.each(casos)('%s', (descricao, esperado) => {
    expect(atributosDaDescricao(descricao)).toEqual(esperado);
  });

  it('nunca grava false: atributo que o texto não diz fica ausente', () => {
    for (const [descricao] of casos) {
      expect(Object.values(atributosDaDescricao(descricao)).every((valor) => valor === true)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Parte 2b: CST IBS/CBS (planilha SINTETICA com as duas abas da IT 2025.002).
// ---------------------------------------------------------------------------------------------
const CLASS_CABECALHO = ['CST-IBS/CBS', 'Descrição CST-IBS/CBS', 'cClassTrib', 'Nome cClassTrib', 'Descrição cClassTrib', 'LC Redação', 'LC 214/25', 'Regulamento CBS', 'Regulamento IBS', 'Tipo de Alíquota', 'pRedIBS', 'pRedCBS', 'ind_gTribRegular', 'ind_gCredPresOper', 'ind_gMonoPadrao', 'ind_gMonoReten', 'ind_gMonoRet', 'ind_gpBioDiferenca', 'ind_gEstornoCred', 'tpRBSN', 'tpDoacao', 'dIniVig', 'dFimVig'];
const CST_CABECALHO = ['CST-IBS/CBS', 'Descrição CST-IBS/CBS', 'ind_gIBSCBS', 'ind_gIBSCBSMono', 'ind_gRed', 'ind_gDif', 'ind_gTransfCred', 'ind_ gCredPresIBSZFM', 'ind_gAjusteCompet', 'ind_RedutorBC'];

function classLinha(cst: string, descricao: string, classe: string, inicio: number): Celula[] {
  return [cst, descricao, classe, 'Nome SINTETICO', 'Descrição SINTETICO', null, null, null, null, 'Padrão', 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, inicio, null];
}

function planilhaCst(opcoes: { cst?: Celula[][]; classe?: Celula[][] } = {}): Buffer {
  return xlsx([
    { nome: 'cClass 2026-09-01', linhas: [CLASS_CABECALHO, ...(opcoes.classe ?? [classLinha('000', 'Tributação integral', '000001', 46023), classLinha('200', 'Alíquota reduzida', '200001', 46023), classLinha('200', 'Alíquota reduzida', '200002', 46100)])] },
    {
      nome: 'CST 2026-09-01',
      linhas: [
        CST_CABECALHO,
        ...(opcoes.cst ?? [
          ['000', 'Tributação integral', 1, 0, 0, 0, 0, 0, 0, 0],
          ['200', 'Alíquota reduzida', 1, 0, 1, 0, 0, 0, 0, 0],
          [null, 'Legenda:', null, null, null, null, null, null, null, null],
          [null, '0 = Não é permitido', null, null, null, null, null, null, null, null],
        ]),
      ],
    },
  ]);
}

describe('F4-B2: CST IBS/CBS (planilha SINTETICA da IT 2025.002)', () => {
  it('lê a aba CST, usa o menor dIniVig dos cClassTrib do CST como início e ignora a legenda', () => {
    const tabela = converterCstIbsCbs(planilhaCst());
    expect(tabela.tipo).toBe('cst_ibscbs');
    expect(tabela.linhas.map((linha) => [linha.code, linha.description, linha.validFrom, linha.validTo])).toEqual([
      ['000', 'Tributação integral', '2026-01-01', null],
      ['200', 'Alíquota reduzida', '2026-01-01', null],
    ]);
    expect(tabela.linhas[1]!.attributes).toMatchObject({ grupo_ibscbs: true, grupo_reducao: true, grupo_diferimento: false, redutor_bc: false });
  });

  it('mapeia cada indicador oficial para um atributo e não grava false no que o texto não diz', () => {
    expect(atributosIbsCbs('Tributação integral', { gIBSCBS: 1, gIBSCBSMono: 0, gRed: 0, gDif: 0, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 0 })).toEqual({
      grupo_ajuste_compet: false,
      grupo_cred_pres_zfm: false,
      grupo_diferimento: false,
      grupo_ibscbs: true,
      grupo_mono: false,
      grupo_reducao: false,
      grupo_transf_credito: false,
      redutor_bc: false,
      tributado: true,
    });
    expect(atributosIbsCbs('Diferimento com redução de alíquota', { gIBSCBS: 1, gIBSCBSMono: 0, gRed: 1, gDif: 1, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 0 })).toMatchObject({ diferimento: true, grupo_diferimento: true, grupo_reducao: true });
    expect(atributosIbsCbs('Redução de base de cálculo', { gIBSCBS: 1, gIBSCBSMono: 0, gRed: 0, gDif: 0, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 1 })).toMatchObject({ reducao_base: true, redutor_bc: true });
    expect(atributosIbsCbs('Isenção', { gIBSCBS: 0, gIBSCBSMono: 0, gRed: 0, gDif: 0, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 0 })).toMatchObject({ isento: true, grupo_ibscbs: false });
    expect(atributosIbsCbs('Suspensão', { gIBSCBS: 1, gIBSCBSMono: 0, gRed: 0, gDif: 0, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 0 })).toMatchObject({ suspensao: true });
    // "Tributação monofásica" não usa o grupo padrão: não vira tributado; o grupo monofásico aparece pelo indicador.
    const monofasica = atributosIbsCbs('Tributação monofásica', { gIBSCBS: 0, gIBSCBSMono: 1, gRed: 0, gDif: 0, gTransfCred: 0, gCredPresIBSZFM: 0, gAjusteCompet: 0, RedutorBC: 0 });
    expect(monofasica).toMatchObject({ grupo_mono: true, grupo_ibscbs: false });
    expect(monofasica).not.toHaveProperty('tributado');
  });

  it('recusa indicador fora de 0/1, cabeçalho diferente, CST sem cClassTrib e CST repetido', () => {
    expect(() => converterCstIbsCbs(planilhaCst({ cst: [['000', 'Tributação integral', 2, 0, 0, 0, 0, 0, 0, 0]] }))).toThrow(/ind_gIBSCBS/u);
    expect(() => converterCstIbsCbs(planilhaCst({ cst: [['000', 'Tributação integral', 1, 0, 0, 0, 0, 0, 0, 0], ['999', 'Sem classe', 1, 0, 0, 0, 0, 0, 0, 0]] }))).toThrow(/999.*cClassTrib/u);
    expect(() => converterCstIbsCbs(planilhaCst({ cst: [['000', 'Tributação integral', 1, 0, 0, 0, 0, 0, 0, 0], ['000', 'Outra', 1, 0, 0, 0, 0, 0, 0, 0]] }))).toThrow(/repetido/u);
    const trocado = xlsx([
      { nome: 'cClass 2026-09-01', linhas: [CLASS_CABECALHO, classLinha('000', 'Tributação integral', '000001', 46023)] },
      { nome: 'CST 2026-09-01', linhas: [['CST', 'Descrição', 1], ['000', 'Tributação integral', 1]] },
    ]);
    expect(() => converterCstIbsCbs(trocado)).toThrow(/cabeçalho/u);
  });
});

// ---------------------------------------------------------------------------------------------
// Parte 3: os seis CSV versionados (dado oficial convertido).
// ---------------------------------------------------------------------------------------------
const TIPOS_B2 = ['cfop', 'cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins', 'cst_ibscbs'] as const;
type TipoB2 = (typeof TIPOS_B2)[number];

const CONTAGENS: Record<TipoB2, number> = { cfop: 619, cst_icms: 11, csosn: 10, cst_ipi: 14, cst_pis_cofins: 33, cst_ibscbs: 18 };

function csvDoRepositorio(tipo: TipoB2): { gz: Buffer; linhas: string[][]; cabecalho: string[] } {
  const gz = readFileSync(join(dataDir, `${tipo}.csv.gz`));
  const registros = parseCsv(gunzipSync(gz).toString('utf8'));
  return { gz, cabecalho: registros[0]!, linhas: registros.slice(1) };
}

function parseCsv(texto: string): string[][] {
  const registros: string[][] = [];
  let campo = '';
  let registro: string[] = [];
  let aspas = false;
  for (let i = 0; i < texto.length; i += 1) {
    const c = texto[i]!;
    if (aspas) {
      if (c === '"' && texto[i + 1] === '"') { campo += '"'; i += 1; } else if (c === '"') aspas = false; else campo += c;
    } else if (c === '"') aspas = true;
    else if (c === ';') { registro.push(campo); campo = ''; } else if (c === '\n') { registro.push(campo); registros.push(registro); registro = []; campo = ''; } else campo += c;
  }
  return registros;
}

function porCodigo(tipo: TipoB2, codigo: string): { description: string; validFrom: string; validTo: string; attributes: Record<string, unknown> } {
  const achada = csvDoRepositorio(tipo).linhas.filter((linha) => linha[0] === codigo);
  expect(achada, `${tipo} ${codigo}`).toHaveLength(1);
  const [, description = '', validFrom = '', validTo = '', atributos = ''] = achada[0]!;
  return { description, validFrom, validTo, attributes: atributos === '' ? {} : (JSON.parse(atributos) as Record<string, unknown>) };
}

/** Diretório temporário no formato do importador, com os seis CSV versionados e um manifesto montado a partir deles. */
function diretorioDeImportacao(): string {
  const dir = tempDir();
  const tabelas = TIPOS_B2.map((tipo) => {
    const { gz, linhas } = csvDoRepositorio(tipo);
    cpSync(join(dataDir, `${tipo}.csv.gz`), join(dir, `${tipo}.csv.gz`));
    return { tipo, arquivo: `${tipo}.csv.gz`, sha256: createHash('sha256').update(gz).digest('hex'), linhas: linhas.length, source: `Fonte oficial (${tipo})`, source_version: `Versão (${tipo})` };
  });
  writeFileSync(join(dir, 'manifesto.json'), JSON.stringify({ formato: 'dz23-tabelas-fiscais/2', data_referencia: '2026-12-10', tabelas }));
  return dir;
}

describe('F4-B2: os seis CSV oficiais versionados', () => {
  it('existem, têm o cabeçalho do formato /2 e a contagem de linhas do original', () => {
    for (const tipo of TIPOS_B2) {
      const { cabecalho, linhas } = csvDoRepositorio(tipo);
      expect(cabecalho, tipo).toEqual(['code', 'description', 'valid_from', 'valid_to', 'attributes']);
      expect(linhas.length, tipo).toBe(CONTAGENS[tipo]);
    }
  });

  it('contagem e hash do CSV iguais ao bloco do manifesto (quando o coordenador já juntou o bloco)', () => {
    const manifesto = JSON.parse(readFileSync(join(dataDir, 'manifesto.json'), 'utf8')) as { tabelas: Array<Record<string, unknown>> };
    for (const tipo of TIPOS_B2) {
      const bloco = manifesto.tabelas.find((tabela) => tabela.tipo === tipo);
      if (bloco === undefined) continue;
      const { gz, linhas } = csvDoRepositorio(tipo);
      expect(bloco.sha256, tipo).toBe(createHash('sha256').update(gz).digest('hex'));
      expect(bloco.bytes, tipo).toBe(gz.length);
      expect(bloco.linhas, tipo).toBe(linhas.length);
      expect(bloco.arquivo, tipo).toBe(`${tipo}.csv.gz`);
    }
  });

  it('o importador aceita os seis arquivos (forma do código, datas, atributos canônicos) e não duplica código', async () => {
    const data = await readFiscalReferenceDirectory(diretorioDeImportacao());
    expect(data.tables.map((tabela) => [tabela.type, tabela.rows.length])).toEqual(TIPOS_B2.map((tipo) => [tipo, CONTAGENS[tipo]]));
    for (const tabela of data.tables) {
      const chaves = tabela.rows.map((linha) => `${linha.code}|${linha.validFrom}`);
      expect(new Set(chaves).size, tabela.type).toBe(chaves.length);
      for (const linha of tabela.rows) expect(normalizeFiscalCode(tabela.type, linha.code), `${tabela.type} ${linha.code}`).toBe(linha.code);
    }
  });

  it('CFOP: 5102 é saída interna; 1202 é devolução; 5949 é remessa; direção e abrangência de todo o resto batem com o 1º dígito', () => {
    expect(porCodigo('cfop', '5102').attributes).toMatchObject({ direcao: 'saida', abrangencia: 'interna', devolucao: false, remessa: false });
    expect(porCodigo('cfop', '1202').attributes).toMatchObject({ direcao: 'entrada', abrangencia: 'interna', devolucao: true });
    expect(porCodigo('cfop', '5501').attributes).toMatchObject({ direcao: 'saida', remessa: true, devolucao: false });
    expect(porCodigo('cfop', '5949').attributes).toMatchObject({ remessa: false });
    for (const linha of csvDoRepositorio('cfop').linhas) {
      const atributos = JSON.parse(linha[4]!) as Record<string, unknown>;
      const primeiro = linha[0]![0]!;
      expect(atributos.direcao, linha[0]).toBe('123'.includes(primeiro) ? 'entrada' : 'saida');
      expect(atributos.abrangencia, linha[0]).toBe('15'.includes(primeiro) ? 'interna' : '26'.includes(primeiro) ? 'interestadual' : 'exterior');
      expect(typeof atributos.devolucao, linha[0]).toBe('boolean');
      expect(typeof atributos.remessa, linha[0]).toBe('boolean');
    }
  });

  it('CSOSN 102 existe e descreve o Simples Nacional sem permissão de crédito', () => {
    expect(porCodigo('csosn', '102').description).toMatch(/sem permissão de crédito/u);
    expect(porCodigo('csosn', '102').attributes).toMatchObject({ tributado: true });
  });

  it('nenhum código fora da forma do tipo e nenhuma descrição vazia', () => {
    for (const tipo of TIPOS_B2) {
      for (const linha of csvDoRepositorio(tipo).linhas) {
        expect(normalizeFiscalCode(tipo, linha[0]!), `${tipo} ${linha[0]}`).toBe(linha[0]);
        expect(linha[1]!.trim().length, `${tipo} ${linha[0]}`).toBeGreaterThan(0);
        if (tipo !== 'cfop' && tipo !== 'cst_ibscbs') expect(linha[1], `${tipo} ${linha[0]}`).not.toMatch(/\(v\d|NT\s?\d{4}|^\s|\s$|[.;]$/u);
      }
    }
  });
});

/*
 * Conferência por amostra contra o ORIGINAL (PEND-39): as descrições e páginas abaixo foram lidas à mão no PDF do
 * MOC 7.0 Anexo I (páginas numeradas como no rodapé "Página N / 153") e conferidas de forma independente pelo
 * pdftotext (evidencias/F04/B2/conferir-com-pdftotext.py). Todos os códigos de ICMS, CSOSN e IPI e uma amostra
 * do PIS/COFINS (que repete a mesma lista nos dois tributos).
 */
const AMOSTRA_MOC: Array<[TipoB2, string, string, number[]]> = [
  ['cst_icms', '00', 'Tributada integralmente', [26]],
  ['cst_icms', '10', 'Tributada e com cobrança do ICMS por substituição tributária', [27, 39]],
  ['cst_icms', '20', 'Com redução de base de cálculo', [28]],
  ['cst_icms', '30', 'Isenta ou não tributada e com cobrança do ICMS por substituição tributária', [29]],
  ['cst_icms', '40', 'Isenta', [31]],
  ['cst_icms', '41', 'Não tributada', [31, 40]],
  ['cst_icms', '50', 'Suspensão', [31]],
  ['cst_icms', '51', 'Diferimento', [33]],
  ['cst_icms', '60', 'ICMS cobrado anteriormente por substituição tributária', [34, 40]],
  ['cst_icms', '70', 'Com redução de base de cálculo e cobrança do ICMS por substituição tributária', [35]],
  ['cst_icms', '90', 'Outros', [37, 39]],
  ['csosn', '101', 'Tributada pelo Simples Nacional com permissão de crédito', [42]],
  ['csosn', '102', 'Tributada pelo Simples Nacional sem permissão de crédito', [43]],
  ['csosn', '103', 'Isenção do ICMS no Simples Nacional para faixa de receita bruta', [43]],
  ['csosn', '201', 'Tributada pelo Simples Nacional com permissão de crédito e com cobrança do ICMS por Substituição Tributária', [44]],
  ['csosn', '202', 'Tributada pelo Simples Nacional sem permissão de crédito e com cobrança do ICMS por Substituição Tributária', [45]],
  ['csosn', '203', 'Isenção do ICMS nos Simples Nacional para faixa de receita bruta e com cobrança do ICMS por Substituição Tributária', [45]],
  ['csosn', '300', 'Imune', [43]],
  ['csosn', '400', 'Não tributada pelo Simples Nacional', [43]],
  ['csosn', '500', 'ICMS cobrado anteriormente por substituição tributária (substituído) ou por antecipação', [46]],
  ['csosn', '900', 'Outros', [48]],
  ['cst_ipi', '00', 'Entrada com recuperação de crédito', [51]],
  ['cst_ipi', '01', 'Entrada tributada com alíquota zero', [51]],
  ['cst_ipi', '02', 'Entrada isenta', [51]],
  ['cst_ipi', '03', 'Entrada não-tributada', [51]],
  ['cst_ipi', '04', 'Entrada imune', [51]],
  ['cst_ipi', '05', 'Entrada com suspensão', [51]],
  ['cst_ipi', '49', 'Outras entradas', [51]],
  ['cst_ipi', '50', 'Saída tributada', [51]],
  ['cst_ipi', '51', 'Saída tributada com alíquota zero', [51]],
  ['cst_ipi', '52', 'Saída isenta', [51]],
  ['cst_ipi', '53', 'Saída não-tributada', [51]],
  ['cst_ipi', '54', 'Saída imune', [51]],
  ['cst_ipi', '55', 'Saída com suspensão', [51]],
  ['cst_ipi', '99', 'Outras saídas', [51]],
  ['cst_pis_cofins', '01', 'Operação Tributável (base de cálculo = valor da operação alíquota normal (cumulativo/não cumulativo))', [52, 54]],
  ['cst_pis_cofins', '03', 'Operação Tributável (base de cálculo = quantidade vendida x alíquota por unidade de produto)', [52, 54]],
  ['cst_pis_cofins', '04', 'Operação Tributável (tributação monofásica (alíquota zero))', [52, 55]],
  ['cst_pis_cofins', '05', 'Operação Tributável (Substituição Tributária)', [52, 55]],
  ['cst_pis_cofins', '07', 'Operação Isenta da Contribuição', [52, 55]],
  ['cst_pis_cofins', '09', 'Operação com Suspensão da Contribuição', [52, 55]],
  ['cst_pis_cofins', '49', 'Outras Operações de Saída', [53, 55]],
  ['cst_pis_cofins', '50', 'Operação com Direito a Crédito - Vinculada Exclusivamente a Receita Tributada no Mercado Interno', [53, 55]],
  ['cst_pis_cofins', '56', 'Operação com Direito a Crédito - Vinculada a Receitas Tributadas e Não-Tributadas no Mercado Interno, e de Exportação', [53, 55]],
  ['cst_pis_cofins', '67', 'Crédito Presumido - Outras Operações', [53, 55]],
  ['cst_pis_cofins', '72', 'Operação de Aquisição com Suspensão', [53, 56]],
  ['cst_pis_cofins', '75', 'Operação de Aquisição por Substituição Tributária', [53, 56]],
  ['cst_pis_cofins', '99', 'Outras Operações', [53, 56]],
];

describe('F4-B2: conferência por amostra contra o MOC 7.0 Anexo I (PEND-39)', () => {
  it.each(AMOSTRA_MOC)('%s %s: texto oficial e página(s) de origem', (tipo, codigo, descricao, paginas) => {
    const linha = porCodigo(tipo, codigo);
    expect(linha.description).toBe(descricao);
    expect(linha.attributes.paginas_pdf).toEqual(paginas);
    expect(linha.validFrom).toBe('2020-11-01');
    expect(linha.validTo).toBe('');
  });

  it('o MOC lista exatamente 11 CST de ICMS, 10 CSOSN, 14 CST de IPI e 33 CST de PIS/COFINS (outro número = o PDF ou a leitura mudou)', () => {
    expect(CONTAGENS_ESPERADAS_MOC).toEqual({ cst_icms: 11, csosn: 10, cst_ipi: 14, cst_pis_cofins: 33 });
    for (const tipo of ['cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins'] as const) expect(csvDoRepositorio(tipo).linhas).toHaveLength(CONTAGENS_ESPERADAS_MOC[tipo]);
  });

  it('atributos que o motor usa: só o que o texto diz, sem false inventado', () => {
    expect(porCodigo('cst_icms', '20').attributes).toMatchObject({ reducao_base: true });
    expect(porCodigo('cst_icms', '30').attributes).toMatchObject({ isento: true, st: true });
    expect(porCodigo('cst_icms', '50').attributes).toMatchObject({ suspensao: true });
    expect(porCodigo('cst_icms', '51').attributes).toMatchObject({ diferimento: true });
    expect(porCodigo('cst_icms', '60').attributes).toMatchObject({ st_anterior: true });
    expect(porCodigo('cst_icms', '60').attributes).not.toHaveProperty('st');
    expect(porCodigo('cst_icms', '90').attributes).toEqual({ paginas_pdf: [37, 39] });
    expect(porCodigo('csosn', '300').attributes).toMatchObject({ imune: true });
    expect(porCodigo('csosn', '500').attributes).toMatchObject({ st_anterior: true });
    for (const tipo of ['cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins'] as const) {
      for (const linha of csvDoRepositorio(tipo).linhas) {
        const atributos = JSON.parse(linha[4]!) as Record<string, unknown>;
        for (const [chave, valor] of Object.entries(atributos)) {
          if (chave !== 'paginas_pdf') expect(valor, `${tipo} ${linha[0]} ${chave}`).toBe(true);
        }
      }
    }
  });
});

describe('F4-B2: CST IBS/CBS contra a IT 2025.002 v1.71', () => {
  it('traz os 18 CST da aba CST, com início em 2026-01-01 e os indicadores oficiais', () => {
    const codigos = csvDoRepositorio('cst_ibscbs').linhas.map((linha) => linha[0]);
    expect(codigos).toEqual(['000', '010', '011', '200', '220', '221', '222', '400', '410', '510', '515', '550', '620', '800', '810', '811', '820', '830']);
    expect(porCodigo('cst_ibscbs', '000')).toMatchObject({ description: 'Tributação integral', validFrom: '2026-01-01', validTo: '' });
    expect(porCodigo('cst_ibscbs', '000').attributes).toMatchObject({ tributado: true, grupo_ibscbs: true, grupo_reducao: false, grupo_diferimento: false });
    expect(porCodigo('cst_ibscbs', '200').attributes).toMatchObject({ grupo_ibscbs: true, grupo_reducao: true });
    expect(porCodigo('cst_ibscbs', '222').attributes).toMatchObject({ reducao_base: true, redutor_bc: true });
    expect(porCodigo('cst_ibscbs', '400').attributes).toMatchObject({ isento: true, grupo_ibscbs: false });
    expect(porCodigo('cst_ibscbs', '510').attributes).toMatchObject({ diferimento: true, grupo_diferimento: true });
    expect(porCodigo('cst_ibscbs', '550').attributes).toMatchObject({ suspensao: true });
    expect(porCodigo('cst_ibscbs', '620').attributes).toMatchObject({ grupo_mono: true, grupo_ibscbs: false });
    expect(porCodigo('cst_ibscbs', '620').attributes).not.toHaveProperty('tributado');
    expect(porCodigo('cst_ibscbs', '800').attributes).toMatchObject({ grupo_transf_credito: true });
    expect(porCodigo('cst_ibscbs', '810').attributes).toMatchObject({ grupo_cred_pres_zfm: true });
    expect(porCodigo('cst_ibscbs', '811').attributes).toMatchObject({ grupo_ajuste_compet: true });
  });
});
