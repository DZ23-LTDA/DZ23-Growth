import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { normalizeFiscalCode } from '../../shared/src/fiscal-codes.js';
import { abaPorNome, lerXlsx } from './b2-xlsx.js';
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

import type { AtributosLinha, LinhaTabela, OrigemFonte, TabelaConvertida } from './b2-comum.js';

/*
 * F4-B2: tabela oficial de CFOP (IT 2023.002 v2.10, 04/09/2026, Portal Nacional da NF-e) → cfop.csv.gz.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-cfop.ts --originais <referencia/tabelas-fiscais/originais> --saida data/tabelas-fiscais [--bloco <manifesto-bloco.json>]
 *
 * Só lê o original da K1 (conferido pelo sha256), sem rede. Uma linha por CFOP da aba "CFOP":
 *   code        4 dígitos (1.º dígito 1, 2, 3, 5, 6 ou 7)
 *   description Título do CFOP (denominação do Anexo II do Convênio SINIEF s/nº, de 15/12/1970, como reproduzida na tabela)
 *   valid_from  Início de vigência; valid_to = Fim de vigência (em branco = vigente)
 *   attributes  direcao/abrangencia pelo 1.º dígito (MOC 7.0 Anexo I, regras I08-30 a I08-60) e os indicadores oficiais da
 *               própria planilha: devolucao (indDevol), remessa (indRemes), retorno (indRetor), anulacao (indAnula),
 *               comunicacao (indComunica), transporte (indTransp), nfe (indNFe), combustivel (indComb: 0, 1 ou 2),
 *               exclusivo_ibscbs (indExcIBSCBS).
 */
export const ORIGEM_CFOP: OrigemFonte = {
  url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=74KmX8poGpM=',
  arquivo_original: 'cfop__IT_2023_002_v2_10_Tabela_CFOP_Descrição.xlsx',
  baixado_em: '2026-12-10',
  sha256: '577e05eec452294945d0e9df1f9bb9b21a4af115938e75ec74cf6a541ae4dacf',
  bytes: 65625,
};

const ABA = 'CFOP';
const CABECALHO: Readonly<Record<string, string>> = {
  A: 'CFOP',
  B: 'Início de vigência',
  C: 'Fim de vigência',
  D: 'indNFe',
  E: 'indComunica',
  F: 'indTransp',
  G: 'indDevol',
  H: 'indRetor',
  I: 'indAnula',
  J: 'indRemes',
  K: 'indComb',
  L: 'indExcIBSCBS',
  M: 'Título do CFOP',
  N: 'Descrição (nota explicativa)',
};
const MAX_TITULO = 1000;

export function converterCfop(xlsx: Uint8Array): TabelaConvertida {
  const aba = abaPorNome(lerXlsx(xlsx), ABA);
  const [primeira, ...dados] = aba.linhas;
  const confere = primeira !== undefined
    && Object.entries(CABECALHO).every(([coluna, titulo]) => primeira.celulas[coluna]?.trim() === titulo)
    && Object.keys(primeira.celulas).length === Object.keys(CABECALHO).length;
  if (!confere) falhar(`CFOP: cabeçalho da aba ${ABA} diferente do oficial (IT 2023.002 v2.10): ${Object.values(CABECALHO).join(' | ')}.`);
  if (dados.length === 0) falhar('CFOP: nenhuma linha de dados na aba CFOP.');

  const indicador = (celulas: Record<string, string>, coluna: string, numero: number, maximo = 1): number => {
    const valor = celulas[coluna];
    const convertido = valor === undefined ? Number.NaN : Number(valor);
    if (!Number.isInteger(convertido) || convertido < 0 || convertido > maximo) {
      falhar(`CFOP linha ${numero}: ${CABECALHO[coluna]} deve ser ${maximo === 1 ? '0 ou 1' : `de 0 a ${maximo}`} (veio ${JSON.stringify(valor ?? null)}).`);
    }
    return convertido;
  };

  const vistos = new Set<string>();
  const linhas = dados.map(({ numero, celulas }): LinhaTabela => {
    const code = (celulas.A ?? '').trim();
    if (normalizeFiscalCode('cfop', code) !== code) falhar(`CFOP linha ${numero}: código ${JSON.stringify(code.slice(0, 12))} fora da forma do CFOP (4 dígitos começando em 1, 2, 3, 5, 6 ou 7).`);
    if (vistos.has(code)) falhar(`CFOP linha ${numero}: código ${code} repetido na planilha.`);
    vistos.add(code);
    const inicio = celulas.B;
    if (inicio === undefined) falhar(`CFOP linha ${numero}: ${code} sem início de vigência.`);
    const validFrom = serialExcelParaIso(inicio);
    const validTo = celulas.C === undefined ? null : serialExcelParaIso(celulas.C);
    if (validTo !== null && validTo < validFrom) falhar(`CFOP linha ${numero}: ${code} com fim de vigência antes do início.`);
    const description = limparEspacos(celulas.M ?? '');
    if (description === '' || description.length > MAX_TITULO) falhar(`CFOP linha ${numero}: ${code} sem título do CFOP (ou com mais de ${MAX_TITULO} caracteres).`);
    const primeiroDigito = code[0]!;
    const attributes: AtributosLinha = {
      abrangencia: '15'.includes(primeiroDigito) ? 'interna' : '26'.includes(primeiroDigito) ? 'interestadual' : 'exterior',
      anulacao: indicador(celulas, 'I', numero) === 1,
      combustivel: indicador(celulas, 'K', numero, 2),
      comunicacao: indicador(celulas, 'E', numero) === 1,
      devolucao: indicador(celulas, 'G', numero) === 1,
      direcao: '123'.includes(primeiroDigito) ? 'entrada' : 'saida',
      exclusivo_ibscbs: indicador(celulas, 'L', numero) === 1,
      nfe: indicador(celulas, 'D', numero) === 1,
      remessa: indicador(celulas, 'J', numero) === 1,
      retorno: indicador(celulas, 'H', numero) === 1,
      transporte: indicador(celulas, 'F', numero) === 1,
    };
    return { code, description, validFrom, validTo, attributes };
  });

  const contar = (filtro: (linha: LinhaTabela) => boolean): number => linhas.filter(filtro).length;
  return {
    tipo: 'cfop',
    linhas,
    source: 'Portal Nacional da NF-e (Receita Federal/ENCAT) — Tabela de CFOP, IT 2023.002 (Convênio SINIEF s/nº, de 15/12/1970, Anexo II)',
    sourceVersion: 'IT 2023.002 v2.10 de 04/09/2026 (planilha oficial; título do CFOP = denominação do Anexo II do Convênio SINIEF s/nº, de 15/12/1970)',
    vigencia: 'Início e fim de vigência de cada CFOP, como publicados na planilha (fim em branco = vigente)',
    origem: ORIGEM_CFOP,
    conversao: 'Uma linha por CFOP da aba CFOP (619). description = Título do CFOP com espaços normalizados; a nota explicativa não é gravada. '
      + 'Datas = série do Excel convertida. attributes: direcao e abrangencia pelo 1º dígito (MOC 7.0 Anexo I, regras I08-30 a I08-60: 1, 2 e 3 = entrada; 5, 6 e 7 = saída; 1 e 5 = interna; 2 e 6 = interestadual; 3 e 7 = exterior) '
      + 'e os indicadores oficiais da planilha: devolucao (indDevol), remessa (indRemes), retorno (indRetor), anulacao (indAnula), comunicacao (indComunica), transporte (indTransp), nfe (indNFe), combustivel (indComb, 0 a 2), exclusivo_ibscbs (indExcIBSCBS). Nada é inferido do texto.',
    detalhes: {
      aba: ABA,
      colunas_oficiais: Object.values(CABECALHO),
      sem_fim_de_vigencia: contar((linha) => linha.validTo === null),
      devolucao: contar((linha) => linha.attributes.devolucao === true),
      remessa: contar((linha) => linha.attributes.remessa === true),
      nfe_nao_permitido: contar((linha) => linha.attributes.nfe === false),
      texto_do_ato: 'O texto do Convênio SINIEF s/nº de 15/12/1970 não foi localizado (PEND-40); a tabela oficial IT 2023.002 v2.10 reproduz título e nota explicativa do Anexo II.',
    },
  };
}

function main(): void {
  const args = lerArgumentos(process.argv.slice(2));
  const original = lerOriginalConferido(join(args.originais, 'cfop', ORIGEM_CFOP.arquivo_original), ORIGEM_CFOP);
  const tabela = converterCfop(original);
  const blocos = escreverEntrega(args, [{ tabela, arquivos: arquivosDaTabela(tabela) }], { arquivo: 'backend/scripts/tabelas-fiscais/converter-cfop.ts' });
  console.log(JSON.stringify({ ok: true, script: fileURLToPath(import.meta.url).split(/[\\/]/u).pop(), blocos: blocos.map((bloco) => ({ tipo: bloco.tipo, linhas: bloco.linhas, sha256: bloco.sha256, bytes: bloco.bytes })) }, null, 2));
}

if (chamadoDireto(import.meta.url)) {
  try {
    main();
  } catch (error) {
    console.error(JSON.stringify({ ok: false, message: error instanceof Error ? error.message : 'falha ao converter o CFOP' }));
    process.exitCode = 1;
  }
}
