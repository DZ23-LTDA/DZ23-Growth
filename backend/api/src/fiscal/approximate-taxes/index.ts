/**
 * Tributos aproximados ao consumidor (Lei 12.741/2012; Decreto 8.264/2014, art. 2º: federal, estadual e municipal em separado).
 *
 * As alíquotas vêm de uma tabela que a dona do sistema obtém com quem a publica e põe na pasta `FISCAL_TRIBUTOS_APROXIMADOS_DIR` (fora do
 * repositório: a licença da tabela do IBPT não deixa redistribuir). Um arquivo por versão, com a UF no nome: `GO-26.2.D.csv`. Colunas, separadas
 * por ponto e vírgula: `codigo; ex; tipo; nacionalfederal; importadosfederal; estadual; municipal; vigenciainicio; vigenciafim; versao; fonte`
 * (`tipo` 0 = NCM, 1 = NBS; alíquota em %; data dd/mm/aaaa). Outras colunas são ignoradas.
 *
 * Nunca inventa: sem tabela da UF vigente no dia da emissão, ou com um item sem linha nela, a nota sai sem o valor.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { percentToPpm, taxOf } from '../../../../shared/src/fiscal-math.js';

import type { Dz23ApproximateTaxes, Dz23FiscalDocument } from '../providers/translation/dz23-document.js';

interface Rates { nationalPpm: number; importedPpm: number; statePpm: number; cityPpm: number; validFrom: string; validTo: string; source: string }
/** `<UF>|<tipo>|<código>` → as linhas de cada versão. */
export type ApproximateTaxTable = ReadonlyMap<string, readonly Rates[]>;

const COLUMNS = ['codigo', 'ex', 'tipo', 'nacionalfederal', 'importadosfederal', 'estadual', 'municipal', 'vigenciainicio', 'vigenciafim', 'versao', 'fonte'] as const;
const KINDS: Readonly<Record<string, { kind: 'ncm' | 'nbs'; digits: number }>> = { 0: { kind: 'ncm', digits: 8 }, 1: { kind: 'nbs', digits: 9 } };
/** Origem da mercadoria estrangeira (tabela A do CST: 1, 2, 6 e 7). */
const IMPORTED_ORIGINS: ReadonlySet<number | null> = new Set([1, 2, 6, 7]);

function isoDate(text: string): string {
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/u.exec(text);
  const iso = match ? `${match[3]}-${match[2]}-${match[1]}` : '';
  if (!match || Number.isNaN(Date.parse(iso)) || new Date(iso).toISOString().slice(0, 10) !== iso) throw new Error(`data fora do formato dd/mm/aaaa: ${text}`);
  return iso;
}

/** Lê um arquivo da tabela. Coluna que falta, alíquota ou data fora do formato, ou duas alíquotas para o mesmo código no mesmo dia recusam o arquivo inteiro. */
export function readApproximateTaxFile(uf: string, text: string): Map<string, Rates[]> {
  const [header = '', ...lines] = text.replace(/^(?:\uFEFF|\u00EF\u00BB\u00BF)/u, '').split(/\r?\n/u).filter((line) => line.trim() !== '');
  const names = header.split(';').map((name) => name.trim().toLowerCase());
  const at = Object.fromEntries(COLUMNS.map((name) => [name, names.indexOf(name)])) as Record<(typeof COLUMNS)[number], number>;
  const absent = COLUMNS.filter((name) => at[name] < 0);
  if (absent.length > 0) throw new Error(`faltam as colunas ${absent.join(', ')}`);
  const table = new Map<string, Rates[]>();
  for (const line of lines) {
    const cells = line.split(';').map((value) => value.trim());
    const cell = (name: (typeof COLUMNS)[number]) => cells[at[name]] ?? '';
    const kind = KINDS[cell('tipo')];
    // Linha de exceção da TIPI (ex) não vale para o código sem a exceção; a nota do DZ23 não leva exceção.
    if (!kind || cell('ex') !== '') continue;
    if (cell('versao') === '' || cell('fonte') === '') throw new Error('linha sem a versão ou a fonte');
    const rate = (name: (typeof COLUMNS)[number]) => percentToPpm(cell(name).replace(',', '.'));
    const key = `${uf}|${kind.kind}|${cell('codigo').padStart(kind.digits, '0')}`;
    const row: Rates = {
      nationalPpm: rate('nacionalfederal'), importedPpm: rate('importadosfederal'), statePpm: rate('estadual'), cityPpm: rate('municipal'),
      validFrom: isoDate(cell('vigenciainicio')), validTo: isoDate(cell('vigenciafim')), source: `${cell('fonte')} ${cell('versao')}`,
    };
    const rows = table.get(key) ?? [];
    const sameDay = rows.find((other) => other.validFrom <= row.validTo && row.validFrom <= other.validTo);
    if (sameDay && !isDeepStrictEqual({ ...sameDay, validFrom: '', validTo: '' }, { ...row, validFrom: '', validTo: '' })) {
      throw new Error(`duas alíquotas para o código ${cell('codigo')} no mesmo dia`);
    }
    table.set(key, [...rows, row]);
  }
  return table;
}

/** As tabelas da pasta. Sem pasta, ou com um arquivo que não se lê: sem aquela tabela (o servidor sobe e a nota sai sem o valor). */
export function loadApproximateTaxes(directory: string | undefined, onInvalid: (file: string, reason: string) => void = () => undefined): ApproximateTaxTable {
  const all = new Map<string, readonly Rates[]>();
  if (!directory) return all;
  let files: string[];
  try {
    files = readdirSync(directory).filter((file) => /^[A-Z]{2}-.+\.csv$/u.test(file)).sort();
  } catch {
    onInvalid(directory, 'pasta não encontrada');
    return all;
  }
  for (const file of files) {
    try {
      for (const [key, rows] of readApproximateTaxFile(file.slice(0, 2), readFileSync(join(directory, file), 'latin1'))) all.set(key, [...(all.get(key) ?? []), ...rows]);
    } catch (error) {
      onInvalid(file, error instanceof Error ? error.message : 'arquivo fora do formato');
    }
  }
  return all;
}

export interface ApproximateTaxQuestion {
  uf: string | null;
  /** Dia da emissão (AAAA-MM-DD). */
  issuedOn: string;
  model: string;
  purpose: string;
  crt: string;
  finalConsumer: boolean;
  items: ReadonlyArray<{ ncm: string | null; nbs: string | null; origin: number | null }>;
}

const isService = (model: string) => model === 'nfse' || model === 'nfse_nacional';
/** A nota que leva o valor: venda normal a consumidor final e toda NFS-e (o grupo é obrigatório na DPS). Ao MEI é facultativo (Decreto 8.264, art. 8º). */
const applies = ({ model, purpose, crt, finalConsumer }: ApproximateTaxQuestion) => purpose === 'normal' && crt !== '4'
  && (isService(model) || (finalConsumer && (model === 'nfe' || model === 'nfce')));

/** As alíquotas de cada item no dia; `null` = não há linha vigente para todos, ou as linhas são de versões diferentes. */
function ratesOf(table: ApproximateTaxTable, question: ApproximateTaxQuestion): Rates[] | null {
  const rates = question.items.map((item) => {
    const code = (isService(question.model) ? item.nbs : item.ncm)?.replace(/\D/gu, '') ?? '';
    const valid = (table.get(`${question.uf}|${isService(question.model) ? 'nbs' : 'ncm'}|${code}`) ?? [])
      .filter((row) => row.validFrom <= question.issuedOn && question.issuedOn <= row.validTo);
    return valid.sort((a, b) => (a.validFrom < b.validFrom ? 1 : -1))[0];
  });
  return rates.length > 0 && rates.every((row): row is Rates => row !== undefined && row.source === rates[0]?.source) ? rates : null;
}

/** Aviso da prévia quando a nota vai sair sem o valor e isso importa; `null` = nada a dizer. */
export function approximateTaxNotice(table: ApproximateTaxTable, question: ApproximateTaxQuestion): string | null {
  // Sem nenhuma tabela, a loja informa pelo painel (Decreto 8.264, art. 4º) e a prévia não repete o aviso a cada venda; na NFS-e a nota mostra 0,00%.
  if (!applies(question) || (table.size === 0 && !isService(question.model)) || ratesOf(table, question)) return null;
  return 'A nota sai sem o valor aproximado dos tributos (Lei 12.741/2012): falta a tabela vigente deste estado, ou um item não está nela. '
    + (isService(question.model) ? 'Na NFS-e, o emissor pode mostrar 0,00% no lugar. ' : '') + 'Peça a atualização da tabela, ou informe os tributos no painel da loja.';
}

/** Os valores aproximados do documento, item a item, sobre o preço de venda com o desconto; `null` = a nota sai sem eles. */
export function approximateTaxesOf(table: ApproximateTaxTable, doc: Dz23FiscalDocument, issuedOn: string): Dz23ApproximateTaxes | null {
  const question: ApproximateTaxQuestion = { uf: doc.estabelecimento.uf, issuedOn, model: doc.modelo, purpose: doc.finalidade, crt: doc.estabelecimento.crt,
    finalConsumer: doc.destinatario.consumidorFinal, items: doc.itens.map((item) => ({ ncm: item.ncm, nbs: item.nbs, origin: item.origem })) };
  const rates = applies(question) ? ratesOf(table, question) : null;
  if (!rates) return null;
  return {
    fonte: rates[0]!.source,
    itens: doc.itens.map((item, index) => {
      const row = rates[index]!;
      // R27: a CBS e o IBS cobrados por fora fazem parte do preço que o consumidor paga.
      const added = item.impostos.filter((tax) => !tax.informativo && ['cbs', 'ibs_uf', 'ibs_mun'].includes(tax.tipo)).reduce((sum, tax) => sum + tax.valorCents, 0);
      const price = item.valorBrutoCents - item.descontoCents - item.rateio.descontoCents + added;
      return { itemId: item.itemId, federalCents: taxOf(price, IMPORTED_ORIGINS.has(item.origem) ? row.importedPpm : row.nationalPpm),
        estadualCents: taxOf(price, row.statePpm), municipalCents: taxOf(price, row.cityPpm) };
    }),
  };
}
