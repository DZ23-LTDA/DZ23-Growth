import { IbsCbsByDocument } from "./IbsCbsByDocument";
import { ItemSimulator } from "./ItemSimulator";
import { ReformHelp } from "./ReformHelp";
import { SupplierCredit } from "./SupplierCredit";

/**
 * F4-I6 — aba "Reforma Tributária" de Notas fiscais (REQ-F4-027, REQ-F4-092): simulador por item, IBS/CBS por nota
 * emitida e crédito por fornecedor (informativo). A conferência da apuração nota a nota fica para depois (apuração
 * assistida). Tudo o que é imposto, alíquota e soma vem do servidor; o navegador só mostra.
 */
export function ReformaTab() {
  return (
    <div className="space-y-8">
      <p className="text-sm text-muted-foreground">
        Acompanhe a Reforma Tributária (IBS, CBS e Imposto Seletivo): simule um item, veja as notas do período e o que entrou das compras. Cada alíquota mostra de
        onde vem; onde o ato oficial ainda não saiu, o DZ23 diz que está aguardando e não inventa número.
      </p>
      <ReformHelp />
      <ItemSimulator />
      <IbsCbsByDocument />
      <SupplierCredit />
      <section aria-labelledby="reforma-later-title" className="space-y-2 rounded-lg border border-dashed border-border p-4">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="reforma-later-title" className="text-lg font-semibold">Conferência da apuração nota a nota</h2>
          <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5 text-xs font-medium">Chega depois</span>
        </div>
        <p className="text-sm text-muted-foreground">
          A conferência da apuração assistida, nota a nota, chega depois, na fase da apuração. Por enquanto, use o simulador e as listas acima.
        </p>
      </section>
    </div>
  );
}
