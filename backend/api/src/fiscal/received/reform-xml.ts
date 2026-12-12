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

import { toCents } from '../../../../shared/src/money.js';
import { NFE_XML_ROOTS, tryParseFiscalXmlTree } from '../archive/xml-inspector.js';

import type { FiscalReformTaxes } from '../issuance/fiscal-document.types.js';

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
