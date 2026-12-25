import { useSearchParams } from "react-router";

import { PageHeader } from "@/components/ds/PageHeader";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { REPORT_TABS } from "@/features/reports/tabs";
import { usePageTitle } from "@/hooks/usePageTitle";

const TAB_PARAM = "aba";
const REPORT_PARAM = "relatorio";

/**
 * Lista de cartões para telas estreitas (rótulo e valor já formatados). Fica exportada porque `responsive-business-lists.test.tsx`
 * a usa como contrato do cartão em 390 px; as tabelas de relatório de hoje usam a `DataTable` do design system, que já vira cartão.
 */
export function ReportRowsMobile({ rows }: { rows: Record<string, unknown>[] }) {
  return (
    <div className="space-y-3 md:hidden" data-testid="report-mobile-rows">
      {rows.slice(0, 8).map((row, index) => (
        <article key={index} className="rounded-lg border bg-card p-4">
          <dl className="space-y-2 text-sm">
            {Object.entries(row).map(([label, value]) => (
              <div key={label} className="flex items-start justify-between gap-4 border-b pb-2 last:border-0 last:pb-0">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="max-w-[65%] text-right font-medium break-words">{String(value ?? "—")}</dd>
              </div>
            ))}
          </dl>
        </article>
      ))}
    </div>
  );
}

/**
 * F6-F1 — hub de Relatórios (REQ-F6-001…009, 012, 023, 024, 041…044). Sem rota nova e sem item novo no menu (DEC-63): as seções são
 * abas (`?aba=`), definidas em `src/features/reports/tabs.ts` (arquivo de junção da F2 e da F3). "Visão geral" mostra o resumo
 * operacional calculado no SERVIDOR; "Biblioteca" lista os relatórios do servidor e abre o visualizador (`?relatorio=`). Esta página
 * não lê fonte nenhuma nem calcula: antes ela somava faturas, vendas, tarefas e movimentos de estoque no navegador e montava CSV
 * ali mesmo; agora tudo vem pronto das rotas `/api/reports/*` e a exportação é a do servidor.
 */
export function ReportsPage() {
  usePageTitle("Relatórios");
  const [params, setParams] = useSearchParams();
  const tab = REPORT_TABS.find((entry) => entry.id === params.get(TAB_PARAM)) ?? REPORT_TABS[0];
  const change = (next: string) => setParams((current) => {
    const copy = new URLSearchParams(current);
    copy.set(TAB_PARAM, next);
    copy.delete(REPORT_PARAM);
    return copy;
  }, { replace: true });

  return (
    <div className="space-y-2">
      <PageHeader title="Relatórios" description="Indicadores das vendas, do financeiro, do estoque e do atendimento da empresa." />
      <Tabs value={tab?.id ?? ""} onValueChange={change} className="space-y-4">
        <TabsList aria-label="Seções de Relatórios" className="flex h-auto flex-wrap justify-start gap-1">
          {REPORT_TABS.map((entry) => <TabsTrigger key={entry.id} value={entry.id} className="min-h-11">{entry.label}</TabsTrigger>)}
        </TabsList>
        {REPORT_TABS.map((entry) => (
          <TabsContent key={entry.id} value={entry.id} className="focus-visible:outline-none">
            <entry.component />
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}

export default ReportsPage;
