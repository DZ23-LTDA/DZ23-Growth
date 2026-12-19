import { PageHeader } from "@/components/ds/PageHeader";
import { AccessGate } from "@/features/access/AccessGate";
import { CardReconciliationPanel } from "@/features/card-reconciliation/CardReconciliationPanel";
import { ReconciliationWorkspace } from "@/features/reconciliation/ReconciliationWorkspace";
import { usePageTitle } from "@/hooks/usePageTitle";

/**
 * F3-I3 — Conciliação bancária (rota /dashboard/conciliacao, recurso `reconciliation`). A página só monta o cabeçalho e o acesso; a
 * tela inteira vive em `features/reconciliation`. Quem decide o que cada pessoa pode fazer é o servidor.
 */
export function ReconciliationPage() {
  usePageTitle("Conciliação bancária");
  return (
    <div className="space-y-4">
      <PageHeader
        title="Conciliação bancária"
        description="Conciliar é ligar cada linha do extrato do banco ao lançamento que você já tem no financeiro (ou criar um). O DZ23 sugere; você confirma."
      />
      <AccessGate resource="reconciliation">
        <ReconciliationWorkspace />
        {/* F5-D7 (junção da onda 8, DEC-63): a conciliação de cartões também fica aqui, em Financeiro › Conciliação. */}
        <section aria-labelledby="conciliacao-cartoes" className="space-y-3 border-t pt-4">
          <h2 id="conciliacao-cartoes" className="text-base font-semibold">Conciliação de cartões</h2>
          <CardReconciliationPanel />
        </section>
      </AccessGate>
    </div>
  );
}

export default ReconciliationPage;
