import { BarChart3, Percent } from "lucide-react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { useEffectiveModuleActiveMap } from "@/features/modules/workspaceModulesApi";

/** Onde mora o relatório de vendas do servidor (F2-C8, seção "Vendas" de Relatórios) e a tela de comissões. */
export const POS_REPORTS_PATH = "/dashboard/relatorios";
export const POS_COMMISSIONS_PATH = "/dashboard/comissoes";

/**
 * FIX-O9 G-03: a aba "Relatórios" do caixa saiu na F5-L1 porque somava as vendas no navegador. O substituto é o relatório do
 * SERVIDOR: Relatórios › Vendas (período, por dia/mês/vendedor/cliente/item, descontos, ticket médio e CSV, tudo em centavos) e
 * Comissões (período e vendedor). Este atalho só leva até lá; nenhum número é calculado aqui. F5-R1: o que só o caixa tinha (por
 * forma de pagamento, cancelamentos, só as vendas do caixa, CSV venda a venda) está no painel "Relatório de vendas do caixa" da
 * própria aba (`PosSalesReportPanel`), lido do servidor.
 */
export function PosReportsShortcut() {
  const { can } = useAccess();
  const modules = useEffectiveModuleActiveMap();
  // A seção "Vendas" de Relatórios pede o módulo CRM ligado e o recurso de vendas, além da página de relatórios (mesma regra da
  // ReportsPage: `isActive("crm") && can("sales")`). F5-R1: sem a seção de destino, o atalho não aparece.
  const canSalesReport = modules.crm === true && can("reports", "view") && can("sales", "view");
  const canCommissions = can("commissions", "view");
  if (!canSalesReport && !canCommissions) return null;
  return (
    <section aria-labelledby="pdv-relatorios-titulo" className="mb-4 rounded-lg border bg-muted/30 p-3 text-sm">
      <h2 id="pdv-relatorios-titulo" className="font-medium">Relatórios de vendas</h2>
      <p className="mt-1 text-muted-foreground">
        Os relatórios do caixa ficam em telas próprias, com os números calculados pelo servidor.
      </p>
      <div className="mt-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {canSalesReport ? (
          <Button asChild variant="outline" className="h-11 w-full justify-start sm:w-auto">
            <Link to={POS_REPORTS_PATH}>
              <BarChart3 aria-hidden="true" className="mr-2 h-4 w-4" />
              Vendas por período, vendedor e item
            </Link>
          </Button>
        ) : null}
        {canCommissions ? (
          <Button asChild variant="outline" className="h-11 w-full justify-start sm:w-auto">
            <Link to={POS_COMMISSIONS_PATH}>
              <Percent aria-hidden="true" className="mr-2 h-4 w-4" />
              Comissões do período
            </Link>
          </Button>
        ) : null}
      </div>
    </section>
  );
}
