import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { getDocumentProxy } from 'unpdf';

import { lerXlsx } from './b2-xlsx.js';
import {
  arquivosDaTabela,
  chamadoDireto,
  escreverEntrega,
  falhar,
  lerArgumentos,
  lerOriginalConferido,
  limparEspacos,
  serialExcelParaIso,
} from './b2-comum.js';

import type { AbaXlsx } from './b2-xlsx.js';
import type { AtributosLinha, LinhaTabela, OrigemFonte, TabelaConvertida } from './b2-comum.js';

/*
 * F4-B2: CST do ICMS, CSOSN, CST do IPI, CST do PIS/COFINS e CST do IBS/CBS → cst_icms, csosn, cst_ipi,
 * cst_pis_cofins e cst_ibscbs `.csv.gz`.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-cst.ts --originais <referencia/tabelas-fiscais/originais> --saida data/tabelas-fiscais [--bloco <manifesto-bloco.json>] [--evidencia <pasta>]
 *
 * Quatro dessas tabelas só existem em PDF (MOC 7.0, Anexo I: a lista de valores de cada campo de CST; não há
 * planilha oficial separada, PEND-39). O conversor lê o PDF com o pdf.js (via `unpdf`), acha cada linha de campo
 * CST/CSOSN na tabela de leiaute, pega o texto da coluna "Observação" dessa linha (inclusive quando a lista
 * continua na página seguinte) e registra a PÁGINA DE ORIGEM de cada código (`paginas_pdf`). A conferência por
 * amostra contra o original está em backend/tests/fiscal-tabelas-cfop-cst.test.ts. O CST do IBS/CBS vem da aba
 * "CST" da planilha oficial da IT 2025.002 (sem PDF).
 */
export const ORIGEM_MOC: OrigemFonte = {
  url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=J+I+v4eN00E=',
  arquivo_original: 'moc-anexo1__ANEXO_I_-_Leiaute_e_Regra_de_Validação_-_NF-e_e_NFC-e.pdf',
  baixado_em: '2026-12-10',
  sha256: '5eb4cf2010b10b0b62f78197c4eb64025f24535d4c6e61158bc7806dd008f55d',
  bytes: 4_106_196,
};

export const ORIGEM_CST_IBSCBS: OrigemFonte = {
  url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=Lt6DZCZap0g=',
  arquivo_original: 'cclasstrib__Tabela_IT_2025.002_v.1.71_-_cClassTrib.xlsx',
  baixado_em: '2026-12-10',
  sha256: 'd104ce4df4d2fd8ea6329ce794d8d8ce03855f3adc1692b99f5446d87c4c71f8',
  bytes: 167_016,
};

/** O MOC não traz data por código: vale a data da versão do documento (capa: "Versão 7.00 – Novembro de 2020"). */
export const VIGENCIA_MOC = '2020-11-01';

export type PecaPdf = readonly [texto: string, x: number, y: number, largura: number];
export type TipoMoc = 'cst_icms' | 'csosn' | 'cst_ipi' | 'cst_pis_cofins';
export const TIPOS_MOC: readonly TipoMoc[] = ['cst_icms', 'csosn', 'cst_ipi', 'cst_pis_cofins'];

export type DominioMoc = {
  tipo: TipoMoc;
  codigo: string;
  descricao: string;
  paginasPdf: number[];
  gruposLeiaute: string[];
  /** Textos do mesmo código em outros grupos que não são idênticos ao adotado (ver DIVERGENCIAS_PREVISTAS). */
  variantes: Array<{ pai: string; pagina: number; descricao: string }>;
};
export type DominiosMoc = Record<TipoMoc, DominioMoc[]>;

/** Quantidade de códigos que a leitura do MOC 7.0 Anexo I (nov/2020) tem de achar; outro número = o PDF ou a leitura mudou. */
export const CONTAGENS_ESPERADAS_MOC: Readonly<Record<TipoMoc, number>> = { cst_icms: 11, csosn: 10, cst_ipi: 14, cst_pis_cofins: 33 };

/** Divergências de texto que o próprio MOC tem entre grupos e já foram vistas (chave `tipo:código:grupo`); qualquer outra falha. */
export const DIVERGENCIAS_PREVISTAS: ReadonlyMap<string, string> = new Map([
  ['cst_icms:41:N10b', 'No grupo de repasse do ICMS ST (N10b) o MOC escreve "Não Tributado (v2.0)"; vale a redação do grupo ICMS40 (N06): "Não tributada".'],
  ['cst_icms:60:N10b', 'No grupo de repasse do ICMS ST (N10b) o MOC omite "ICMS" ("cobrado anteriormente por substituição tributária"); vale a redação do grupo ICMS60 (N08).'],
]);

// ---------------------------------------------------------------------------------------------
// Leitura do PDF (pdf.js via unpdf): peças de texto com posição.
// ---------------------------------------------------------------------------------------------
/** Nada do PDF vira código: sem `eval`, sem XFA, sem fontes do sistema (mesmas opções da leitura de extratos, F3-FIX10). */
const OPCOES_PDF = Object.freeze({
  verbosity: 0,
  isEvalSupported: false,
  enableXfa: false,
  isImageDecoderSupported: false,
  disableFontFace: true,
  useSystemFonts: false,
  stopAtErrors: true,
  disableAutoFetch: true,
  disableStream: true,
});

export async function lerPaginasPdf(bytes: Uint8Array): Promise<PecaPdf[][]> {
  const documento = await getDocumentProxy(new Uint8Array(bytes), { ...OPCOES_PDF });
  const paginas: PecaPdf[][] = [];
  for (let numero = 1; numero <= documento.numPages; numero += 1) {
    const pagina = await documento.getPage(numero);
    const conteudo = await pagina.getTextContent();
    const pecas: PecaPdf[] = [];
    for (const item of conteudo.items) {
      const bruto = item as { str?: unknown; transform?: unknown; width?: unknown };
      if (typeof bruto.str !== 'string' || bruto.str.trim() === '' || !Array.isArray(bruto.transform)) continue;
      pecas.push([bruto.str, Math.round(Number(bruto.transform[4])), Math.round(Number(bruto.transform[5])), Math.round(Number(bruto.width))]);
    }
    paginas.push(pecas);
    pagina.cleanup();
  }
  return paginas;
}

// ---------------------------------------------------------------------------------------------
// Extração dos domínios CST/CSOSN da tabela de leiaute do MOC.
// ---------------------------------------------------------------------------------------------
const ANOTACAO_VERSAO = /\s*\((?:v\d+(?:\.\d+)*|(?:Incluído|Atualizado|Criado|Alterado)(?:\s+na)?\s+NT\s?\d{4}\.\d{3}(?:\s+v?\d+(?:\.\d+)*)?|NT\s?\d{4}\.\d{3}[^)]*)\)/giu;
const INICIO_ENTRADA = /^(\d{2,3})\s*[=-]\s*(.*)$/u;
const SEPARADOR_DE_ENTRADAS = /;\s*(?=\d{2,3}\s*[=-])/u;
const TOLERANCIA_Y = 3;
const TOLERANCIA_X = 4;
/** A coluna Observação começa 32 pontos à direita do cabeçalho "Tam." em todas as páginas do MOC (a posição varia de página a página). */
const DESLOCAMENTO_OBSERVACAO = 32;

type LinhaCelula = { texto: string; pagina: number };
type CelulaCst = { tipo: TipoMoc; pai: string; linhas: LinhaCelula[] };

function tipoDaLinha(campo: string, pai: string): TipoMoc | null {
  if (campo === 'CSOSN') return pai.startsWith('N') ? 'csosn' : null;
  if (campo !== 'CST') return null;
  if (pai.startsWith('N')) return 'cst_icms';
  if (pai.startsWith('O')) return 'cst_ipi';
  if (pai.startsWith('Q') || pai.startsWith('S')) return 'cst_pis_cofins';
  return null;
}

function agruparY(valores: readonly number[]): number[] {
  const ordenados = [...new Set(valores)].sort((a, b) => b - a);
  const grupos: number[] = [];
  for (const valor of ordenados) {
    if (grupos.length === 0 || grupos[grupos.length - 1]! - valor > 2) grupos.push(valor);
  }
  return grupos;
}

function celulasDaPagina(pecas: readonly PecaPdf[], numeroPagina: number, aberta: CelulaCst | null): { celulas: CelulaCst[]; aberta: CelulaCst | null } {
  const cabecalhoTam = pecas.filter((peca) => peca[0].trim() === 'Tam.');
  const cabecalhoEle = pecas.find((peca) => peca[0].trim() === 'Ele');
  const cabecalhoPai = pecas.find((peca) => peca[0].trim() === 'Pai');
  if (cabecalhoTam.length === 0 || cabecalhoEle === undefined || cabecalhoPai === undefined) return { celulas: [], aberta: null };
  const obsX = cabecalhoTam[0]![1] + DESLOCAMENTO_OBSERVACAO;
  const eleX = cabecalhoEle[1];
  const paiX = cabecalhoPai[1];
  const ysDoCabecalho = cabecalhoTam.map((peca) => peca[2]);
  const ehCabecalho = (y: number): boolean => ysDoCabecalho.some((cabecalho) => Math.abs(cabecalho - y) < TOLERANCIA_Y);
  const topo = Math.max(...ysDoCabecalho);

  const linhasDaTabela = agruparY(
    pecas
      .filter((peca) => peca[1] >= eleX - 4 && peca[1] <= eleX + 8 && peca[0].trim().length <= 2 && peca[0].trim() !== 'Ele' && !ehCabecalho(peca[2]))
      .map((peca) => peca[2]),
  );
  const naObservacao = pecas
    .filter((peca) => Math.abs(peca[1] - obsX) <= TOLERANCIA_X)
    .sort((a, b) => b[2] - a[2] || a[1] - b[1]);

  const celulas: CelulaCst[] = [];
  const continuacao = aberta;
  // Texto no topo da página, acima da primeira linha da tabela: é o resto da célula que ficou aberta na página anterior.
  const primeira = linhasDaTabela[0];
  if (continuacao !== null) {
    for (const peca of naObservacao) {
      if (peca[2] < topo - TOLERANCIA_Y && (primeira === undefined || peca[2] > primeira + TOLERANCIA_Y)) continuacao.linhas.push({ texto: peca[0], pagina: numeroPagina });
    }
  }

  let ultima: CelulaCst | null = null;
  for (const campo of pecas.filter((peca) => peca[1] < eleX - 100 && ['CST', 'CSOSN'].includes(peca[0].trim()))) {
    const linhaY = linhasDaTabela.find((y) => y <= campo[2] + TOLERANCIA_Y);
    if (linhaY === undefined) continue;
    const abaixo = linhasDaTabela[linhasDaTabela.indexOf(linhaY) + 1];
    const pai = pecas.find((peca) => peca[1] >= paiX - 6 && peca[1] <= paiX + 14 && Math.abs(peca[2] - linhaY) < TOLERANCIA_Y && !ehCabecalho(peca[2]))?.[0].trim() ?? '';
    const tipo = tipoDaLinha(campo[0].trim(), pai);
    if (tipo === null) continue;
    const linhas = naObservacao
      .filter((peca) => peca[2] <= linhaY + TOLERANCIA_Y && (abaixo === undefined || peca[2] > abaixo + TOLERANCIA_Y))
      .map((peca): LinhaCelula => ({ texto: peca[0], pagina: numeroPagina }));
    const celula: CelulaCst = { tipo, pai, linhas };
    celulas.push(celula);
    if (linhaY === linhasDaTabela[linhasDaTabela.length - 1]) ultima = celula;
  }
  return { celulas, aberta: ultima };
}

function limparDescricao(partes: readonly string[]): string {
  return limparEspacos(partes.join(' ').replace(ANOTACAO_VERSAO, ' ')).replace(/[\s;.]+$/u, '');
}

function comparavel(texto: string): string {
  return texto.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/gu, '');
}

type Ocorrencia = { tipo: TipoMoc; codigo: string; descricao: string; pai: string; pagina: number };

function entradasDaCelula(celula: CelulaCst): Ocorrencia[] {
  const ocorrencias: Array<{ codigo: string; partes: string[]; pagina: number }> = [];
  for (const linha of celula.linhas) {
    for (const segmento of linha.texto.split(SEPARADOR_DE_ENTRADAS)) {
      const texto = segmento.trim();
      const inicio = INICIO_ENTRADA.exec(texto);
      if (inicio !== null) ocorrencias.push({ codigo: inicio[1]!, partes: [inicio[2]!], pagina: linha.pagina });
      else if (ocorrencias.length > 0) ocorrencias[ocorrencias.length - 1]!.partes.push(texto);
      // Antes da primeira entrada vem só o texto de abertura do campo ("Código da situação tributária do IPI:"): fica de fora.
    }
  }
  const vistos = new Set<string>();
  return ocorrencias.map((ocorrencia): Ocorrencia => {
    if (vistos.has(ocorrencia.codigo)) falhar(`MOC ${celula.tipo} (grupo ${celula.pai}): código ${ocorrencia.codigo} repetido na mesma lista.`);
    vistos.add(ocorrencia.codigo);
    const descricao = limparDescricao(ocorrencia.partes);
    if (descricao === '') falhar(`MOC ${celula.tipo} (grupo ${celula.pai}): código ${ocorrencia.codigo} sem descrição.`);
    return { tipo: celula.tipo, codigo: ocorrencia.codigo, descricao, pai: celula.pai, pagina: ocorrencia.pagina };
  });
}

/** Lê as páginas do MOC e devolve, por tipo, cada código com a descrição adotada, as páginas de origem e as variantes de texto. */
export function extrairDominiosMoc(paginas: readonly (readonly PecaPdf[])[]): DominiosMoc {
  const celulas: CelulaCst[] = [];
  let aberta: CelulaCst | null = null;
  paginas.forEach((pecas, indice) => {
    const resultado = celulasDaPagina(pecas, indice + 1, aberta);
    celulas.push(...resultado.celulas);
    aberta = resultado.aberta;
  });
  if (celulas.length === 0) falhar('MOC: nenhuma linha CST/CSOSN encontrada nas páginas (o leiaute do PDF mudou?).');

  const porCodigo = new Map<string, Ocorrencia[]>();
  for (const celula of celulas) {
    for (const ocorrencia of entradasDaCelula(celula)) {
      const chave = `${ocorrencia.tipo}:${ocorrencia.codigo}`;
      porCodigo.set(chave, [...(porCodigo.get(chave) ?? []), ocorrencia]);
    }
  }

  const resultado: DominiosMoc = { cst_icms: [], csosn: [], cst_ipi: [], cst_pis_cofins: [] };
  for (const [chave, ocorrencias] of porCodigo) {
    const adotada = ocorrencias[0]!;
    const variantes: DominioMoc['variantes'] = [];
    for (const outra of ocorrencias.slice(1)) {
      if (outra.descricao === adotada.descricao) continue;
      if (comparavel(outra.descricao) !== comparavel(adotada.descricao) && !DIVERGENCIAS_PREVISTAS.has(`${chave}:${outra.pai}`)) {
        falhar(`MOC ${adotada.tipo} ${adotada.codigo}: descrição diverge entre os grupos (${adotada.pai}: ${JSON.stringify(adotada.descricao)}; ${outra.pai}: ${JSON.stringify(outra.descricao)}).`);
      }
      variantes.push({ pai: outra.pai, pagina: outra.pagina, descricao: outra.descricao });
    }
    resultado[adotada.tipo].push({
      tipo: adotada.tipo,
      codigo: adotada.codigo,
      descricao: adotada.descricao,
      paginasPdf: [...new Set(ocorrencias.map((ocorrencia) => ocorrencia.pagina))].sort((a, b) => a - b),
      gruposLeiaute: [...new Set(ocorrencias.map((ocorrencia) => ocorrencia.pai))],
      variantes,
    });
  }
  for (const tipo of TIPOS_MOC) resultado[tipo].sort((a, b) => (a.codigo < b.codigo ? -1 : a.codigo > b.codigo ? 1 : 0));
  return resultado;
}

export function conferirContagensMoc(dominios: DominiosMoc): void {
  for (const tipo of TIPOS_MOC) {
    if (dominios[tipo].length !== CONTAGENS_ESPERADAS_MOC[tipo]) {
      falhar(`MOC ${tipo}: esperava ${CONTAGENS_ESPERADAS_MOC[tipo]} códigos, achou ${dominios[tipo].length} (${dominios[tipo].map((item) => item.codigo).join(', ')}).`);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Atributos que o motor usa: só o que o texto oficial diz (nunca `false`; ausente = a fonte não diz).
// ---------------------------------------------------------------------------------------------
function semAcento(texto: string): string {
  return texto.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * tributado (a descrição abre com "tributada/tributável"), reducao_base, st (cobrança de ICMS-ST nesta operação),
 * st_anterior (ICMS-ST já cobrado antes), isento, suspensao, diferimento e imune. Uma chave só aparece com `true`.
 */
export function atributosDaDescricao(descricao: string): AtributosLinha {
  const texto = semAcento(descricao);
  const semNaoTributada = texto.replace(/nao[ -]tributad[oa]/gu, '').trim();
  const anterior = /cobrad[oa] anteriormente/u.test(texto) && /substituicao tributaria/u.test(texto);
  const atributos: AtributosLinha = {};
  if (/^(operacao )?(tributad[ao]|tributavel)\b|^(entrada|saida) tributada\b/u.test(semNaoTributada)) atributos.tributado = true;
  if (/reducao de base de calculo/u.test(texto)) atributos.reducao_base = true;
  if (/substituicao tributaria/u.test(texto) && !anterior) atributos.st = true;
  if (anterior) atributos.st_anterior = true;
  if (/\bisent[ao]\b|\bisencao\b/u.test(texto)) atributos.isento = true;
  if (/\bsuspensao\b/u.test(texto)) atributos.suspensao = true;
  if (/\bdiferimento\b/u.test(texto)) atributos.diferimento = true;
  if (/\bimune\b/u.test(texto)) atributos.imune = true;
  return atributos;
}

export function converterCstsDoMoc(dominios: DominiosMoc, origem: OrigemFonte = ORIGEM_MOC): Record<TipoMoc, TabelaConvertida> {
  const meta: Record<TipoMoc, { source: string; campo: string; texto: string }> = {
    cst_icms: { source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — MOC 7.0, Anexo I (Leiaute e Regras de Validação da NF-e e da NFC-e): CST do ICMS (campo N12)', campo: 'N12 (grupos N02 a N10b)', texto: 'CST do ICMS' },
    csosn: { source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — MOC 7.0, Anexo I (Leiaute e Regras de Validação da NF-e e da NFC-e): CSOSN, Simples Nacional (campo N12a)', campo: 'N12a (grupos N10c a N10h)', texto: 'CSOSN' },
    cst_ipi: { source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — MOC 7.0, Anexo I (Leiaute e Regras de Validação da NF-e e da NFC-e): CST do IPI (campo O09)', campo: 'O09 (grupos O07 e O08)', texto: 'CST do IPI' },
    cst_pis_cofins: { source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — MOC 7.0, Anexo I (Leiaute e Regras de Validação da NF-e e da NFC-e): CST do PIS (campo Q06) e da COFINS (campo S06)', campo: 'Q06 (PIS) e S06 (COFINS)', texto: 'CST do PIS e da COFINS (a mesma lista nos dois tributos)' },
  };
  const saida = {} as Record<TipoMoc, TabelaConvertida>;
  for (const tipo of TIPOS_MOC) {
    const linhas = dominios[tipo].map((dominio): LinhaTabela => ({
      code: dominio.codigo,
      description: dominio.descricao,
      validFrom: VIGENCIA_MOC,
      validTo: null,
      attributes: { ...atributosDaDescricao(dominio.descricao), paginas_pdf: dominio.paginasPdf },
    }));
    saida[tipo] = {
      tipo,
      linhas,
      source: meta[tipo].source,
      sourceVersion: 'MOC 7.0 Anexo I, versão 7.00 de novembro/2020 (PDF baixado do Portal Nacional da NF-e em 10/12/2026; sem planilha oficial separada, PEND-39)',
      vigencia: 'O MOC não traz data por código: valid_from = data da versão do documento (2020-11-01) e não afirma o início histórico de cada CST; sem fim de vigência',
      origem,
      conversao: `Lista de valores do campo ${meta[tipo].campo} lida do PDF (coluna Observação da tabela de leiaute) com o pdf.js; ${meta[tipo].texto}. description = texto oficial do valor, sem anotações de versão ("(v2.0)", "(Incluído NT2016.002)") e sem ponto final. `
        + 'attributes: paginas_pdf = página(s) do PDF de onde o código foi lido; tributado, reducao_base, st, st_anterior, isento, suspensao, diferimento e imune só aparecem (true) quando o próprio texto oficial diz; atributo sem fonte fica ausente. '
        + 'Código em mais de um grupo do leiaute usa o texto do primeiro grupo e as divergências de texto ficam em detalhes.variantes.',
      detalhes: {
        campo_leiaute: meta[tipo].campo,
        codigos: linhas.length,
        grupos_do_leiaute: [...new Set(dominios[tipo].flatMap((dominio) => dominio.gruposLeiaute))],
        variantes: dominios[tipo].filter((dominio) => dominio.variantes.length > 0).map((dominio) => ({ codigo: dominio.codigo, adotada: dominio.descricao, outras: dominio.variantes })),
        limitacao: 'Só o que o MOC 7.0 Anexo I (nov/2020) lista. Códigos criados por NT posterior que não está entre as fontes da K1 não entram (pendência nova da B2: conferir se existe CST de ICMS criado depois do MOC de nov/2020).',
      },
    };
  }
  return saida;
}

// ---------------------------------------------------------------------------------------------
// CST IBS/CBS (planilha oficial IT 2025.002 v1.71).
// ---------------------------------------------------------------------------------------------
export type IndicadoresCstIbsCbs = {
  gIBSCBS: number;
  gIBSCBSMono: number;
  gRed: number;
  gDif: number;
  gTransfCred: number;
  gCredPresIBSZFM: number;
  gAjusteCompet: number;
  RedutorBC: number;
};

const INDICADORES_CST: ReadonlyArray<{ coluna: string; titulo: string; chave: keyof IndicadoresCstIbsCbs }> = [
  { coluna: 'C', titulo: 'ind_gIBSCBS', chave: 'gIBSCBS' },
  { coluna: 'D', titulo: 'ind_gIBSCBSMono', chave: 'gIBSCBSMono' },
  { coluna: 'E', titulo: 'ind_gRed', chave: 'gRed' },
  { coluna: 'F', titulo: 'ind_gDif', chave: 'gDif' },
  { coluna: 'G', titulo: 'ind_gTransfCred', chave: 'gTransfCred' },
  { coluna: 'H', titulo: 'ind_gCredPresIBSZFM', chave: 'gCredPresIBSZFM' },
  { coluna: 'I', titulo: 'ind_gAjusteCompet', chave: 'gAjusteCompet' },
  { coluna: 'J', titulo: 'ind_RedutorBC', chave: 'RedutorBC' },
];

const semEspacos = (texto: string | undefined): string => (texto ?? '').replace(/\s+/gu, '');

/** Os oito indicadores oficiais viram `grupo_*`/`redutor_bc` (true/false, a tabela diz 0 ou 1); o resto vem do texto, só como `true`. */
export function atributosIbsCbs(descricao: string, ind: IndicadoresCstIbsCbs): AtributosLinha {
  const texto = semAcento(descricao);
  const atributos: AtributosLinha = {
    grupo_ajuste_compet: ind.gAjusteCompet === 1,
    grupo_cred_pres_zfm: ind.gCredPresIBSZFM === 1,
    grupo_diferimento: ind.gDif === 1,
    grupo_ibscbs: ind.gIBSCBS === 1,
    grupo_mono: ind.gIBSCBSMono === 1,
    grupo_reducao: ind.gRed === 1,
    grupo_transf_credito: ind.gTransfCred === 1,
    redutor_bc: ind.RedutorBC === 1,
  };
  // "Tributação ..." só vale como tributado quando a própria tabela exige o grupo padrão do IBS/CBS (000, 010, 011): "Tributação monofásica" e "Tributação em documento específico" não calculam no grupo padrão desta nota.
  if (/^tributacao\b/u.test(texto) && ind.gIBSCBS === 1) atributos.tributado = true;
  if (ind.RedutorBC === 1) atributos.reducao_base = true;
  if (ind.gDif === 1) atributos.diferimento = true;
  if (/\bisencao\b|\bisent[ao]\b/u.test(texto)) atributos.isento = true;
  if (/\bsuspensao\b/u.test(texto)) atributos.suspensao = true;
  return atributos;
}

function abaComPrefixo(abas: readonly AbaXlsx[], prefixo: RegExp, descricao: string): AbaXlsx {
  const achadas = abas.filter((aba) => prefixo.test(aba.nome));
  if (achadas.length !== 1) falhar(`CST IBS/CBS: esperava uma aba "${descricao}", achou ${achadas.length} (abas: ${abas.map((aba) => aba.nome).join(', ')}).`);
  return achadas[0]!;
}

export function converterCstIbsCbs(xlsx: Uint8Array): TabelaConvertida {
  const abas = lerXlsx(xlsx);
  const abaCst = abaComPrefixo(abas, /^CST\b/u, 'CST');
  const abaClasse = abaComPrefixo(abas, /^cClass\b/u, 'cClass');

  const [cabecalhoCst, ...linhasCst] = abaCst.linhas;
  const esperadoCst: Array<[string, string]> = [['A', 'CST-IBS/CBS'], ['B', 'DescriçãoCST-IBS/CBS'], ...INDICADORES_CST.map(({ coluna, titulo }): [string, string] => [coluna, titulo])];
  if (cabecalhoCst === undefined || esperadoCst.some(([coluna, titulo]) => semEspacos(cabecalhoCst.celulas[coluna]) !== titulo)) {
    falhar(`CST IBS/CBS: cabeçalho da aba ${abaCst.nome} diferente do oficial (IT 2025.002 v1.71): ${esperadoCst.map(([, titulo]) => titulo).join(' | ')}.`);
  }
  const [cabecalhoClasse, ...linhasClasse] = abaClasse.linhas;
  const colunaDe = (titulo: string): string => {
    const achada = Object.entries(cabecalhoClasse?.celulas ?? {}).find(([, valor]) => semEspacos(valor) === titulo);
    return achada?.[0] ?? falhar(`CST IBS/CBS: cabeçalho da aba ${abaClasse.nome} sem a coluna ${titulo}.`);
  };
  const colunaCst = colunaDe('CST-IBS/CBS');
  const colunaInicio = colunaDe('dIniVig');
  const inicios = new Map<string, string>();
  for (const { celulas, numero } of linhasClasse) {
    const cst = celulas[colunaCst];
    const inicio = celulas[colunaInicio];
    if (cst === undefined || inicio === undefined) continue;
    const data = serialExcelParaIso(inicio);
    if (!/^\d{3}$/u.test(cst)) falhar(`CST IBS/CBS (${abaClasse.nome}) linha ${numero}: CST ${JSON.stringify(cst.slice(0, 10))} fora da forma de 3 dígitos.`);
    const atual = inicios.get(cst);
    if (atual === undefined || data < atual) inicios.set(cst, data);
  }

  const vistos = new Set<string>();
  const linhas: LinhaTabela[] = [];
  for (const { numero, celulas } of linhasCst) {
    const code = celulas.A;
    if (code === undefined) continue; // linhas da legenda ("0 = Não é permitido", "1 = Exige")
    if (!/^\d{3}$/u.test(code)) falhar(`CST IBS/CBS (${abaCst.nome}) linha ${numero}: CST ${JSON.stringify(code.slice(0, 10))} fora da forma de 3 dígitos.`);
    if (vistos.has(code)) falhar(`CST IBS/CBS (${abaCst.nome}) linha ${numero}: CST ${code} repetido.`);
    vistos.add(code);
    const description = limparEspacos(celulas.B ?? '');
    if (description === '') falhar(`CST IBS/CBS (${abaCst.nome}) linha ${numero}: CST ${code} sem descrição.`);
    const ind = {} as IndicadoresCstIbsCbs;
    for (const { coluna, titulo, chave } of INDICADORES_CST) {
      const valor = celulas[coluna];
      if (valor !== '0' && valor !== '1') falhar(`CST IBS/CBS (${abaCst.nome}) linha ${numero}: ${titulo} do CST ${code} deve ser 0 ou 1 (veio ${JSON.stringify(valor ?? null)}).`);
      ind[chave] = Number(valor);
    }
    const validFrom = inicios.get(code);
    if (validFrom === undefined) falhar(`CST IBS/CBS: o CST ${code} não tem nenhum cClassTrib com início de vigência na aba ${abaClasse.nome}.`);
    linhas.push({ code, description, validFrom, validTo: null, attributes: atributosIbsCbs(description, ind) });
  }
  if (linhas.length === 0) falhar('CST IBS/CBS: nenhuma linha de CST na aba CST.');

  return {
    tipo: 'cst_ibscbs',
    linhas,
    source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — IT 2025.002, Tabela CST do IBS e da CBS (aba CST)',
    sourceVersion: 'IT 2025.002 v1.71 de 30/10/2026, aba "CST 2026-09-01" (campo no leiaute: NT 2025.002 v1.61 de 09/12/2026)',
    vigencia: 'A aba CST não traz datas: valid_from = menor dIniVig dos cClassTrib do CST na aba cClass (planilha oficial); sem fim de vigência',
    origem: ORIGEM_CST_IBSCBS,
    conversao: 'Uma linha por CST da aba CST (a legenda fica de fora). description = Descrição CST-IBS/CBS. attributes: os oito indicadores oficiais (0 = não é permitido, 1 = exige) viram grupo_ibscbs (ind_gIBSCBS), grupo_mono (ind_gIBSCBSMono), '
      + 'grupo_reducao (ind_gRed), grupo_diferimento (ind_gDif), grupo_transf_credito (ind_gTransfCred), grupo_cred_pres_zfm (ind_gCredPresIBSZFM), grupo_ajuste_compet (ind_gAjusteCompet) e redutor_bc (ind_RedutorBC), true/false; '
      + 'tributado (descrição "Tributação..." com ind_gIBSCBS = 1), isento e suspensao só aparecem (true) quando a descrição oficial diz; reducao_base e diferimento seguem ind_RedutorBC e ind_gDif.',
    detalhes: {
      abas: [abaCst.nome, abaClasse.nome],
      indicadores: INDICADORES_CST.map(({ titulo }) => titulo),
      documento_explicativo: 'IT 2025.002 v1.71 (PDF, seção 03 "Tabela CST")',
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Linha de comando.
// ---------------------------------------------------------------------------------------------
async function main(): Promise<void> {
  const args = lerArgumentos(process.argv.slice(2));
  const pdf = lerOriginalConferido(join(args.originais, 'cst_icms', ORIGEM_MOC.arquivo_original), ORIGEM_MOC);
  const dominios = extrairDominiosMoc(await lerPaginasPdf(pdf));
  conferirContagensMoc(dominios);
  const doMoc = converterCstsDoMoc(dominios);
  const planilha = lerOriginalConferido(join(args.originais, 'cst_ibscbs', ORIGEM_CST_IBSCBS.arquivo_original), ORIGEM_CST_IBSCBS);
  const ibscbs = converterCstIbsCbs(planilha);
  const tabelas = [...TIPOS_MOC.map((tipo) => doMoc[tipo]), ibscbs].map((tabela) => ({ tabela, arquivos: arquivosDaTabela(tabela) }));
  const blocos = escreverEntrega(args, tabelas, { arquivo: 'backend/scripts/tabelas-fiscais/converter-cst.ts' });
  if (args.evidencia !== null) {
    mkdirSync(args.evidencia, { recursive: true });
    const conferencia = Object.fromEntries(TIPOS_MOC.map((tipo) => [tipo, dominios[tipo].map((dominio) => ({ codigo: dominio.codigo, descricao: dominio.descricao, paginas_pdf: dominio.paginasPdf, grupos: dominio.gruposLeiaute, variantes: dominio.variantes }))]));
    writeFileSync(join(args.evidencia, 'conferencia-moc.json'), `${JSON.stringify(conferencia, null, 2)}\n`, 'utf8');
  }
  console.log(JSON.stringify({ ok: true, blocos: blocos.map((bloco) => ({ tipo: bloco.tipo, linhas: bloco.linhas, sha256: bloco.sha256, bytes: bloco.bytes })) }, null, 2));
}

if (chamadoDireto(import.meta.url)) {
  main().catch((error: unknown) => {
    console.error(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : 'falha ao converter os CST' }));
    process.exitCode = 1;
  });
}
