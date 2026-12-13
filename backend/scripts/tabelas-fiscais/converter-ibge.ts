/**
 * F4-B3: conversor das tabelas `uf` e `ibge_municipio` (fonte: API oficial de localidades do IBGE).
 *
 * Sem rede: lê os dois JSON já baixados (a K1 guardou o original e o hash) e grava, determinístico,
 * `uf.csv.gz` e `ibge_municipio.csv.gz` no formato `dz23-tabelas-fiscais/2` mais o bloco de cada tabela
 * para o manifesto (que só o coordenador edita). Nenhuma linha é corrigida à mão: o que a fonte traz
 * é o que sai, e o que não fecha (UF sem correspondente, prefixo, dígito verificador) recusa a conversão.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-ibge.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: ibge_municipio/municipios.json e uf/estados.json, como em referencia/tabelas-fiscais/originais)
 *
 * Fonte e piso de vigência: ver IBGE_SOURCES. A API não informa a data de criação de município nem de
 * UF; o piso é uma decisão registrada (F4-B3), não uma data oficial por linha.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

import { canonicalFiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.import.js';

export type ConvertedRow = {
  code: string;
  description: string;
  validFrom: string;
  validTo: string;
  /** JSON canônico (ou vazio). */
  attributes: string;
  parentCode: string;
};

export type SourceMeta = {
  tipo: 'uf' | 'ibge_municipio' | 'lc116' | 'ctribnac' | 'cenq' | 'pais_bacen' | 'nfcom_cclass';
  arquivo: string;
  /** Início de vigência de todas as linhas (a fonte não traz data por linha). */
  validFrom: string;
  source: string;
  sourceVersion: string;
  vigencia: string;
  conversao: string;
  origem: { url: string; arquivo_original: string; baixado_em: string; sha256: string; bytes: number };
  detalhes: Record<string, string | number | boolean>;
};

export const IBGE_SOURCES = {
  ibge_municipio: {
    tipo: 'ibge_municipio',
    arquivo: 'ibge_municipio.csv.gz',
    validFrom: '2013-01-01',
    source: 'IBGE — API de localidades (serviço de dados do IBGE), recurso /v1/localidades/municipios',
    sourceVersion: 'API de localidades do IBGE v1, 5.571 municípios, capturada em 2026-12-10',
    vigencia: 'A API não traz data de criação do município: valid_from = piso 2013-01-01 fixado pelo DZ23 (decisão da F4-B3) para todos, sem fim',
    conversao: 'Uma linha por município da API: code = id de 7 dígitos; description = nome; parent_code = sigla da UF (da microrregião ou, se ela vier nula, da região imediata); attributes = {uf}. Conferido: 7 dígitos, prefixo = código IBGE da UF, sem repetição. 9 códigos oficiais fogem do algoritmo do dígito verificador e ficam como publicados (lista em detalhes).',
    origem: {
      url: 'https://servicodados.ibge.gov.br/api/v1/localidades/municipios',
      arquivo_original: 'municipios.json',
      baixado_em: '2026-12-10',
      sha256: 'cf005d0277172793bc3c3409a926aeae307dff6a3468d75c7edf8ffb7b49cf7a',
      bytes: 2470039,
    },
    detalhes: {
      municipios_na_fonte: 5571,
      ordem: 'code crescente',
      codigos_fora_do_algoritmo_do_dv: '2201919,2201988,2202251,2611533,3117836,3152131,4305871,5203939,5203962',
    },
  },
  uf: {
    tipo: 'uf',
    arquivo: 'uf.csv.gz',
    validFrom: '1988-10-05',
    source: 'IBGE — API de localidades (serviço de dados do IBGE), recurso /v1/localidades/estados',
    sourceVersion: 'API de localidades do IBGE v1, 27 UFs, capturada em 2026-12-10',
    vigencia: 'A API não traz data de criação da UF: valid_from = piso 1988-10-05 (promulgação da CF/88, que criou o Tocantins, a última das 27) fixado pelo DZ23 (decisão da F4-B3), sem fim',
    conversao: 'Uma linha por UF: code = sigla de 2 letras (a forma do tipo uf); description = nome; attributes = {codigo_ibge (2 dígitos, número), regiao (nome)}.',
    origem: {
      url: 'https://servicodados.ibge.gov.br/api/v1/localidades/estados',
      arquivo_original: 'estados.json',
      baixado_em: '2026-12-10',
      sha256: '7ca1368dea3af83cba1af84ae8a7e88f1173c97586831d086cc8b3c1ba9c6596',
      bytes: 2446,
    },
    detalhes: { ufs_na_fonte: 27, ordem: 'code crescente' },
  },
} as const satisfies Record<'ibge_municipio' | 'uf', SourceMeta>;

const MAX_NAME = 120;

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function fail(message: string): never {
  throw new Error(`IBGE: ${message}`);
}

function asRecord(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(`${where} não é um objeto.`);
  return value as Record<string, unknown>;
}

function asList(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) fail(`${where} não é uma lista.`);
  return value as unknown[];
}

function cleanName(value: unknown, where: string): string {
  if (typeof value !== 'string') fail(`${where}: nome ausente.`);
  const name = (value as string).normalize('NFC').trim();
  if (name.length === 0 || name.length > MAX_NAME || hasControlCharacter(name)) fail(`${where}: nome vazio, com mais de ${MAX_NAME} caracteres ou com caractere de controle.`);
  return name;
}

/**
 * Dígito verificador do código IBGE de município: os 6 primeiros dígitos recebem pesos 1,2,1,2,1,2;
 * cada produto maior que 9 soma os seus algarismos; o DV é o que falta para a soma chegar à dezena.
 */
export function ibgeCheckDigitIsValid(code: string): boolean {
  if (!/^\d{7}$/u.test(code)) return false;
  let sum = 0;
  for (let index = 0; index < 6; index += 1) {
    const product = Number(code[index]) * (index % 2 === 0 ? 1 : 2);
    sum += product > 9 ? product - 9 : product;
  }
  return (10 - (sum % 10)) % 10 === Number(code[6]);
}

/**
 * Códigos que a fonte oficial publica e que não fecham no algoritmo do dígito verificador. Não são
 * corrigidos nem recusados (o código vale o que o IBGE publica); a lista vai para o bloco do manifesto
 * e para a evidência, e o teste fixa a lista conhecida para qualquer mudança aparecer.
 */
export function ibgeCodesOutsideCheckDigit(rows: ReadonlyArray<Pick<ConvertedRow, 'code'>>): string[] {
  return rows.filter((row) => !ibgeCheckDigitIsValid(row.code)).map((row) => row.code);
}

export function convertIbgeEstados(source: unknown): ConvertedRow[] {
  const items = asList(source, 'a fonte de UF');
  const seenSigla = new Set<string>();
  const seenId = new Set<number>();
  const rows = items.map((item, index): ConvertedRow => {
    const where = `UF ${index + 1}`;
    const state = asRecord(item, where);
    const { id, sigla } = state;
    if (typeof id !== 'number' || !Number.isInteger(id) || id < 10 || id > 99) fail(`${where}: id deve ter 2 dígitos.`);
    if (typeof sigla !== 'string' || !/^[A-Z]{2}$/u.test(sigla)) fail(`${where}: sigla deve ter 2 letras maiúsculas.`);
    if (seenSigla.has(sigla as string) || seenId.has(id as number)) fail(`${where}: UF repetida (${String(sigla)}/${String(id)}).`);
    seenSigla.add(sigla as string);
    seenId.add(id as number);
    const region = asRecord(state.regiao, `${where}: regiao`);
    return {
      code: sigla as string,
      description: cleanName(state.nome, where),
      validFrom: IBGE_SOURCES.uf.validFrom,
      validTo: '',
      attributes: canonicalFiscalAttributes({ codigo_ibge: id as number, regiao: cleanName(region.nome, `${where}: regiao`) }),
      parentCode: '',
    };
  });
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) /* FIX-O2: ponto de código, igual em qualquer idioma */);
}

type UfNode = { sigla: string; id: number };

function ufOf(node: unknown): UfNode | null {
  if (typeof node !== 'object' || node === null) return null;
  const { sigla, id } = node as { sigla?: unknown; id?: unknown };
  return typeof sigla === 'string' && typeof id === 'number' ? { sigla, id } : null;
}

/** A UF do município vem da microrregião; se ela é nula (acontece na fonte), da região imediata. */
function ufOfMunicipio(municipio: Record<string, unknown>, where: string): UfNode {
  const micro = municipio.microrregiao as { mesorregiao?: { UF?: unknown } } | null | undefined;
  const immediate = municipio['regiao-imediata'] as { 'regiao-intermediaria'?: { UF?: unknown } } | null | undefined;
  const found = [ufOf(micro?.mesorregiao?.UF), ufOf(immediate?.['regiao-intermediaria']?.UF)].filter((node): node is UfNode => node !== null);
  if (found.length === 0) fail(`${where}: sem UF na microrregião nem na região imediata.`);
  const first = found[0]!;
  if (found.some((node) => node.sigla !== first.sigla || node.id !== first.id)) fail(`${where}: UF divergente entre microrregião e região imediata.`);
  return first;
}

export function convertIbgeMunicipios(source: unknown, ufs: readonly ConvertedRow[]): ConvertedRow[] {
  const items = asList(source, 'a fonte de municípios');
  const ufTable = new Map(ufs.map((row) => [row.code, (JSON.parse(row.attributes) as { codigo_ibge: number }).codigo_ibge]));
  const seen = new Set<string>();
  const rows = items.map((item, index): ConvertedRow => {
    const municipio = asRecord(item, `município ${index + 1}`);
    const code = String(municipio.id);
    const where = `município ${code}`;
    if (typeof municipio.id !== 'number' || !/^\d{7}$/u.test(code)) fail(`${where}: o código deve ter 7 dígitos.`);
    // O dígito verificador NÃO recusa: 9 códigos oficiais do IBGE fogem do algoritmo e são mantidos como
    // publicados (ver ibgeCodesOutsideCheckDigit e a evidência F04/B3).
    if (seen.has(code)) fail(`${where}: código repetido.`);
    seen.add(code);
    const description = cleanName(municipio.nome, where);
    const uf = ufOfMunicipio(municipio, where);
    const ufIbge = ufTable.get(uf.sigla);
    if (ufIbge === undefined) fail(`${where}: a UF ${uf.sigla} não existe na tabela de UF.`);
    if (ufIbge !== uf.id) fail(`${where}: a UF ${uf.sigla} tem id ${uf.id} no município e ${String(ufIbge)} na tabela de UF.`);
    if (!code.startsWith(String(ufIbge))) fail(`${where}: o prefixo do código não é o código IBGE da UF ${uf.sigla} (${String(ufIbge)}).`);
    return {
      code,
      description,
      validFrom: IBGE_SOURCES.ibge_municipio.validFrom,
      validTo: '',
      attributes: canonicalFiscalAttributes({ uf: uf.sigla }),
      parentCode: uf.sigla,
    };
  });
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) /* FIX-O2: ponto de código, igual em qualquer idioma */);
}

const csvField = (value: string): string => (/[;"\n\r]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value);

/** CSV `;` com aspas RFC 4180 e fim de linha `\n`, como o importador espera. */
export function renderCsv(header: readonly string[], rows: ReadonlyArray<readonly string[]>): string {
  return `${[header, ...rows].map((record) => record.map(csvField).join(';')).join('\n')}\n`;
}

export function rowsToCsv(rows: readonly ConvertedRow[], columns: { attributes: boolean; parent: boolean }): string {
  const header = ['code', 'description', 'valid_from', 'valid_to', ...(columns.attributes ? ['attributes'] : []), ...(columns.parent ? ['parent_code'] : [])];
  return renderCsv(header, rows.map((row) => [row.code, row.description, row.validFrom, row.validTo, ...(columns.attributes ? [row.attributes] : []), ...(columns.parent ? [row.parentCode] : [])]));
}

/**
 * gzip sem data (mtime 0) e com o byte do sistema fixo em "Unix" (3): o mesmo CSV dá os mesmos bytes em
 * qualquer máquina, o que deixa o sha256 do manifesto reproduzível.
 */
export function gzipDeterministic(bytes: Uint8Array): Buffer {
  const packed = gzipSync(bytes, { level: 9 });
  packed.writeUInt32LE(0, 4);
  packed[9] = 3;
  return packed;
}

export type ManifestEntry = {
  tipo: SourceMeta['tipo'];
  arquivo: string;
  sha256: string;
  bytes: number;
  bytes_descompactado: number;
  linhas: number;
  codigos_distintos: number;
  source: string;
  source_version: string;
  vigencia: string;
  origem: SourceMeta['origem'];
  conversao: string;
  detalhes: SourceMeta['detalhes'];
};

/** Bloco do `manifesto.json` (formato /2) de uma tabela, calculado do próprio arquivo gerado. */
export function buildManifestEntry(tipo: SourceMeta['tipo'], csvGz: Uint8Array, meta: SourceMeta): ManifestEntry {
  const text = gunzipSync(csvGz).toString('utf8');
  const lines = text.split('\n').filter((line) => line !== '').slice(1);
  return {
    tipo,
    arquivo: meta.arquivo,
    sha256: sha256Hex(csvGz),
    bytes: csvGz.length,
    bytes_descompactado: Buffer.byteLength(text, 'utf8'),
    linhas: lines.length,
    codigos_distintos: new Set(lines.map((line) => line.slice(0, line.indexOf(';')))).size,
    source: meta.source,
    source_version: meta.sourceVersion,
    vigencia: meta.vigencia,
    origem: meta.origem,
    conversao: meta.conversao,
    detalhes: meta.detalhes,
  };
}

/** Lê um original conferindo o sha256 e o tamanho declarados em IBGE_SOURCES: arquivo trocado não converte. */
export function readOriginal(path: string, origem: SourceMeta['origem']): Buffer {
  const bytes = readFileSync(path);
  if (sha256Hex(bytes) !== origem.sha256 || bytes.length !== origem.bytes) {
    throw new Error(`${origem.arquivo_original}: sha256 ou tamanho diferente do que a K1 baixou (${origem.sha256}).`);
  }
  return bytes;
}

type Arguments = { origem: string; saida: string; bloco: string };

function parseArguments(argv: readonly string[]): Arguments {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  return { origem: resolve(origem), saida: resolve(saida), bloco: resolve(bloco) };
}

export function main(argv: readonly string[]): void {
  const args = parseArguments(argv);
  const estados = JSON.parse(readOriginal(join(args.origem, 'uf', 'estados.json'), IBGE_SOURCES.uf.origem).toString('utf8')) as unknown;
  const municipios = JSON.parse(readOriginal(join(args.origem, 'ibge_municipio', 'municipios.json'), IBGE_SOURCES.ibge_municipio.origem).toString('utf8')) as unknown;
  const ufs = convertIbgeEstados(estados);
  const cities = convertIbgeMunicipios(municipios, ufs);
  const outsideCheckDigit = ibgeCodesOutsideCheckDigit(cities).join(',');
  if (outsideCheckDigit !== IBGE_SOURCES.ibge_municipio.detalhes.codigos_fora_do_algoritmo_do_dv) {
    throw new Error(`IBGE: os códigos fora do algoritmo do dígito verificador mudaram (${outsideCheckDigit}); revise IBGE_SOURCES e a evidência.`);
  }
  mkdirSync(args.saida, { recursive: true });
  const entries: ManifestEntry[] = [];
  const outputs: Array<{ meta: SourceMeta; csv: string }> = [
    { meta: IBGE_SOURCES.ibge_municipio, csv: rowsToCsv(cities, { attributes: true, parent: true }) },
    { meta: IBGE_SOURCES.uf, csv: rowsToCsv(ufs, { attributes: true, parent: false }) },
  ];
  for (const { meta, csv } of outputs) {
    const packed = gzipDeterministic(Buffer.from(csv, 'utf8'));
    writeFileSync(join(args.saida, meta.arquivo), packed);
    entries.push(buildManifestEntry(meta.tipo, packed, meta));
  }
  writeFileSync(args.bloco, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(entries.map((entry) => ({ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 })), null, 2));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
