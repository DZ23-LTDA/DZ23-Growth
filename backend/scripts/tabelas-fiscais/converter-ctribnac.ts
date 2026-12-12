/**
 * F4 (tradutor, ONB-T10): conversor da tabela `ctribnac` (código de tributação nacional do ISSQN — Lista de Serviços
 * Nacional, aba LISTA.SERV.NAC. do Anexo B da NFS-e Nacional).
 *
 * Fonte: planilha oficial do Portal Nacional da NFS-e baixada pela K1 (sha256 conferido antes). Sem rede. Forma do código
 * pelo XSD da DPS v1.02 (TSCodTribNac): 6 dígitos = item (2) e subitem (2) da LC 116 + desdobro nacional (2). A planilha
 * traz o código como número (sem o zero à esquerda, ex.: 10701) e, em colunas próprias, item, subitem e desdobro: o código
 * é montado das três colunas com 2 dígitos cada e CONFERIDO contra a coluna do código (se não bater, a conversão para).
 * Linhas de grupo (item ou subitem, desdobro 0, sem código) não são códigos e ficam de fora.
 *
 * `parent_code` = item da LC 116 (4 dígitos) quando ele existe na tabela `lc116` versionada; o subitem 99.01 ("serviços
 * sem a incidência de ISSQN e ICMS") não é item da LC 116 e fica sem pai.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-ctribnac.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: ctribnac/anexo-b-…xlsx, como em referencia/tabelas-fiscais/originais; a LC 116 é lida de --saida)
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';

import { abaPorNome, lerXlsx } from './b2-xlsx.js';
import { buildManifestEntry, gzipDeterministic, readOriginal, rowsToCsv } from './converter-ibge.js';

import type { LinhaXlsx } from './b2-xlsx.js';
import type { ConvertedRow, SourceMeta } from './converter-ibge.js';

export const CTRIBNAC_SOURCES = {
  ctribnac: {
    tipo: 'ctribnac',
    arquivo: 'ctribnac.csv.gz',
    validFrom: '2026-01-22',
    source: 'Portal Nacional da NFS-e (CGNFS-e/Receita Federal) — Anexo B, Lista de Serviços Nacional (código de tributação nacional do ISSQN, cTribNac)',
    sourceVersion: 'Anexo B NBS 2.0 / Lista de Serviços Nacional v1.01 (22/01/2026), aba LISTA.SERV.NAC., 338 códigos, capturado em 2026-12-10',
    vigencia: 'A planilha não traz vigência por linha: valid_from = 2026-01-22 (data de publicação da v1.01 no Portal Nacional da NFS-e), sem fim',
    conversao: 'Uma linha por código da aba LISTA.SERV.NAC. (linhas com a coluna do código preenchida). code = ITEM, SUBITEM e DESDOBRO NACIONAL com 2 dígitos cada (XSD DPS v1.02, TSCodTribNac), conferido contra a coluna CÓDIGO DE TRIBUTAÇÃO NACIONAL; description = DESCRIÇÃO sem espaços repetidos; parent_code = item da LC 116 (4 dígitos) quando existe na tabela lc116; sem attributes.',
    origem: {
      url: 'https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica/documentacao-atual/anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx',
      arquivo_original: 'anexo-b-nbs2-lista-servico-nacional-snnfse-v1.01-20260122.xlsx',
      baixado_em: '2026-12-10',
      sha256: 'e74b0be8ad204e458932efb1716225a3fb5703a84e5475ce5c4c6789d1c61b1a',
      bytes: 85008,
    },
    detalhes: { aba: 'LISTA.SERV.NAC.', codigos_na_fonte: 338, sem_pai_na_lc116: '990101', ordem: 'code crescente' },
  },
} as const satisfies Record<'ctribnac', SourceMeta>;

const ABA = 'LISTA.SERV.NAC.';
const MAX_DESCRIPTION = 1000;

function fail(message: string): never {
  throw new Error(`cTribNac: ${message}`);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const twoDigits = (value: string | undefined, where: string, what: string): string => {
  const text = (value ?? '').trim();
  if (!/^\d{1,2}$/u.test(text)) fail(`${where}: ${what} deve ter 1 ou 2 dígitos.`);
  return text.padStart(2, '0');
};

/** Linhas da aba LISTA.SERV.NAC. → códigos de 6 dígitos, ordenados; `lc116` = itens da LC 116 (4 dígitos) para o pai. */
export function convertCtribnac(sheet: readonly LinhaXlsx[], lc116: ReadonlySet<string>): ConvertedRow[] {
  const headerAt = sheet.findIndex((line) => (line.celulas.A ?? '').trim() === 'CÓDIGO DE TRIBUTAÇÃO NACIONAL' && (line.celulas.D ?? '').trim() === 'DESDOBRO NACIONAL');
  if (headerAt < 0) fail('a planilha não tem o cabeçalho CÓDIGO DE TRIBUTAÇÃO NACIONAL / ITEM / SUBITEM / DESDOBRO NACIONAL / DESCRIÇÃO.');
  const seen = new Set<string>();
  const rows: ConvertedRow[] = [];
  for (const line of sheet.slice(headerAt + 1)) {
    const where = `linha ${line.numero}`;
    const cells = line.celulas;
    const raw = (cells.A ?? '').trim();
    const desdobro = (cells.D ?? '').trim();
    if (raw === '') {
      if (desdobro !== '' && Number(desdobro) !== 0) fail(`${where}: desdobro ${desdobro} sem o código de tributação nacional.`);
      continue;
    }
    const code = `${twoDigits(cells.B, where, 'o item')}${twoDigits(cells.C, where, 'o subitem')}${twoDigits(cells.D, where, 'o desdobro')}`;
    if (code.endsWith('00')) fail(`${where}: código ${raw} com desdobro 00 (linha de grupo não é código).`);
    if (!/^\d{1,6}$/u.test(raw) || Number(raw) !== Number(code)) fail(`${where}: o código ${raw} não bate com item, subitem e desdobro (${code}).`);
    if (seen.has(code)) fail(`${where}: código ${code} repetido.`);
    seen.add(code);
    const description = (cells.E ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
    if (description.length === 0 || description.length > MAX_DESCRIPTION || hasControlCharacter(description)) {
      fail(`${where}: descrição vazia, com mais de ${MAX_DESCRIPTION} caracteres ou com caractere de controle.`);
    }
    const parent = code.slice(0, 4);
    rows.push({ code, description, validFrom: CTRIBNAC_SOURCES.ctribnac.validFrom, validTo: '', attributes: '', parentCode: lc116.has(parent) ? parent : '' });
  }
  if (rows.length === 0) fail('a planilha não tem nenhum código.');
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/** Itens da LC 116 da tabela versionada (`lc116.csv.gz`), para o `parent_code`. */
export function lc116CodesFrom(csvGz: Uint8Array): Set<string> {
  const lines = gunzipSync(csvGz).toString('utf8').split('\n').slice(1).filter((line) => line !== '');
  return new Set(lines.map((line) => line.slice(0, line.indexOf(';'))));
}

export function main(argv: readonly string[]): void {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  const meta = CTRIBNAC_SOURCES.ctribnac;
  const bytes = readOriginal(join(resolve(origem), 'ctribnac', meta.origem.arquivo_original), meta.origem);
  const lc116 = lc116CodesFrom(readFileSync(join(resolve(saida), 'lc116.csv.gz')));
  const rows = convertCtribnac(abaPorNome(lerXlsx(bytes), ABA).linhas, lc116);
  const packed = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: false, parent: true }), 'utf8'));
  mkdirSync(resolve(saida), { recursive: true });
  writeFileSync(join(resolve(saida), meta.arquivo), packed);
  const entry = buildManifestEntry(meta.tipo, packed, meta);
  writeFileSync(resolve(bloco), `${JSON.stringify([entry], null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify([{ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 }], null, 2)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
