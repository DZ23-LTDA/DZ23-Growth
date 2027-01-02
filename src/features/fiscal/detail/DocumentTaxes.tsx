import { ScreenState } from "@/components/ds/ScreenState";
import { useWideLayout } from "@/components/ds/useWideLayout";

import { brl } from "../format";
import { percentFromPpm, taxLabel } from "../issue/issue-labels";

import { detailErrorInfo, type CalculationTaxLine, type DocumentCalculation } from "./api";
import { useDocumentCalculation } from "./hooks";

/**
 * FIX-O13 (item 6): a descrição do item (do snapshot do cálculo); cálculo antigo sem ela → "Item N" pela posição na nota. O id
 * interno do item (um uuid) nunca aparece.
 */
const itemTitle = (item: DocumentCalculation["items"][number], position: number) =>
  `${item.description?.trim() ? item.description.trim() : `Item ${position}`}${item.cfop ? ` · CFOP ${item.cfop}` : ""}`;

function lineNote(line: CalculationTaxLine): string | null {
  if (line.withheld) return "retido pelo tomador";
  if (line.informative) return "só destaque";
  return null;
}

/**
 * F4-SRV-TELAS — impostos por item e a fonte de cada alíquota, como o servidor leu do snapshot do cálculo gravado na
 * emissão. A tela só formata (centavos em reais, ppm em porcentagem); nada é calculado aqui.
 */
export function DocumentTaxes({ documentId }: { documentId: string }) {
  const wide = useWideLayout();
  const query = useDocumentCalculation(documentId, true);

  const body = () => {
    if (query.isPending) return <ScreenState kind="loading" title="Carregando os impostos da nota…" />;
    if (query.isError) {
      return <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os impostos" description={detailErrorInfo(query.error).message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
    }
    const items = query.data.items.map((item, index) => ({ item, position: index + 1 })).filter(({ item }) => item.taxes.length > 0);
    if (items.length === 0) return <p className="text-sm text-muted-foreground">O cálculo desta nota não tem linha de imposto (por exemplo, Simples sem destaque).</p>;
    if (!wide) {
      return (
        <ul aria-label="Impostos por item" className="space-y-3">
          {items.map(({ item, position }) => (
            <li key={item.itemId} className="space-y-2 rounded-md border border-border p-3 text-sm">
              <h3 className="font-medium">{itemTitle(item, position)}</h3>
              <ul className="space-y-2">
                {item.taxes.map((line) => (
                  <li key={`${item.itemId}-${line.taxKind}-${line.rule}`} className="space-y-0.5">
                    <p className="font-medium tabular-nums">{`${taxLabel(line.taxKind)}: ${brl(line.amountCents)}`}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">{`Base ${brl(line.baseCents)} · alíquota ${percentFromPpm(line.ratePpm)}${lineNote(line) ? ` · ${lineNote(line)}` : ""}`}</p>
                    <p className="break-words text-xs text-muted-foreground">{`Fonte: ${line.source.label}`}</p>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      );
    }
    return (
      <div className="space-y-4">
        {items.map(({ item, position }) => (
          <div key={item.itemId} className="space-y-2">
            <h3 className="text-sm font-medium">{itemTitle(item, position)}</h3>
            <div className="rounded-md border border-border">
              <table aria-label={`Impostos por item: ${itemTitle(item, position)}`} className="w-full text-sm">
                <thead className="bg-muted/50 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th scope="col" className="px-3 py-2">Imposto</th>
                    <th scope="col" className="px-3 py-2 text-right">Base</th>
                    <th scope="col" className="px-3 py-2 text-right">Alíquota</th>
                    <th scope="col" className="px-3 py-2 text-right">Valor</th>
                    <th scope="col" className="px-3 py-2">Fonte da alíquota</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {item.taxes.map((line) => (
                    <tr key={`${item.itemId}-${line.taxKind}-${line.rule}`}>
                      <td className="whitespace-nowrap px-3 py-2 align-top">
                        {taxLabel(line.taxKind)}
                        {lineNote(line) ? <span className="block text-xs text-muted-foreground">{lineNote(line)}</span> : null}
                      </td>
                      <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(line.baseCents)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{percentFromPpm(line.ratePpm)}</td>
                      <td className="whitespace-nowrap px-3 py-2 text-right align-top tabular-nums">{brl(line.amountCents)}</td>
                      <td className="px-3 py-2 align-top"><span className="break-words">{line.source.label}</span></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))}
      </div>
    );
  };

  return (
    <section aria-labelledby="impostos-da-nota" className="space-y-3">
      <h2 id="impostos-da-nota" className="text-lg font-semibold">Impostos da nota</h2>
      <p className="text-sm text-muted-foreground">Como o DZ23 calculou na emissão, com a fonte de cada alíquota. Este registro não muda depois.</p>
      {body()}
    </section>
  );
}
