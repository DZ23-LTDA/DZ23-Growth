/**
 * F4-SRV-TELAS (F): IBS e CBS destacados de uma NF-e RECEBIDA, lidos do XML guardado pelo DZ23 (G1).
 *
 * Leiaute: grupo de totais `total/IBSCBSTot` da NF-e/NFC-e da Reforma (NT 2025.002 — RTC): `gIBS/vIBS` (IBS da UF + do
 * município) e `gCBS/vCBS`, em reais com 2 casas. Só esses dois valores são lidos; nada é recalculado. Sem o grupo (nota
 * anterior à Reforma ou emitente que não destaca): `null` = "sem destaque". Outros modelos (CT-e, NFS-e Nacional) têm
 * leiaute próprio e não são lidos aqui (continuam "não lido").
 *
 * O XML é dado do emitente: valor fora do formato de reais com até 2 casas é ignorado (a nota fica "sem destaque"), nunca
 * vira número aproximado. Centavos inteiros (`toCents`), sem float. FIX-O9 (item 1): lido pelo parser seguro do projeto
 * (até 1 MiB antes de interpretar, sem DOCTYPE nem entidade, comentário ignorado, CDATA como texto) e só na estrutura da
 * NF-e (`nfeProc`/`NFe` → `infNFe` → `total` → `IBSCBSTot`); XML recusado → `null`.
 */

import { NO_REFORM_TAXES, outsideTaxesCents } from '../../../../shared/src/acquisition-reform.js';
import { toCents } from '../../../../shared/src/money.js';
import { NFE_XML_ROOTS, tryParseFiscalXmlTree } from '../archive/xml-inspector.js';
import { reformCharges } from '../tax-rules/index.js';

import type { NoteAmountDue, ReformItemTaxes } from '../../../../shared/src/acquisition-reform.js';
import type { FiscalReformTaxes } from '../issuance/fiscal-document.types.js';
import type { FiscalXmlNode, FiscalXmlTree } from '../archive/xml-inspector.js';

function cents(text: string | null): number | null {
  if (text === null || !/^\d{1,13}(\.\d{1,2})?$/u.test(text)) return null;
  return toCents(text);
}

export function readReceivedReformTaxes(body: Uint8Array): FiscalReformTaxes | null {
  const tree = tryParseFiscalXmlTree(body);
  if (!tree || !NFE_XML_ROOTS.has(tree.root.name)) return null;
  const infNFe = tree.descendant(tree.root, 'infNFe');
  const totals = infNFe ? tree.children(infNFe, 'total').map((total) => tree.child(total, 'IBSCBSTot')).find((group) => group !== undefined) : undefined;
  if (!totals) return null;
  const ibs = cents(tree.childText(tree.child(totals, 'gIBS'), 'vIBS'));
  const cbs = cents(tree.childText(tree.child(totals, 'gCBS'), 'vCBS'));
  if (ibs === null && cbs === null) return null;
  return { ibsCents: ibs ?? 0, cbsCents: cbs ?? 0 };
}

/* ------------------------------------------------------------------------------------------------
 * FIX-CUSTO-2027 (R-F6-35): o que a compra lê da reforma na NF-e recebida — por item e nos totais — e o valor devido ao fornecedor
 * ---------------------------------------------------------------------------------------------- */

/** Um item (`det`) com os impostos da reforma e o `vItem` (nulo = a nota não traz). */
export interface NfeReformItem { itemNumber: number; taxes: ReformItemTaxes; itemTotalCents: number | null }

/**
 * Leiaute: NT 2025.002 v1.61 (item: `imposto/IBSCBS/gIBSCBS` com `vIBS` e `gCBS/vCBS`, `gIBSCBSMono/vTot*MonoItem`, `gCBS/indTransicao408`;
 * `imposto/IS/vIS`; `det/vItem`; totais: `IBSCBSTot/gIBS/vIBS`, `gCBS/vCBS`, `gMono`, `ISTot/vIS`, `vNFTot`) e NT 2026.005 (`gTribSN`).
 * O monofásico "retido anteriormente" (`*MonoRet`) é só informativo: já está no preço e não entra no total.
 */
export interface NfeReformFacts {
  /** Data civil da emissão como o emitente a escreveu (`dhEmi`, no fuso dele); nulo = sem o campo. */
  issuedOn: string | null;
  /** CRT do emitente (1 e 2 = Simples; 3 = regime normal; 4 = MEI). */
  emitterCrt: string | null;
  items: NfeReformItem[];
  /** Totais da nota; grupo ausente = nulo. */
  totals: { noteCents: number | null; cbsCents: number | null; ibsCents: number | null; monoCbsCents: number | null; monoIbsCents: number | null; selectiveCents: number | null; noteTotalCents: number | null };
  /** Primeiro campo fora do formato (nulo = tudo lido). Quem usa a regra de 2027 recusa a nota; a de 2026 ignora. */
  invalidField: string | null;
}

/** Lê os impostos da reforma sem decidir nada (nunca lança: campo ruim fica em `invalidField`). */
export function readNfeReform(tree: FiscalXmlTree, infNFe: FiscalXmlNode): NfeReformFacts {
  let invalidField: string | null = null;
  const money = (text: string | null, field: string): number | null => {
    if (text === null) return null;
    const value = cents(text);
    if (value === null) invalidField ??= field;
    return value;
  };
  const child = (node: FiscalXmlNode | undefined, ...path: string[]) => path.reduce<FiscalXmlNode | undefined>((current, name) => tree.child(current, name), node);
  /** Soma das ocorrências (o grupo monofásico repete a tag por forma de alíquota). */
  const sum = (node: FiscalXmlNode, names: readonly string[]) => names.flatMap((name) => tree.descendants(node, name))
    .reduce((total, found) => total + (money(found.text.trim() || null, found.name) ?? 0), 0);

  const items = tree.children(infNFe, 'det').map((det): NfeReformItem => {
    const imposto = tree.child(det, 'imposto');
    const group = tree.child(imposto, 'IBSCBS');
    const regular = tree.child(group, 'gIBSCBS');
    const mono = tree.child(group, 'gIBSCBSMono');
    const simples = tree.child(group, 'gTribSN');
    const selective = tree.child(imposto, 'IS');
    const monoTotal = (total: string, names: readonly string[]) => (mono ? money(tree.childText(mono, total), total) ?? sum(mono, names) : 0);
    return {
      itemNumber: Number(det.attributes.nItem ?? Number.NaN),
      taxes: {
        cbsCents: money(tree.childText(child(regular, 'gCBS'), 'vCBS'), 'vCBS') ?? 0,
        ibsCents: money(tree.childText(regular, 'vIBS'), 'vIBS') ?? 0,
        monoCbsCents: monoTotal('vTotCBSMonoItem', ['vCBSMono', 'vCBSMonoReten']),
        monoIbsCents: monoTotal('vTotIBSMonoItem', ['vIBSMono', 'vIBSMonoReten']),
        selectiveCents: selective ? sum(selective, ['vIS']) : 0,
        simplesCbsCents: money(tree.childText(child(simples, 'gCBSSN'), 'vCBSSN'), 'vCBSSN') ?? 0,
        simplesIbsCents: money(tree.childText(child(simples, 'gIBSSN'), 'vIBSSN'), 'vIBSSN') ?? 0,
        transition408: group ? tree.descendants(group, 'indTransicao408').some((found) => found.text.trim() === '1') : false,
      },
      itemTotalCents: money(tree.childText(det, 'vItem'), 'vItem'),
    };
  });

  const total = tree.child(infNFe, 'total');
  const reform = tree.child(total, 'IBSCBSTot');
  const monoTotals = tree.child(reform, 'gMono');
  const dhEmi = /^(\d{4}-\d{2}-\d{2})T/u.exec(tree.childText(tree.child(infNFe, 'ide'), 'dhEmi') ?? '');
  return {
    issuedOn: dhEmi?.[1] ?? null,
    emitterCrt: tree.childText(tree.child(infNFe, 'emit'), 'CRT'),
    items,
    totals: {
      noteCents: money(tree.childText(tree.child(total, 'ICMSTot'), 'vNF'), 'vNF'),
      cbsCents: money(tree.childText(child(reform, 'gCBS'), 'vCBS'), 'vCBS'),
      ibsCents: money(tree.childText(child(reform, 'gIBS'), 'vIBS'), 'vIBS'),
      monoCbsCents: monoTotals ? sum(monoTotals, ['vCBSMono', 'vCBSMonoReten']) : null,
      monoIbsCents: monoTotals ? sum(monoTotals, ['vIBSMono', 'vIBSMonoReten']) : null,
      selectiveCents: money(tree.childText(tree.child(total, 'ISTot'), 'vIS'), 'vIS'),
      noteTotalCents: money(tree.childText(total, 'vNFTot'), 'vNFTot'),
    },
    invalidField,
  };
}

/** Σ dos impostos da reforma dos itens. */
export function sumReformTaxes(items: readonly Pick<NfeReformItem, 'taxes'>[]): ReformItemTaxes {
  return items.reduce<ReformItemTaxes>((sum, { taxes }) => ({
    cbsCents: sum.cbsCents + taxes.cbsCents, ibsCents: sum.ibsCents + taxes.ibsCents, monoCbsCents: sum.monoCbsCents + taxes.monoCbsCents,
    monoIbsCents: sum.monoIbsCents + taxes.monoIbsCents, selectiveCents: sum.selectiveCents + taxes.selectiveCents,
    simplesCbsCents: sum.simplesCbsCents + taxes.simplesCbsCents, simplesIbsCents: sum.simplesIbsCents + taxes.simplesIbsCents, transition408: sum.transition408 || taxes.transition408,
  }), { ...NO_REFORM_TAXES });
}

/** vNF + impostos por fora dos totais (grupo de total ausente: a soma dos itens). Nulo = a nota não traz o vNF. */
export function composedNoteTotalCents(facts: NfeReformFacts): number | null {
  if (facts.totals.noteCents === null) return null;
  const items = sumReformTaxes(facts.items);
  return facts.totals.noteCents + outsideTaxesCents({
    ...items, cbsCents: facts.totals.cbsCents ?? items.cbsCents, ibsCents: facts.totals.ibsCents ?? items.ibsCents,
    monoCbsCents: facts.totals.monoCbsCents ?? items.monoCbsCents, monoIbsCents: facts.totals.monoIbsCents ?? items.monoIbsCents,
    selectiveCents: facts.totals.selectiveCents ?? items.selectiveCents,
  });
}

/**
 * O valor devido ao fornecedor. Emissão antes do início da cobrança (`REFORM_CHARGE_SINCE`): `vnf` (vale o total da nota; CBS e IBS são de teste). Depois: o `vNFTot`;
 * sem ele (ou zerado com valor na nota), vNF + impostos por fora, marcado `calculado`. Nunca o vNF puro. `issuedOn` = a data que vale
 * quando o XML não traz `dhEmi`. Nulo = 2027 e o XML não dá para somar (campo ruim ou sem vNF).
 */
export function noteAmountDue(facts: NfeReformFacts, issuedOn: string | null): NoteAmountDue | null {
  const date = facts.issuedOn ?? issuedOn;
  if (date === null) return null;
  if (!reformCharges(date)) return { source: 'vnf', cents: null };
  if (facts.invalidField !== null) return null;
  const composed = composedNoteTotalCents(facts);
  if (facts.totals.noteTotalCents !== null && (facts.totals.noteTotalCents > 0 || composed === 0)) return { source: 'vnftot', cents: facts.totals.noteTotalCents };
  return composed === null ? null : { source: 'calculado', cents: composed };
}

/** O mesmo, a partir dos bytes do XML guardado. Nulo também quando não é uma NF-e legível. */
export function readNoteAmountDue(body: Uint8Array, issuedOn: string | null): NoteAmountDue | null {
  const tree = tryParseFiscalXmlTree(body);
  if (!tree || !NFE_XML_ROOTS.has(tree.root.name)) return null;
  const infNFe = tree.descendant(tree.root, 'infNFe');
  return infNFe ? noteAmountDue(readNfeReform(tree, infNFe), issuedOn) : null;
}
