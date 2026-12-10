/**
 * F4-B3: conversor da tabela `lc116` (itens da lista de serviços da Lei Complementar nº 116/2003).
 *
 * Fonte: "Tabela de Códigos de Item da Lista de Serviços" do Portal Nacional da NF-e (planilha oficial
 * baixada pela K1). Sem rede. O código vai sem pontuação (a forma do tipo é 4 dígitos; `01.07` vira
 * `0107` e a máscara oficial continua aceita na entrada). A correlação com NBS NÃO entra em
 * `attributes`: o Anexo VIII da NFS-e (item × NBS × indOp × cClassTrib) tem item com até 75 NBS, acima
 * do limite de 20 por lista do importador, e é o assunto da B4.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-lc116.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: lc116/lista-servicos-lc116.xlsx, como em referencia/tabelas-fiscais/originais)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseXlsx } from '../../api/src/imports/parsers/xlsx.js';
import { buildManifestEntry, gzipDeterministic, readOriginal, rowsToCsv } from './converter-ibge.js';

import type { ConvertedRow, SourceMeta } from './converter-ibge.js';

export const LC116_SOURCES = {
  lc116: {
    tipo: 'lc116',
    arquivo: 'lc116.csv.gz',
    validFrom: '2003-07-31',
    source: 'Portal Nacional da NF-e (Receita Federal) — Tabela de Códigos de Item da Lista de Serviços, segundo a Lei Complementar nº 116/2003',
    sourceVersion: 'Tabela de Códigos de Item da Lista de Serviços do Portal NF-e, 200 itens, capturada em 2026-12-10',
    vigencia: 'A tabela não traz data por item: valid_from = 2003-07-31 (data da LC 116) para todos, sem fim. Itens incluídos ou redigidos depois por lei complementar (LC 157/2016, 175/2020, 183/2021) não têm data própria aqui: ver a evidência F04/B3',
    conversao: 'Uma linha por item NN.NN da planilha (1ª aba, depois do cabeçalho cListServ/Descrição). code = NNNN (sem ponto); description = texto da planilha, sem espaços das pontas nem espaço não separável. Sem attributes (a correlação com NBS é da B4).',
    origem: {
      url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=ZCj/PlYFSRQ=',
      arquivo_original: 'lista-servicos-lc116.xlsx',
      baixado_em: '2026-12-10',
      sha256: '152ff24ac7d1dd4854a25591c33b93e109ecee5dc159f4bf5fa85f27a7567a14',
      bytes: 24122,
    },
    detalhes: { itens_na_fonte: 200, ordem: 'code crescente' },
  },
} as const satisfies Record<'lc116', SourceMeta>;

type SheetLine = { rowNumber: number; cells: readonly string[] };

const MAX_DESCRIPTION = 1000;

function fail(message: string): never {
  throw new Error(`LC 116: ${message}`);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Linhas da planilha (a partir da 1ª aba) → itens da lista, ordenados por código. */
export function convertLc116(sheet: readonly SheetLine[]): ConvertedRow[] {
  const headerAt = sheet.findIndex((line) => line.cells[0]?.trim() === 'cListServ' && line.cells[1]?.trim() === 'Descrição');
  if (headerAt < 0) fail('a planilha não tem o cabeçalho cListServ / Descrição.');
  const seen = new Set<string>();
  const rows = sheet.slice(headerAt + 1).map((line): ConvertedRow => {
    const where = `linha ${line.rowNumber}`;
    const match = /^(\d{2})\.(\d{2})$/u.exec((line.cells[0] ?? '').trim());
    if (match === null) fail(`${where}: o código deve ter a forma NN.NN.`);
    const code = `${match![1]}${match![2]}`;
    if (seen.has(code)) fail(`${where}: item ${code} repetido.`);
    seen.add(code);
    const description = (line.cells[1] ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();
    if (description.length === 0 || description.length > MAX_DESCRIPTION || hasControlCharacter(description)) {
      fail(`${where}: descrição vazia, com mais de ${MAX_DESCRIPTION} caracteres ou com caractere de controle.`);
    }
    return { code, description, validFrom: LC116_SOURCES.lc116.validFrom, validTo: '', attributes: '', parentCode: '' };
  });
  if (rows.length === 0) fail('a planilha não tem nenhum item.');
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) /* FIX-O2: ponto de código, igual em qualquer idioma */);
}

export function main(argv: readonly string[]): void {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  const meta = LC116_SOURCES.lc116;
  const bytes = readOriginal(join(resolve(origem), 'lc116', meta.origem.arquivo_original), meta.origem);
  const rows = convertLc116(parseXlsx(bytes).rows);
  const packed = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: false, parent: false }), 'utf8'));
  mkdirSync(resolve(saida), { recursive: true });
  writeFileSync(join(resolve(saida), meta.arquivo), packed);
  const entry = buildManifestEntry(meta.tipo, packed, meta);
  writeFileSync(resolve(bloco), `${JSON.stringify([entry], null, 2)}\n`, 'utf8');
  console.log(JSON.stringify([{ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 }], null, 2));
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
