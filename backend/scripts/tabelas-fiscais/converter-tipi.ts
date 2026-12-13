/**
 * F4-B5: conversor da TIPI (Tabela de Incidência do Imposto sobre Produtos Industrializados) para o CSV
 * `tipi.csv.gz` do importador de tabelas fiscais (manifesto `dz23-tabelas-fiscais/2`).
 *
 * O original é o PDF da Receita Federal baixado pela K1 (nada de rede aqui). O PDF não tem estrutura de
 * tabela; a leitura usa a POSIÇÃO de cada texto na página: coluna NCM (x ≈ 74), descrição (x ≥ 110) e
 * alíquota (x ≥ 500). A alíquota fica na ÚLTIMA linha da célula, então pertence à linha de NCM mais
 * próxima acima dela. Linhas "Ex nn" (exceções) têm alíquota própria e nunca entram na do NCM.
 *
 * Regras de honestidade (Plano §18.12, brief da onda 2):
 *  - NCM de 8 dígitos sem alíquota, com mais de uma, com texto que não é alíquota, repetido ou que não
 *    existe na tabela NCM vigente NÃO entra no CSV: vira "erro de conversão" listado (nada é corrigido,
 *    aproximado ou inventado);
 *  - "NT" (não tributado) = `nt: true` e sem `aliquota_ppm` (o importador não aceita null em atributos);
 *  - percentual → ppm só por `percentToPpm` (sem perda);
 *  - a TIPI consolidada não traz vigência por NCM: `valid_from` é a data do último ato incorporado.
 *
 * Uso (de `backend/`):
 *   npx tsx scripts/tabelas-fiscais/converter-tipi.ts --pdf <tipi.pdf> --ncm data/tabelas-fiscais/ncm.csv.gz
 *       --saida data/tabelas-fiscais --relatorio <pasta de evidência> [--valid-from 2026-09-22] [--estrito]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';

import { getDocumentProxy } from 'unpdf';

import { canonicalFiscalAttributes, parseFiscalReferenceCsvTable } from '../../api/src/fiscal-reference/fiscal-reference.import.js';
import { percentToPpm } from '../../shared/src/fiscal-math.js';

/** Um pedaço de texto da página, com a posição do canto inferior esquerdo (origem PDF: y cresce para cima). */
export type TipiItem = { x: number; y: number; width: number; text: string };
export type TipiPage = { page: number; items: TipiItem[] };

export type TipiEntry = {
  /** NCM de 8 dígitos, sem pontuação. */
  code: string;
  /** Posição › desdobramentos › subitem, como publicado (sem os travessões de nível). */
  description: string;
  nt: boolean;
  aliquotaPpm: number | null;
  /** A alíquota como publicada: "NT", "0", "3,25"… */
  aliquotaText: string;
  /** Quantas linhas "Ex nn" a TIPI traz para este NCM (as exceções não são carregadas). */
  exceptions: number;
  page: number;
};

export type TipiIssueKind =
  | 'ALIQUOTA_AUSENTE'
  | 'ALIQUOTA_DUPLICADA'
  | 'ALIQUOTA_INVALIDA'
  | 'ALIQUOTA_EM_TITULO'
  | 'CODIGO_DUPLICADO'
  | 'FORA_DA_NCM'
  | 'TEXTO_FORA_DA_COLUNA'
  | 'CONTINUACAO_SEM_LINHA'
  | 'EXCECAO_SEM_NCM';

export type TipiIssue = { kind: TipiIssueKind; page: number; code?: string; detail: string };

export type TipiParseStats = {
  pagesWithTable: number;
  tableLines: number;
  headingRows: number;
  leafRows: number;
  exceptionRows: number;
  shortenedDescriptions: number;
  subtitles: number;
  tableEnds: number;
};

export type TipiParseResult = { entries: TipiEntry[]; issues: TipiIssue[]; stats: TipiParseStats };

export const TIPI_CSV_HEADER = ['code', 'description', 'valid_from', 'valid_to', 'attributes'] as const;
/** Data do último ato incorporado ao PDF (ADE RFB nº 5, de 22/09/2026): a TIPI consolidada não traz vigência por NCM. */
export const TIPI_VALID_FROM = '2026-09-22';
export const TIPI_PDF_SHA256 = '262234fb5e2ca561fa99b02f749b0dccfa0522484fcfce8d646c0eed02fae5c3';

const NCM_COLUMN = { from: 60, to: 110 };
const ALIQUOTA_FROM = 500;
const LINE_TOLERANCE = 3;
const MAX_DESCRIPTION = 1000;
const CODE = /^(\d{2}\.\d{2}|\d{4}\.\d{1,2}(\.\d{1,2})?)$/u;
const ALIQUOTA = /^(NT|\d{1,3}(,\d{1,4})?)$/u;
const EXCECAO = /^Ex\s*\d+/u;
const TITLE = /^(Seção|Capítulo)\s/u;
const NOTE = /^Notas?\b/u;
const RULER = /^_{4,}/u;
/** Títulos de Seção/Capítulo são centralizados (x ≈ 220–300); continuação de descrição começa em x ≈ 131–154. */
const CENTERED_FROM = 200;
const SUBTITLE = /^[IVXL]+\.-\s/u;
const HEADER_TEXTS = new Set(['NCM', 'DESCRIÇÃO', 'ALÍQUOTA', '(%)']);

type OpenRow = {
  kind: 'code' | 'ex';
  digits: string;
  page: number;
  description: string[];
  aliquotas: string[];
};

const normalizeSpace = (text: string): string => text.replace(/\s+/gu, ' ').trim();
const stripLevelDashes = (text: string): string => text.replace(/^(?:[-–—]+\s*)+/u, '');

/** Junta os pedaços de uma linha na ordem da coluna; coloca espaço onde o PDF deixou folga sem espaço. */
function joinItems(items: readonly TipiItem[]): string {
  let text = '';
  let previous: TipiItem | undefined;
  for (const current of items) {
    if (previous && current.x - (previous.x + previous.width) > 1.2 && !text.endsWith(' ') && !current.text.startsWith(' ')) text += ' ';
    text += current.text;
    previous = current;
  }
  return normalizeSpace(text);
}

function clusterLines(items: readonly TipiItem[]): TipiItem[][] {
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const lines: TipiItem[][] = [];
  let anchor = Number.NaN;
  for (const current of sorted) {
    const line = lines[lines.length - 1];
    if (line && Math.abs(anchor - current.y) <= LINE_TOLERANCE) {
      line.push(current);
    } else {
      lines.push([current]);
      anchor = current.y;
    }
  }
  return lines.map((line) => line.sort((a, b) => a.x - b.x));
}

function shorten(parts: string[]): { text: string; shortened: boolean } {
  let list = parts;
  let text = list.join(' › ');
  if (text.length <= MAX_DESCRIPTION) return { text, shortened: false };
  while (list.length > 1 && text.length > MAX_DESCRIPTION) {
    list = list.slice(1);
    text = list.join(' › ');
  }
  return { text: text.length > MAX_DESCRIPTION ? `${text.slice(0, MAX_DESCRIPTION - 1)}…` : text, shortened: true };
}

export function parseTipiPages(pages: readonly TipiPage[]): TipiParseResult {
  const issues: TipiIssue[] = [];
  const stats: TipiParseStats = { pagesWithTable: 0, tableLines: 0, headingRows: 0, leafRows: 0, exceptionRows: 0, shortenedDescriptions: 0, subtitles: 0, tableEnds: 0 };
  const candidates: TipiEntry[] = [];
  const headings = new Map<string, string>();
  let open: OpenRow | null = null;
  let lastLeaf: { entry: TipiEntry | null } | null = null;

  const finalize = (): void => {
    const row = open;
    open = null;
    if (!row) return;
    const text = stripLevelDashes(normalizeSpace(row.description.join(' ')));
    if (row.kind === 'ex') {
      stats.exceptionRows += 1;
      if (lastLeaf === null) issues.push({ kind: 'EXCECAO_SEM_NCM', page: row.page, detail: `linha Ex sem NCM de 8 dígitos antes: ${text.slice(0, 60)}` });
      else if (lastLeaf.entry) lastLeaf.entry.exceptions += 1;
      return;
    }
    if (row.digits.length < 8) {
      stats.headingRows += 1;
      headings.set(row.digits, text);
      lastLeaf = null;
      if (row.aliquotas.length > 0) {
        issues.push({ kind: 'ALIQUOTA_EM_TITULO', page: row.page, code: row.digits, detail: `alíquota ${row.aliquotas.join(' / ')} numa linha de posição/subposição` });
      }
      return;
    }
    stats.leafRows += 1;
    lastLeaf = { entry: null };
    const code = row.digits;
    if (row.aliquotas.length === 0) {
      issues.push({ kind: 'ALIQUOTA_AUSENTE', page: row.page, code, detail: 'nenhuma alíquota na linha do NCM' });
      return;
    }
    if (row.aliquotas.length > 1) {
      issues.push({ kind: 'ALIQUOTA_DUPLICADA', page: row.page, code, detail: `mais de uma alíquota na linha: ${row.aliquotas.join(' / ')}` });
      return;
    }
    const aliquotaText = row.aliquotas[0]!;
    let aliquotaPpm: number | null = null;
    if (!ALIQUOTA.test(aliquotaText)) {
      issues.push({ kind: 'ALIQUOTA_INVALIDA', page: row.page, code, detail: `texto na coluna da alíquota: ${JSON.stringify(aliquotaText.slice(0, 20))}` });
      return;
    }
    if (aliquotaText !== 'NT') {
      try {
        aliquotaPpm = percentToPpm(aliquotaText);
      } catch {
        issues.push({ kind: 'ALIQUOTA_INVALIDA', page: row.page, code, detail: `alíquota ${JSON.stringify(aliquotaText)} não cabe em ppm sem perda` });
        return;
      }
    }
    const chain = [4, 5, 6, 7].map((length) => headings.get(code.slice(0, length))).filter((part): part is string => part !== undefined && part !== '');
    const { text: description, shortened } = shorten([...chain, ...(text === '' ? [] : [text])]);
    if (shortened) stats.shortenedDescriptions += 1;
    const entry: TipiEntry = {
      code,
      description: description === '' ? `NCM ${code}` : description,
      nt: aliquotaText === 'NT',
      aliquotaPpm,
      aliquotaText,
      exceptions: 0,
      page: row.page,
    };
    candidates.push(entry);
    lastLeaf.entry = entry;
  };

  let closed = true;
  let skippingTitle = false;
  for (const { page, items } of pages) {
    const lines = clusterLines(items.filter((entry) => entry.text.trim() !== '' && entry.y > 0));
    const isHeaderLine = (line: readonly TipiItem[]): boolean => line.every((entry) => HEADER_TEXTS.has(entry.text.trim()));
    // A tabela abre num cabeçalho "NCM | DESCRIÇÃO | ALÍQUOTA (%)" e só fecha num título centralizado de Seção/Capítulo, em
    // "Nota(s)." ou na régua "____". A página pode ter mais de um cabeçalho (fim de um capítulo, notas do seguinte e o
    // cabeçalho de novo) e pode não ter nenhum (a tabela continua da página anterior, que não repetiu o cabeçalho).
    let countedPage = false;
    for (const line of lines) {
      if (isHeaderLine(line)) {
        closed = false;
        continue;
      }
      if (closed) continue;
      if (!countedPage) {
        countedPage = true;
        stats.pagesWithTable += 1;
      }
      stats.tableLines += 1;
      const codeItems = line.filter((entry) => entry.x >= NCM_COLUMN.from && entry.x < NCM_COLUMN.to);
      const descItems = line.filter((entry) => entry.x >= NCM_COLUMN.to && entry.x < ALIQUOTA_FROM);
      const aliquotaItems = line.filter((entry) => entry.x >= ALIQUOTA_FROM);
      const strayItems = line.filter((entry) => entry.x < NCM_COLUMN.from);
      const codeText = codeItems.map((entry) => entry.text).join('').trim();
      const descText = joinItems(descItems);
      // Fim da tabela no meio da página: título centralizado de Seção/Capítulo, "Nota(s)." na margem ou traço de separação.
      const centeredTitle = codeItems.length === 0 && descItems.length > 0 && descItems[0]!.x >= CENTERED_FROM && TITLE.test(descText);
      const noteTitle = strayItems.some((entry) => NOTE.test(entry.text.trim()));
      if (centeredTitle || noteTitle || (codeItems.length === 0 && RULER.test(descText))) {
        finalize();
        closed = true;
        stats.tableEnds += 1;
        continue;
      }
      for (const stray of strayItems) issues.push({ kind: 'TEXTO_FORA_DA_COLUNA', page, detail: `texto fora das colunas (x=${stray.x.toFixed(0)}): ${JSON.stringify(stray.text.slice(0, 40))}` });
      if (codeItems.length > 0 && !CODE.test(codeText)) {
        issues.push({ kind: 'TEXTO_FORA_DA_COLUNA', page, detail: `texto na coluna do NCM que não é código: ${JSON.stringify(codeText.slice(0, 40))}` });
      }
      const startsCode = codeItems.length > 0 && CODE.test(codeText);
      if (!startsCode && codeItems.length === 0 && SUBTITLE.test(descText)) {
        // Título de subcapítulo ("II.- ÁCIDOS …", pode ter várias linhas): fecha a linha de cima e some até o próximo código.
        finalize();
        skippingTitle = true;
        stats.subtitles += 1;
        continue;
      }
      if (skippingTitle && !startsCode) continue;
      if (startsCode) skippingTitle = false;
      if (startsCode) {
        finalize();
        open = { kind: 'code', digits: codeText.replace(/\./gu, ''), page, description: [], aliquotas: [] };
      } else if (EXCECAO.test(descText)) {
        finalize();
        open = { kind: 'ex', digits: '', page, description: [], aliquotas: [] };
      } else if (open === null) {
        if (descItems.length > 0 || aliquotaItems.length > 0) {
          issues.push({ kind: 'CONTINUACAO_SEM_LINHA', page, detail: `texto sem linha de NCM aberta: ${JSON.stringify((descText || aliquotaItems.map((entry) => entry.text).join(' ')).slice(0, 60))}` });
        }
        continue;
      }
      const current = open as OpenRow;
      if (descText !== '') current.description.push(descText);
      for (const entry of aliquotaItems) {
        const text = entry.text.trim();
        if (text !== '') current.aliquotas.push(text);
      }
    }
  }
  finalize();

  const counts = new Map<string, number>();
  for (const entry of candidates) counts.set(entry.code, (counts.get(entry.code) ?? 0) + 1);
  const entries: TipiEntry[] = [];
  const reported = new Set<string>();
  for (const entry of candidates) {
    if ((counts.get(entry.code) ?? 0) > 1) {
      if (!reported.has(entry.code)) {
        reported.add(entry.code);
        issues.push({ kind: 'CODIGO_DUPLICADO', page: entry.page, code: entry.code, detail: `NCM aparece ${counts.get(entry.code)} vezes na TIPI` });
      }
    } else {
      entries.push(entry);
    }
  }
  return { entries, issues, stats };
}

/** Separa o que existe na tabela NCM vigente do que não existe; o que não existe é erro de conversão listado. */
export function rejectNcmOutsideTable(entries: readonly TipiEntry[], ncmCodes: ReadonlySet<string>): { kept: TipiEntry[]; issues: TipiIssue[] } {
  const kept: TipiEntry[] = [];
  const issues: TipiIssue[] = [];
  for (const entry of entries) {
    if (ncmCodes.has(entry.code)) kept.push(entry);
    else issues.push({ kind: 'FORA_DA_NCM', page: entry.page, code: entry.code, detail: `NCM ${entry.code} (alíquota ${entry.aliquotaText}) não consta da tabela NCM vigente` });
  }
  return { kept, issues };
}

const csvField = (value: string): string => (/[;"\n\r]/u.test(value) ? `"${value.replace(/"/gu, '""')}"` : value);

/** CSV `;` (LF, cabeçalho na 1.ª linha), ordenado por código: o mesmo conteúdo sempre dá os mesmos bytes. */
export function buildTipiCsv(entries: readonly TipiEntry[], validFrom: string): string {
  const lines = [TIPI_CSV_HEADER.join(';')];
  for (const entry of [...entries].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))) {
    const attributes = canonicalFiscalAttributes({
      ...(entry.aliquotaPpm === null ? {} : { aliquota_ppm: entry.aliquotaPpm }),
      excecoes: entry.exceptions,
      nt: entry.nt,
    });
    lines.push([entry.code, entry.description, validFrom, '', attributes].map(csvField).join(';'));
  }
  return `${lines.join('\n')}\n`;
}

/** gzip nível 9 com o cabeçalho fixo (MTIME 0, XFL 0, SO "desconhecido"): sem data e igual em qualquer máquina. */
export function gzipDeterministic(text: string): Buffer {
  const bytes = gzipSync(Buffer.from(text, 'utf8'), { level: 9 });
  bytes.writeUInt32LE(0, 4);
  bytes[8] = 0;
  bytes[9] = 255;
  return bytes;
}

export async function extractTipiPages(pdf: Uint8Array): Promise<TipiPage[]> {
  const document = await getDocumentProxy(new Uint8Array(pdf));
  const pages: TipiPage[] = [];
  for (let number = 1; number <= document.numPages; number += 1) {
    const content = await (await document.getPage(number)).getTextContent();
    const items: TipiItem[] = [];
    for (const raw of content.items) {
      if (!('str' in raw) || !('transform' in raw)) continue;
      items.push({ x: raw.transform[4] as number, y: raw.transform[5] as number, width: raw.width, text: raw.str });
    }
    pages.push({ page: number, items });
  }
  return pages;
}

export type TipiConversionOptions = {
  pdfPath: string;
  ncmPath: string;
  validFrom?: string;
  /** Confere o sha256 do PDF (padrão: o que a K1 baixou). */
  expectedPdfSha256?: string;
};

export type TipiConversion = {
  pdfSha256: string;
  pages: number;
  parse: TipiParseResult;
  kept: TipiEntry[];
  issues: TipiIssue[];
  ncmNotInTipi: string[];
  csv: string;
  gz: Buffer;
  validFrom: string;
};

function ncmCodesFrom(path: string): Set<string> {
  const table = parseFiscalReferenceCsvTable(gunzipSync(readFileSync(path)).toString('utf8'), 'ncm.csv.gz', { allowOptionalColumns: true });
  return new Set(table.rows.map((fields) => fields[0]!));
}

export async function convertTipi(options: TipiConversionOptions): Promise<TipiConversion> {
  const validFrom = options.validFrom ?? TIPI_VALID_FROM;
  const pdf = readFileSync(options.pdfPath);
  const pdfSha256 = createHash('sha256').update(pdf).digest('hex');
  if (pdfSha256 !== (options.expectedPdfSha256 ?? TIPI_PDF_SHA256)) {
    throw new Error(`TIPI_PDF_SHA256_DIFERENTE: o PDF lido (${pdfSha256}) não é o baixado pela K1 (${options.expectedPdfSha256 ?? TIPI_PDF_SHA256}).`);
  }
  const pages = await extractTipiPages(pdf);
  const parse = parseTipiPages(pages);
  const ncmCodes = ncmCodesFrom(options.ncmPath);
  const split = rejectNcmOutsideTable(parse.entries, ncmCodes);
  const inTipi = new Set(parse.entries.map((entry) => entry.code));
  const csv = buildTipiCsv(split.kept, validFrom);
  return {
    pdfSha256,
    pages: pages.length,
    parse,
    kept: split.kept,
    issues: [...parse.issues, ...split.issues],
    ncmNotInTipi: [...ncmCodes].filter((code) => !inTipi.has(code)).sort(),
    csv,
    gz: gzipDeterministic(csv),
    validFrom,
  };
}

function argumentsOf(argv: readonly string[]): Map<string, string | true> {
  const parsed = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]!;
    if (!name.startsWith('--')) throw new Error(`Argumento desconhecido: ${name.slice(0, 40)}`);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) {
      parsed.set(name, next);
      index += 1;
    } else {
      parsed.set(name, true);
    }
  }
  return parsed;
}

async function main(): Promise<void> {
  const args = argumentsOf(process.argv.slice(2));
  const text = (name: string): string => {
    const value = args.get(name);
    if (typeof value !== 'string') throw new Error(`Falta ${name} <valor>.`);
    return resolve(value);
  };
  const outDir = text('--saida');
  const result = await convertTipi({
    pdfPath: text('--pdf'),
    ncmPath: text('--ncm'),
    ...(typeof args.get('--valid-from') === 'string' ? { validFrom: args.get('--valid-from') as string } : {}),
  });
  mkdirSync(outDir, { recursive: true });
  if (args.has('--estrito') && result.issues.length > 0) {
    console.error(JSON.stringify({ ok: false, code: 'TIPI_ERROS_DE_CONVERSAO', erros: result.issues.length }));
    process.exitCode = 1;
    return;
  }
  writeFileSync(join(outDir, 'tipi.csv.gz'), result.gz);
  const report = typeof args.get('--relatorio') === 'string' ? resolve(args.get('--relatorio') as string) : null;
  const summary = {
    ok: true,
    pdfSha256: result.pdfSha256,
    paginas: result.pages,
    validFrom: result.validFrom,
    linhasCsv: result.kept.length,
    errosDeConversao: result.issues.length,
    errosPorTipo: Object.fromEntries([...new Set(result.issues.map((issue) => issue.kind))].map((kind) => [kind, result.issues.filter((issue) => issue.kind === kind).length])),
    ncmNaTabelaSemTipi: result.ncmNotInTipi.length,
    estatisticas: result.parse.stats,
    csvSha256: createHash('sha256').update(result.csv).digest('hex'),
    gzSha256: createHash('sha256').update(result.gz).digest('hex'),
    gzBytes: result.gz.length,
    csvBytes: Buffer.byteLength(result.csv),
  };
  if (report) {
    mkdirSync(report, { recursive: true });
    writeFileSync(join(report, 'erros-de-conversao.json'), `${JSON.stringify(result.issues, null, 2)}\n`);
    writeFileSync(join(report, 'ncm-sem-tipi.txt'), `${result.ncmNotInTipi.join('\n')}\n`);
    writeFileSync(join(report, 'tipi-extraida.tsv'), `${['codigo', 'pagina', 'aliquota_publicada', 'aliquota_ppm', 'nt', 'excecoes'].join('\t')}\n${result.kept.map((entry) => [entry.code, entry.page, entry.aliquotaText, entry.aliquotaPpm ?? '', entry.nt, entry.exceptions].join('\t')).join('\n')}\n`);
    writeFileSync(join(report, 'conversao-resumo.json'), `${JSON.stringify(summary, null, 2)}\n`);
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href && fileURLToPath(import.meta.url).endsWith('converter-tipi.ts')) {
  main().catch((error: unknown) => {
    console.error(JSON.stringify({ ok: false, message: error instanceof Error ? error.message.slice(0, 300) : 'erro' }));
    process.exitCode = 1;
  });
}
