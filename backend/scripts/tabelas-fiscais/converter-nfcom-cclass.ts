/**
 * F4-M5 (REQ-F4-112): conversor da tabela `nfcom_cclass` (classificação do item da NFCom, campo 94 do MOC NFCom 1.00a
 * Anexo I — "Tabela de Classificação de Item da NFCom (validar por RV)").
 *
 * Fonte: Informe Técnico NFCom 2025.001 v1.01 ("Atualização tabela cClass", Portal da NFCom/SVRS), baixado pela K2
 * (`evidencias/F04/K2/fontes/nfcom-informe-tecnico-2025-001-cclass-v1-01`, sha256 conferido antes). Sem rede. O PDF é lido
 * com o pdf.js (`lerPaginasPdf`, a mesma leitura dos conversores de CST e de cEnq): as peças de texto de cada página viram
 * linhas pela posição vertical (`linesOfPage`); a tabela começa em "Novos itens para a tabela cClass:" e acaba no rodapé
 * "Página 4 / 4". Linha "NNN descrição" abre um grupo (3 dígitos); "NNNNNNN descrição" é um código; um código sozinho na
 * linha (a descrição quebrou em volta dele, caso do 0600402) junta a linha de antes e a de depois.
 *
 * ESCOPO: o Informe traz SÓ os códigos novos e a descrição alterada do 0600402. A tabela-base de cClass ("disponível no
 * portal nacional da NFCom", MOC NFCom 1.00a Visão Geral, item 7.7) não tem arquivo para baixar no portal (conferido em
 * 11/12/2026: a página de documentos da NFCom só lista o Informe): fica a pendência PEND-58 e o DZ23 recusa, na emissão,
 * cClass que não está na tabela carregada (nunca aceita código sem fonte).
 *
 * Conferências (se uma falhar, a conversão para): 7 dígitos; prefixo de 3 dígitos = grupo aberto antes; sem código
 * repetido; nenhuma linha de texto solta (sem código); contagem igual à do original (8).
 *
 * Saída: `nfcom_cclass.csv.gz` com `attributes` = {grupo, grupo_descricao, deduz_do_total} (códigos que começam por 5
 * deduzem do total — MOC NFCom 1.00a Visão Geral, item 7.7); sem `parent_code`. Vigência: data de implantação em produção
 * da versão 1.01 no histórico do Informe ("Até 13/10/2025") → valid_from = 2025-10-13, sem fim.
 *
 *   npx tsx scripts/tabelas-fiscais/converter-nfcom-cclass.ts --origem <pasta> --saida <pasta> --bloco <arquivo.json>
 *   (<pasta> de origem: nfcom-cclass/<pdf do Informe>, como em referencia/tabelas-fiscais/originais)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalFiscalAttributes } from '../../api/src/fiscal-reference/fiscal-reference.import.js';
import { linesOfPage } from './converter-cenq.js';
import { lerPaginasPdf } from './converter-cst.js';
import { buildManifestEntry, gzipDeterministic, readOriginal, rowsToCsv } from './converter-ibge.js';

import type { ConvertedRow, SourceMeta } from './converter-ibge.js';

export const NFCOM_CCLASS_SOURCES = {
  nfcom_cclass: {
    tipo: 'nfcom_cclass',
    arquivo: 'nfcom_cclass.csv.gz',
    validFrom: '2025-10-13',
    source: 'Portal da NFCom (SVRS/ENCAT) — Informe Técnico NFCom 2025.001 v1.01, "Atualização tabela cClass" (classificação do item da NFCom, MOC NFCom 1.00a Anexo I, campo 94)',
    sourceVersion: 'IT NFCom 2025.001 v1.01 (outubro de 2025), pág. 4, 8 códigos (7 novos + descrição alterada do 0600402), capturado em 2026-12-10',
    vigencia: 'Implantação em produção da versão 1.01 no histórico do Informe ("Até 13/10/2025"): valid_from = 2025-10-13, sem fim [A CONFIRMAR a leitura da coluna]',
    conversao: 'Uma linha por código da pág. 4 do PDF (lida pelo pdf.js): code = cClass (7 dígitos); description = descrição (linhas quebradas juntadas); attributes = '
      + '{grupo (3 dígitos), grupo_descricao, deduz_do_total (código começando por 5, MOC NFCom Visão Geral 7.7)}; sem parent_code. Tabela PARCIAL: '
      + 'a tabela-base de cClass não tem arquivo oficial para baixar (PEND-58).',
    origem: {
      url: 'https://dfe-portal.svrs.rs.gov.br/NFCOM/Documentos (download_arquivo_estatico NFCOM 16 "NFCom_Informe_Tecnico_2025_001_Atualizaçao Tabela cClass_v1.01.pdf")',
      arquivo_original: 'it-nfcom-2025-001-cclass-v1.01.pdf',
      baixado_em: '2026-12-10',
      sha256: 'a19bcb8259a15cb3afb1240d3efcf9f679a98978a81b91f8bc0f863742fd5572',
      bytes: 903992,
    },
    detalhes: { pagina_pdf: 4, codigos_na_fonte: 8, novos: 7, descricao_alterada: '0600402', tabela_parcial: true, ordem: 'code crescente' },
  },
} as const satisfies Record<'nfcom_cclass', SourceMeta>;

/** Códigos no original (8): outro número = o PDF ou a leitura mudou. */
export const NFCOM_CCLASS_EXPECTED = 8;

const START = /^Novos itens para a tabela cClass:?$/u;
const END = /^Página \d+ \/ \d+$/u;
const GROUP = /^(\d{3})\s+(.+)$/u;
const ENTRY = /^(\d{7})\s+(.+)$/u;
const BARE = /^(\d{7})$/u;
const MAX_DESCRIPTION = 300;

function fail(message: string): never {
  throw new Error(`cClass NFCom: ${message}`);
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Linhas da página do Informe → códigos ordenados. `expected` = contagem do original (padrão: 8). */
export function convertNfcomCclass(lines: readonly string[], options: { expected?: number } = {}): ConvertedRow[] {
  const start = lines.findIndex((line) => START.test(line));
  if (start < 0) fail('o PDF não tem "Novos itens para a tabela cClass:".');
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (END.test(line)) break;
    body.push(line);
  }
  let group: { code: string; description: string } | null = null;
  const entries: Array<{ code: string; description: string; group: { code: string; description: string } }> = [];
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index]!;
    const entry = ENTRY.exec(line);
    if (entry) {
      if (!group) fail(`código ${entry[1]} antes de qualquer grupo.`);
      entries.push({ code: entry[1]!, description: entry[2]!, group });
      continue;
    }
    const bare = BARE.exec(body[index + 1] ?? '');
    if (bare && !GROUP.test(line)) {
      // Descrição quebrada em volta do código: linha antes + linha depois.
      if (!group) fail(`código ${bare[1]} antes de qualquer grupo.`);
      const after = body[index + 2];
      if (after === undefined || ENTRY.test(after) || BARE.test(after) || GROUP.test(after)) fail(`código ${bare[1]} sem o fim da descrição.`);
      entries.push({ code: bare[1]!, description: `${line} ${after}`, group });
      index += 2;
      continue;
    }
    const opened = GROUP.exec(line);
    if (opened) {
      group = { code: opened[1]!, description: opened[2]!.trim() };
      continue;
    }
    fail(`linha sem código: "${line.slice(0, 60)}".`);
  }
  const seen = new Set<string>();
  const rows = entries.map(({ code, description, group: of }) => {
    if (seen.has(code)) fail(`código ${code} repetido.`);
    seen.add(code);
    if (!code.startsWith(of.code)) fail(`código ${code} fora do grupo ${of.code}.`);
    const text = description.replace(/\s+/gu, ' ').trim();
    if (text.length === 0 || text.length > MAX_DESCRIPTION || hasControlCharacter(text)) fail(`código ${code}: descrição vazia, longa demais ou com caractere de controle.`);
    return {
      code, description: text, validFrom: NFCOM_CCLASS_SOURCES.nfcom_cclass.validFrom, validTo: '', parentCode: '',
      attributes: canonicalFiscalAttributes({ grupo: of.code, grupo_descricao: of.description, deduz_do_total: code.startsWith('5') }),
    };
  });
  const expected = options.expected ?? NFCOM_CCLASS_EXPECTED;
  if (rows.length !== expected) fail(`a leitura deu ${rows.length} códigos; o original tem ${expected}.`);
  return rows.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
}

/** O PDF inteiro (bytes conferidos) → linhas de todas as páginas. */
export async function nfcomCclassLinesFromPdf(bytes: Uint8Array): Promise<string[]> {
  return (await lerPaginasPdf(bytes)).flatMap(linesOfPage);
}

export async function main(argv: readonly string[]): Promise<void> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) values.set(argv[index] ?? '', argv[index + 1] ?? '');
  const origem = values.get('--origem');
  const saida = values.get('--saida');
  const bloco = values.get('--bloco');
  if (!origem || !saida || !bloco) throw new Error('Uso: --origem <pasta dos originais> --saida <pasta dos .csv.gz> --bloco <manifesto-bloco.json>');
  const meta = NFCOM_CCLASS_SOURCES.nfcom_cclass;
  const bytes = readOriginal(join(resolve(origem), 'nfcom-cclass', meta.origem.arquivo_original), meta.origem);
  const rows = convertNfcomCclass(await nfcomCclassLinesFromPdf(bytes));
  const packed = gzipDeterministic(Buffer.from(rowsToCsv(rows, { attributes: true, parent: false }), 'utf8'));
  mkdirSync(resolve(saida), { recursive: true });
  writeFileSync(join(resolve(saida), meta.arquivo), packed);
  const entry = buildManifestEntry(meta.tipo, packed, meta);
  writeFileSync(resolve(bloco), `${JSON.stringify([entry], null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify([{ tipo: entry.tipo, linhas: entry.linhas, sha256: entry.sha256 }], null, 2)}\n`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
