import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

import { canonicalFiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.import.js';

import type { FiscalCodeType } from '../../shared/src/fiscal-codes.js';

/*
 * F4-B2: peças comuns dos conversores de CFOP e CST (sem rede, sem relógio). Cada conversor lê o ARQUIVO
 * ORIGINAL baixado pela K1 (conferido pelo sha256 da K1), converte e entrega o texto do CSV; o gzip é
 * determinístico (nível 9, sem data, sistema "desconhecido"), igual ao dos CSV da F2.
 */

export const CSV_CABECALHO_B2 = ['code', 'description', 'valid_from', 'valid_to', 'attributes'] as const;

export type AtributoEscalar = string | number | boolean;
export type AtributoValor = AtributoEscalar | AtributoEscalar[];
export type AtributosLinha = Record<string, AtributoValor>;

export type LinhaTabela = {
  code: string;
  description: string;
  validFrom: string;
  validTo: string | null;
  attributes: AtributosLinha;
};

export type OrigemFonte = {
  url: string;
  arquivo_original: string;
  baixado_em: string;
  sha256: string;
  bytes: number;
};

export type TabelaConvertida = {
  tipo: FiscalCodeType;
  linhas: LinhaTabela[];
  source: string;
  sourceVersion: string;
  vigencia: string;
  origem: OrigemFonte;
  conversao: string;
  detalhes: Record<string, unknown>;
};

export class ConversaoFiscalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversaoFiscalError';
  }
}

export function falhar(message: string): never {
  throw new ConversaoFiscalError(message);
}

/**
 * FIX-O2: ordem por ponto de código (a mesma em qualquer máquina e idioma). `localeCompare` depende do idioma
 * padrão do processo e poderia mudar a ordem do CSV — e com ela o sha256 versionado.
 */
export function compararCodigo(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Lê o original e recusa se o sha256 não for o da K1 (arquivo trocado, truncado ou de outra versão). */
export function lerOriginalConferido(caminho: string, origem: OrigemFonte): Buffer {
  const bytes = readFileSync(caminho);
  if (sha256Hex(bytes) !== origem.sha256 || bytes.length !== origem.bytes) {
    falhar(`${origem.arquivo_original}: sha256/tamanho diferentes dos registrados pela K1 (${origem.sha256}); não é o original oficial baixado.`);
  }
  return bytes;
}

/** Serial de data do Excel (dias desde 30/12/1899) → AAAA-MM-DD. Só inteiros entre 1900 e 2100. */
export function serialExcelParaIso(serial: string): string {
  if (!/^\d{5}$/u.test(serial)) falhar(`data em formato de série do Excel inesperado: ${JSON.stringify(serial.slice(0, 20))}`);
  const dias = Number(serial);
  if (dias < 1 || dias > 73415) falhar(`data fora do intervalo esperado: ${serial}`);
  const data = new Date(Date.UTC(1899, 11, 30) + dias * 86_400_000);
  return data.toISOString().slice(0, 10);
}

/** Texto de célula/PDF: junta quebras de linha e espaços repetidos; não mexe em mais nada. */
export function limparEspacos(texto: string): string {
  return texto.replace(/\s+/gu, ' ').trim();
}

function campoCsv(valor: string): string {
  return /[;"\n\r]/u.test(valor) ? `"${valor.replace(/"/gu, '""')}"` : valor;
}

/** CSV UTF-8, `;`, aspas RFC 4180, `\n`, linhas por código crescente (determinístico). */
export function csvDaTabela(linhas: readonly LinhaTabela[]): string {
  const ordenadas = [...linhas].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : a.validFrom < b.validFrom ? -1 : a.validFrom > b.validFrom ? 1 : 0));
  const registros = ordenadas.map((linha) => [
    linha.code,
    linha.description,
    linha.validFrom,
    linha.validTo ?? '',
    Object.keys(linha.attributes).length === 0 ? '' : canonicalFiscalAttributes(linha.attributes),
  ]);
  return `${[[...CSV_CABECALHO_B2], ...registros].map((registro) => registro.map(campoCsv).join(';')).join('\n')}\n`;
}

/** gzip sem data e sem sistema de origem: o mesmo texto gera sempre os mesmos bytes (igual aos CSV da F2). */
export function gzipDeterministico(texto: string): Buffer {
  const comprimido = gzipSync(Buffer.from(texto, 'utf8'), { level: 9 });
  comprimido.writeUInt32LE(0, 4);
  comprimido[9] = 0xff;
  return comprimido;
}

export type ArquivosDaTabela = { texto: string; gz: Buffer };

export function arquivosDaTabela(tabela: TabelaConvertida): ArquivosDaTabela {
  const texto = csvDaTabela(tabela.linhas);
  return { texto, gz: gzipDeterministico(texto) };
}

/** Bloco da tabela para o `manifesto.json` (a junção é do coordenador). */
export function blocoDoManifesto(tabela: TabelaConvertida, arquivos: ArquivosDaTabela, conversor: { arquivo: string }): Record<string, unknown> {
  const codigos = new Set(tabela.linhas.map((linha) => linha.code));
  return {
    tipo: tabela.tipo,
    arquivo: `${tabela.tipo}.csv.gz`,
    sha256: sha256Hex(arquivos.gz),
    bytes: arquivos.gz.length,
    bytes_descompactado: Buffer.byteLength(arquivos.texto, 'utf8'),
    linhas: tabela.linhas.length,
    codigos_distintos: codigos.size,
    source: tabela.source,
    source_version: tabela.sourceVersion,
    vigencia: tabela.vigencia,
    origem: tabela.origem,
    conversao: tabela.conversao,
    conversor,
    detalhes: tabela.detalhes,
  };
}

export type ArgumentosConversor = { originais: string; saida: string; bloco: string | null; evidencia: string | null };

/** `--originais <pasta> --saida <pasta> [--bloco <arquivo.json>] [--evidencia <pasta>]`; qualquer outra coisa é recusada. */
export function lerArgumentos(argv: readonly string[]): ArgumentosConversor {
  const resultado: ArgumentosConversor = { originais: '', saida: '', bloco: null, evidencia: null };
  for (let indice = 0; indice < argv.length; indice += 2) {
    const argumento = argv[indice];
    const valor = argv[indice + 1] ?? '';
    if (argumento === '--originais') resultado.originais = valor;
    else if (argumento === '--saida') resultado.saida = valor;
    else if (argumento === '--bloco') resultado.bloco = valor;
    else if (argumento === '--evidencia') resultado.evidencia = valor;
    else falhar(`argumento desconhecido: ${String(argumento).slice(0, 40)}`);
  }
  if (resultado.originais === '' || resultado.saida === '') falhar('uso: --originais <pasta dos originais> --saida <pasta dos CSV> [--bloco <manifesto-bloco.json>]');
  return resultado;
}

/** Junta os blocos no arquivo de entrega (`{ "tabelas": [...] }`), trocando o bloco do mesmo tipo. */
export function mesclarBlocos(existente: unknown, novos: readonly Record<string, unknown>[]): { tabelas: Record<string, unknown>[] } {
  const atuais = typeof existente === 'object' && existente !== null && Array.isArray((existente as { tabelas?: unknown }).tabelas)
    ? (existente as { tabelas: Record<string, unknown>[] }).tabelas
    : [];
  const tabelas = atuais.filter((bloco) => !novos.some((novo) => novo.tipo === bloco.tipo));
  tabelas.push(...novos);
  tabelas.sort((a, b) => compararCodigo(String(a.tipo), String(b.tipo)));
  return { tabelas };
}

/**
 * FIX-O2: arquivo de entrega ausente → `null` (começa vazio). Qualquer outra falha (leitura ou JSON torto) é
 * recusada: tratar como vazio apagaria, calado, os blocos que outros conversores já entregaram.
 */
export function lerJsonOuNulo(caminho: string): unknown {
  let texto: string;
  try {
    texto = readFileSync(caminho, 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return null;
    falhar(`não foi possível ler o arquivo de entrega ${caminho}: ${(error as Error).message}`);
  }
  try {
    return JSON.parse(texto) as unknown;
  } catch {
    falhar(`o arquivo de entrega ${caminho} não é JSON válido; nada foi gravado (confira e apague só se for lixo).`);
  }
}

/** Grava os `.csv.gz` na pasta de saída e (se pedido) mescla os blocos no arquivo de entrega. */
export function escreverEntrega(
  args: ArgumentosConversor,
  tabelas: ReadonlyArray<{ tabela: TabelaConvertida; arquivos: ArquivosDaTabela }>,
  conversor: { arquivo: string },
): Record<string, unknown>[] {
  // FIX-O2: lê o arquivo de entrega ANTES de gravar qualquer coisa (corrompido → recusa, nada muda).
  const existente = args.bloco !== null ? lerJsonOuNulo(args.bloco) : null;
  mkdirSync(args.saida, { recursive: true });
  const blocos = tabelas.map(({ tabela, arquivos }) => {
    writeFileSync(join(args.saida, `${tabela.tipo}.csv.gz`), arquivos.gz);
    return blocoDoManifesto(tabela, arquivos, conversor);
  });
  if (args.bloco !== null) {
    mkdirSync(dirname(args.bloco), { recursive: true });
    writeFileSync(args.bloco, `${JSON.stringify(mesclarBlocos(existente, blocos), null, 2)}\n`, 'utf8');
  }
  return blocos;
}

/** Verdadeiro quando o módulo foi chamado direto (`tsx converter-x.ts`), não importado por um teste. */
export function chamadoDireto(urlDoModulo: string): boolean {
  const alvo = process.argv[1];
  return alvo !== undefined && urlDoModulo === pathToFileURL(resolve(alvo)).href;
}
