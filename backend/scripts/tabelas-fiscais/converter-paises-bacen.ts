/**
 * F4 (tradutor, ONB-T16): conversor da tabela `pais_bacen` (código de país do Banco Central, cPais da NF-e).
 *
 * Fonte: "Tabela de Países - Relacionada à NT 2018.003. v1.01 (atualizada em 12/04/2019)", planilha ODS do Portal Nacional
 * da NF-e (aba Documentos > Diversos; MOC 7.0 Visão Geral, seção 8.3), sha256 conferido antes. Sem rede. O ODS é um zip com
 * `content.xml`; a aba lida é a PRIMEIRA (`cPais_2`, título "Tabela de País usada na NF-e – NT 2018.003", a v1.01); a
 * segunda (`cPais`) é a lista anterior, sem as mudanças de nome da v1.01, e fica de fora. Colunas: cPais, Nome País,
 * SITUAÇÃO, Data Início, Data Fim.
 *
 * Decisões (todas conferidas; se uma falhar, a conversão para):
 *   - code = cPais com 4 dígitos (a planilha guarda como número: 132 → 0132). DV módulo 11 (MOC 7.0 Visão Geral, 8.3): a lista
 *     de exceções do MOC (1504, 1508, 3595, 4525, 4985, 6781, 7370) está DESATUALIZADA frente à tabela v1.01 — 13 códigos dela
 *     fogem do algoritmo (CODES_OUTSIDE_CHECK_DIGIT; os 6 do MOC que estão na tabela e 7 incluídos/alterados depois). O conversor
 *     confere que são exatamente esses 13 (outro conjunto = o arquivo ou a leitura mudou) e o DZ23 valida o código pela TABELA;
 *   - valid_from = Data Início; valid_to = o dia SEGUINTE à Data Fim (a Data Fim é o último dia de uso; nas tabelas do DZ23 o
 *     fim é exclusivo), vazio sem Data Fim;
 *   - mesmo código duas vezes com "APENAS ALTERAÇÃO DE NOME" (1988, 4499, 7544): uma linha só, com o nome NOVO (a 2.ª linha
 *     da planilha) e o anterior em attributes.nome_anterior;
 *   - attributes = {situacao} quando a planilha traz (INCLUÍDO, EXCLUÍDO, ALTERADO, CORRIGIDO, APENAS ALTERAÇÃO DE NOME).
 *
 *   npx tsx scripts/tabelas-fiscais/converter-paises-bacen.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: paises-bacen/<ods>, como em referencia/tabelas-fiscais/originais)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalFiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.import.js';
import { lerEntradasDoZip } from './b2-xlsx.js';
import { buildManifestEntry, gzipDeterministic, readOriginal, rowsToCsv } from './converter-ibge.js';

import type { ConvertedRow, SourceMeta } from './converter-ibge.js';

export const PAISES_BACEN_SOURCES = {
  pais_bacen: {
    tipo: 'pais_bacen',
    arquivo: 'pais_bacen.csv.gz',
    validFrom: '2006-01-01',
    source: 'Portal Nacional da NF-e — Tabela de Países (código do Banco Central, cPais) relacionada à NT 2018.003 v1.01, aba Documentos > Diversos (MOC 7.0 Visão Geral, seção 8.3)',
    sourceVersion: 'Tabela de Países NT 2018.003 v1.01 (atualizada em 12/04/2019), aba cPais_2, 261 códigos, capturada em 2026-12-11',
    vigencia: 'Data Início e Data Fim de cada país, como publicadas (valid_to = dia seguinte à Data Fim: o fim é exclusivo no DZ23)',
    conversao: 'Uma linha por código da aba cPais_2 (a v1.01; a aba cPais é a lista anterior e fica de fora): code = cPais com 4 dígitos (DV módulo 11 conferido; '
      + 'os 7 códigos fora do algoritmo são os listados no MOC 7.0, seção 8.3); description = Nome País; valid_from = Data Início; valid_to = Data Fim + 1 dia; '
      + 'attributes = {situacao} quando a planilha traz e {nome_anterior} nos 3 códigos com "APENAS ALTERAÇÃO DE NOME" (fica o nome novo).',
    origem: {
      url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=PfPDd6dW200=',
      arquivo_original: 'tabela-paises-nt2018003-v1.01.ods',
      baixado_em: '2026-12-11',
      sha256: '76386b536812e13baf5f09f49c057e78650be387a96c576377c3998f39358a9f',
      bytes: 34190,
    },
    detalhes: { aba: 'cPais_2', linhas_na_aba: 264, codigos: 261, renomeados: '1988, 4499, 7544',
      fora_do_dv_modulo_11: '0153, 0200, 0420, 1504, 1508, 3595, 3599, 4525, 4885, 4985, 5780, 7370, 7600', ordem: 'code crescente' },
  },
} as const satisfies Record<'pais_bacen', SourceMeta>;

const SHEET = 'cPais_2';
/** Códigos da v1.01 fora do DV módulo 11 (o MOC lista só 7, dos quais 6 estão na tabela). */
export const CODES_OUTSIDE_CHECK_DIGIT: readonly string[] = Object.freeze(['0153', '0200', '0420', '1504', '1508', '3595', '3599', '4525', '4885', '4985', '5780', '7370', '7600']);

/** DV módulo 11, pesos 2 a 9 da direita para a esquerda; resto 0 ou 1 → 0 (MOC 7.0 Visão Geral, 8.3). */
function checkDigit(first3: string): string {
  let sum = 0;
  for (let index = 0; index < 3; index += 1) sum += Number(first3[2 - index]) * (index + 2);
  const digit = 11 - (sum % 11);
  return digit >= 10 ? '0' : String(digit);
}
const MAX_NAME = 200;

function fail(message: string): never {
  throw new Error(`Países BACEN: ${message}`);
}

function unescapeXml(text: string): string {
  return text.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/giu, (entity, name: string) => {
    const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
    if (named[name.toLowerCase()] !== undefined) return named[name.toLowerCase()]!;
    const code = name.toLowerCase().startsWith('#x') ? Number.parseInt(name.slice(2), 16) : Number.parseInt(name.slice(1), 10);
    return Number.isFinite(code) ? String.fromCodePoint(code) : entity;
  });
}

/**
 * Texto de uma célula: os nós de texto entre as tags (o `split` não junta pedaços de tag como um "apaga <...>" faria),
 * `<text:s/>` vira espaço e as entidades são decodificadas por último. Sobrou `<` ou `>` no texto final (entidade ou tag
 * malformada) → arquivo corrompido ou adulterado: para (nome de país não tem marcação).
 */
function cellText(inner: string, where: string): string {
  const text = unescapeXml(inner.split(/<text:s\/>/u).map((part) => part.split(/<[^>]*>/u).join('')).join(' '))
    .normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (/[<>]/u.test(text)) fail(`${where}: célula com marcação no texto.`);
  return text;
}

/** Linhas (5 primeiras colunas) de uma aba do `content.xml` do ODS; células repetidas expandidas até 5. */
export function odsSheetRows(contentXml: string, sheet: string): string[][] {
  const start = contentXml.indexOf(`<table:table table:name="${sheet}"`);
  if (start < 0) fail(`a planilha não tem a aba ${sheet}.`);
  const end = contentXml.indexOf('</table:table>', start);
  const table = contentXml.slice(start, end);
  const rows: string[][] = [];
  for (const row of table.matchAll(/<table:table-row[^>]*?(?:\/>|>([\s\S]*?)<\/table:table-row>)/gu)) {
    const values: string[] = [];
    for (const cell of (row[1] ?? '').matchAll(/<table:(?:covered-)?table-cell([^>]*?)(?:\/>|>([\s\S]*?)<\/table:(?:covered-)?table-cell>)/gu)) {
      const attributes = cell[1] ?? '';
      const repeat = Math.min(Number(/table:number-columns-repeated="(\d+)"/u.exec(attributes)?.[1] ?? '1'), 5);
      const date = /office:date-value="([^"]+)"/u.exec(attributes)?.[1];
      const number = /office:value="([^"]+)"/u.exec(attributes)?.[1];
      const text = cellText(cell[2] ?? '', `linha ${rows.length + 1}, coluna ${values.length + 1}`);
      for (let index = 0; index < repeat && values.length < 5; index += 1) values.push(date ?? number ?? text);
    }
    rows.push(values);
  }
  return rows;
}

const isoOf = (value: string, where: string): string => {
  const iso = /^\d{4}-\d{2}-\d{2}/u.exec(value)?.[0];
  if (iso) return iso;
  const br = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(value);
  if (br) return `${br[3]}-${br[2]}-${br[1]}`;
  return fail(`${where}: data fora do formato (${value}).`);
};

const nextDay = (iso: string): string => new Date(Date.parse(`${iso}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** Linhas da aba cPais_2 → códigos ordenados. */
export function convertPaisesBacen(rows: readonly string[][]): ConvertedRow[] {
  const header = rows.findIndex((row) => row[0] === 'cPais');
  if (header < 0 || rows[header]![1] !== 'Nome País' || rows[header]![3] !== 'Data Início' || rows[header]![4] !== 'Data Fim') {
    fail('a aba não tem o cabeçalho cPais / Nome País / SITUAÇÃO / Data Início / Data Fim.');
  }
  const byCode = new Map<string, { name: string; situation: string; validFrom: string; validTo: string; previous: string | null }>();
  const outsideCheckDigit: string[] = [];
  for (const [offset, row] of rows.slice(header + 1).entries()) {
    const raw = (row[0] ?? '').trim();
    if (raw === '') continue;
    const where = `linha ${header + offset + 2}`;
    if (!/^\d{1,4}$/u.test(raw)) fail(`${where}: código ${raw} fora do formato.`);
    const code = raw.padStart(4, '0');
    const name = (row[1] ?? '').trim();
    if (name === '' || name.length > MAX_NAME) fail(`${where}: nome vazio ou longo demais.`);
    const situation = (row[2] ?? '').trim();
    const validFrom = isoOf((row[3] ?? '').trim(), where);
    const end = (row[4] ?? '').trim();
    const validTo = end === '' ? '' : nextDay(isoOf(end, where));
    const existing = byCode.get(code);
    if (existing) {
      if (situation !== 'APENAS ALTERAÇÃO DE NOME' || existing.situation !== situation || existing.validFrom !== validFrom || existing.validTo !== validTo) {
        fail(`${where}: código ${code} repetido sem ser só a troca de nome.`);
      }
      byCode.set(code, { ...existing, name, previous: existing.name });
      continue;
    }
    if (checkDigit(code.slice(0, 3)) !== code[3]) outsideCheckDigit.push(code);
    byCode.set(code, { name, situation, validFrom, validTo, previous: null });
  }
  if (outsideCheckDigit.sort().join(',') !== [...CODES_OUTSIDE_CHECK_DIGIT].sort().join(',')) {
    fail(`códigos fora do dígito verificador diferentes dos conhecidos (${outsideCheckDigit.join(', ')}): o arquivo ou a leitura mudou.`);
  }
  if (!byCode.has('1058') || byCode.get('1058')!.name !== 'BRASIL') fail('o Brasil (1058) não está na tabela.');
  return [...byCode.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([code, entry]) => {
    const attributes: Record<string, string> = {};
    if (entry.situation !== '') attributes.situacao = entry.situation;
    if (entry.previous !== null) attributes.nome_anterior = entry.previous;
    return { code, description: entry.name, validFrom: entry.validFrom, validTo: entry.validTo,
      attributes: Object.keys(attributes).length > 0 ? canonicalFiscalAttributes(attributes) : '', parentCode: '' };
  });
}

/** Bytes do ODS (conferidos) → linhas da aba cPais_2. */
export function paisesBacenRowsFromOds(bytes: Buffer): string[][] {
  const content = lerEntradasDoZip(bytes).get('content.xml');
  if (!content) fail('o arquivo não é uma planilha ODS (sem content.xml).');
  return odsSheetRows(content().toString('utf8'), SHEET);
}

export function main(argv: readonly string[]): void {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  const meta = PAISES_BACEN_SOURCES.pais_bacen;
  const bytes = readOriginal(join(resolve(origem), 'paises-bacen', meta.origem.arquivo_original), meta.origem);
  const rows = convertPaisesBacen(paisesBacenRowsFromOds(bytes));
  const packed = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: true, parent: false }), 'utf8'));
  mkdirSync(resolve(saida), { recursive: true });
  writeFileSync(join(resolve(saida), meta.arquivo), packed);
  const entry = buildManifestEntry(meta.tipo, packed, meta);
  writeFileSync(resolve(bloco), `${JSON.stringify([entry], null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify([{ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 }], null, 2)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
