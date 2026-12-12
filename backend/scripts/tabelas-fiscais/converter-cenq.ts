/**
 * F4 (tradutor, ONB-T13): conversor da tabela `cenq` (Código de Enquadramento Legal do IPI, campo O06 da NF-e).
 *
 * Fonte: MOC 7.0, Visão Geral, seção 8.9, "Tabela 8-6 - Código de Enquadramento Legal do IPI" (págs. 136 a 150 do PDF
 * oficial do Portal Nacional da NF-e, sha256 conferido antes). Sem rede. O PDF é lido com o pdf.js (via `unpdf`, a mesma
 * leitura do conversor de CST, `lerPaginasPdf`): as peças de texto de cada página são juntadas em linhas pela posição
 * vertical; cada linha que começa com 3 dígitos e o grupo ("Imunidade", "Suspensão", "Isenção", "Redução" ou "Outros")
 * abre um código, e as linhas seguintes (a descrição que quebra) entram na descrição até o próximo código. A tabela acaba
 * na seção 8.10. Cabeçalho e rodapé das páginas ficam de fora.
 *
 * Conferências (se uma falhar, a conversão para): 3 dígitos; sem código repetido; grupo coerente com a faixa do código
 * (0xx Imunidade, 1xx Suspensão, 3xx Isenção, 6xx Redução, 999 Outros); contagem por grupo igual à do original
 * (7, 65, 51, 8 e 1 = 132 códigos).
 *
 * Saída: `cenq.csv.gz` com `attributes` = {"grupo": …} (o grupo é o que a regra O06-10, rejeição 388, cruza com o CST do
 * IPI); sem `parent_code`. Vigência: o MOC não traz data por código → valid_from = 2020-11-01 (capa "Versão 7.00 –
 * Novembro de 2020", a mesma data do conversor de CST), sem fim.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-cenq.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: cenq/<pdf do MOC>, como em referencia/tabelas-fiscais/originais)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalFiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.import.js';
import { CENQ_GROUP_OF_PREFIX } from '../../shared/src/ipi-cenq.js';
import { lerPaginasPdf } from './converter-cst.js';
import { buildManifestEntry, gzipDeterministic, readOriginal, rowsToCsv } from './converter-ibge.js';

import type { CenqGroup } from '../../shared/src/ipi-cenq.js';
import type { PecaPdf } from './converter-cst.js';
import type { ConvertedRow, SourceMeta } from './converter-ibge.js';

export const CENQ_SOURCES = {
  cenq: {
    tipo: 'cenq',
    arquivo: 'cenq.csv.gz',
    validFrom: '2020-11-01',
    source: 'Portal Nacional da NF-e (ENCAT/Receita Federal) — MOC 7.0, Visão Geral, seção 8.9, Tabela 8-6 - Código de Enquadramento Legal do IPI (cEnq)',
    sourceVersion: 'MOC 7.0 Visão Geral, "Versão 7.00 – Novembro de 2020", págs. 136 a 150, 132 códigos, capturado em 2026-12-10',
    vigencia: 'O MOC não traz vigência por código: valid_from = 2020-11-01 (versão 7.00 do MOC, novembro de 2020), sem fim',
    conversao: 'Uma linha por código da Tabela 8-6 (págs. 136 a 150 do PDF, lidas pelo pdf.js): code = Cód (3 dígitos); description = Descrição Enquadramento Legal do IPI '
      + '(linhas quebradas juntadas, espaços repetidos tirados); attributes = {grupo} (Imunidade, Suspensão, Isenção, Redução ou Outros: o Grupo CST da tabela, '
      + 'conferido contra a faixa do código); sem parent_code. Regra de uso: MOC 7.0 Anexo I, O06-10 (rejeição 388): CST 02/52 → 301-399; 04/54 → 001-099; 05/55 → 101-199.',
    origem: {
      url: 'https://www.nfe.fazenda.gov.br/portal/exibirArquivo.aspx?conteudo=LrBx7WT9PuA=',
      arquivo_original: 'moc__Manual_de_Orientação_ao_Contribuinte_-_MOC_-_versão_7.0_-_NF-e_e_NFC-e.pdf',
      baixado_em: '2026-12-10',
      sha256: 'f664dcf94b77cabb32311620d85a7eb02cdf86adb2d4632ce178af2572dd2ad1',
      bytes: 4304647,
    },
    detalhes: { secao: '8.9', tabela: '8-6', paginas_pdf: '136-150', codigos_na_fonte: 132, imunidade: 7, suspensao: 65, isencao: 51, reducao: 8, outros: 1, ordem: 'code crescente' },
  },
} as const satisfies Record<'cenq', SourceMeta>;

/** Contagem por grupo no original (pdftotext e pdf.js concordam): outro número = o PDF ou a leitura mudou. */
export const CENQ_EXPECTED_COUNTS: Readonly<Record<CenqGroup, number>> = { Imunidade: 7, Suspensão: 65, Isenção: 51, Redução: 8, Outros: 1 };

const FIRST_PAGE = 136;
const LAST_PAGE = 150;
const MAX_DESCRIPTION = 1000;
const ENTRY = /^(\d{3})\s+(Imunidade|Suspensão|Isenção|Redução|Outros)\s+(.+)$/u;
const PAGE_NOISE = [/^Nota Fiscal Eletrônica$/u, /^MOC 7\.0 [-–] Visão Geral$/u, /^Página \d+ \/ \d+$/u, /^Cód\s*Grupo\s*CST/u];
const Y_TOLERANCE = 3;

function fail(message: string): never {
  throw new Error(`cEnq: ${message}`);
}

/** Peças de uma página → linhas de texto (de cima para baixo; peças da mesma altura juntadas da esquerda para a direita). */
export function linesOfPage(pieces: readonly PecaPdf[]): string[] {
  const rows: Array<{ y: number; pieces: PecaPdf[] }> = [];
  for (const piece of [...pieces].sort((a, b) => b[2] - a[2] || a[1] - b[1])) {
    const row = rows.find((candidate) => Math.abs(candidate.y - piece[2]) <= Y_TOLERANCE);
    if (row) row.pieces.push(piece);
    else rows.push({ y: piece[2], pieces: [piece] });
  }
  return rows.map((row) => row.pieces.sort((a, b) => a[1] - b[1]).map((piece) => piece[0]).join(' ').normalize('NFC').replace(/\s+/gu, ' ').trim())
    .filter((line) => line !== '');
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Linhas das páginas 136 a 150 → códigos ordenados (grupo em `attributes`). */
export function convertCenq(lines: readonly string[]): ConvertedRow[] {
  const start = lines.findIndex((line) => /^Tabela 8-6 [-–] Código de Enquadramento Legal do IPI$/u.test(line));
  if (start < 0) fail('o PDF não tem a "Tabela 8-6 - Código de Enquadramento Legal do IPI".');
  const entries: Array<{ code: string; group: CenqGroup; parts: string[] }> = [];
  for (const line of lines.slice(start + 1)) {
    if (/^8\.10\.?\s/u.test(line)) break;
    if (PAGE_NOISE.some((pattern) => pattern.test(line))) continue;
    const match = ENTRY.exec(line);
    if (match) {
      entries.push({ code: match[1]!, group: match[2]! as CenqGroup, parts: [match[3]!] });
      continue;
    }
    const current = entries.at(-1);
    if (!current) fail(`texto antes do primeiro código: ${line.slice(0, 60)}`);
    current.parts.push(line);
  }
  const seen = new Set<string>();
  const counts: Record<CenqGroup, number> = { Imunidade: 0, Suspensão: 0, Isenção: 0, Redução: 0, Outros: 0 };
  const rows = entries.map(({ code, group, parts }) => {
    if (seen.has(code)) fail(`código ${code} repetido.`);
    seen.add(code);
    const expected = code === '999' ? 'Outros' : CENQ_GROUP_OF_PREFIX[code[0]!];
    if (expected !== group) fail(`código ${code} no grupo ${group}, fora da faixa do grupo ${expected ?? 'nenhum'}.`);
    counts[group] += 1;
    const description = parts.join(' ').replace(/\s+/gu, ' ').trim();
    if (description.length === 0 || description.length > MAX_DESCRIPTION || hasControlCharacter(description)) fail(`código ${code}: descrição vazia, longa demais ou com caractere de controle.`);
    return { code, description, validFrom: CENQ_SOURCES.cenq.validFrom, validTo: '', attributes: canonicalFiscalAttributes({ grupo: group }), parentCode: '' };
  });
  for (const [group, expected] of Object.entries(CENQ_EXPECTED_COUNTS) as Array<[CenqGroup, number]>) {
    if (counts[group] !== expected) fail(`o grupo ${group} tem ${counts[group]} códigos; o original tem ${expected}.`);
  }
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/** O PDF inteiro (bytes conferidos) → linhas das páginas da Tabela 8-6. */
export async function cenqLinesFromPdf(bytes: Uint8Array): Promise<string[]> {
  const pages = await lerPaginasPdf(bytes);
  if (pages.length < LAST_PAGE) fail(`o PDF tem ${pages.length} páginas; a Tabela 8-6 vai até a ${LAST_PAGE}.`);
  return pages.slice(FIRST_PAGE - 1, LAST_PAGE).flatMap(linesOfPage);
}

export async function main(argv: readonly string[]): Promise<void> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  const meta = CENQ_SOURCES.cenq;
  const bytes = readOriginal(join(resolve(origem), 'cenq', meta.origem.arquivo_original), meta.origem);
  const rows = convertCenq(await cenqLinesFromPdf(bytes));
  const packed = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: true, parent: false }), 'utf8'));
  mkdirSync(resolve(saida), { recursive: true });
  writeFileSync(join(resolve(saida), meta.arquivo), packed);
  const entry = buildManifestEntry(meta.tipo, packed, meta);
  writeFileSync(resolve(bloco), `${JSON.stringify([entry], null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify([{ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 }], null, 2)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
