import { useMemo, useState } from "react";
import { Plus } from "lucide-react";
import { KanbanBoard } from "@/components/kanban/KanbanBoard";
import { Button } from "@/components/ui/button";
import { OpportunityFormDialog } from "@/components/forms/OpportunityFormDialog";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { useAccess } from "@/features/access/useAccess";
import { usePageTitle } from "@/hooks/usePageTitle";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { useDeals } from "@/services/hooks/usePipeline";
import type { PipelineDeal } from "@/types/domain";

/** O funil está vazio quando nenhuma etapa tem oportunidade. */
function noDeals(data: unknown): boolean {
  return Array.isArray(data) && data.every((column: { deals?: unknown[] }) => (column.deals ?? []).length === 0);
}

export function CrmKanbanPage() {
  usePageTitle("Funil de vendas");
  const [open, setOpen] = useState(false);
  const [focusDeal, setFocusDeal] = useState<PipelineDeal | null>(null);
  const dealsQuery = useDeals();
  const { data: columns, isLoading } = dealsQuery;
  const { can } = useAccess();
  const canCreate = can("sales", "create");
  const deals = useMemo(() => (columns ?? []).flatMap((column) => column.deals), [columns]);
  // F1-G2: a paleta abre a oportunidade achada (`?registro=`) ou o formulário de nova (`?novo=1`).
  useRecordFromUrl({
    records: deals,
    ready: !isLoading && columns !== undefined,
    onOpen: setFocusDeal,
    onCreate: () => setOpen(true),
    createResource: "sales",
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Funil de vendas"
        description="Acompanhe oportunidades por etapa. Arraste para atualizar o status."
        actions={canCreate ? (
          <Button className="gap-2" onClick={() => setOpen(true)}>
            <Plus className="h-4 w-4" /> Nova oportunidade
          </Button>
        ) : undefined}
      />
      {/* F1-B7: o funil é a ferramenta — vazio, avisa e continua na tela para a primeira oportunidade. */}
      <ScreenBody
        query={dealsQuery}
        loadingTitle="Carregando o funil…"
        isEmpty={noDeals}
        keepContentWhenEmpty
        empty={{
          title: "Nenhuma oportunidade no funil",
          description: "Cadastre a primeira oportunidade para acompanhar a venda etapa por etapa.",
          action: canCreate ? { label: "Nova oportunidade", onClick: () => setOpen(true) } : undefined,
        }}
      >
        <KanbanBoard focusDeal={focusDeal} />
      </ScreenBody>
      <OpportunityFormDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}
