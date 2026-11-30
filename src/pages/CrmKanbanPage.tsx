import { useState } from "react";
import { Plus } from "lucide-react";
import { SectionHeader } from "@/components/common/SectionHeader";
import { KanbanBoard } from "@/components/kanban/KanbanBoard";
import { Button } from "@/components/ui/button";
import { OpportunityFormDialog } from "@/components/forms/OpportunityFormDialog";
import { usePageTitle } from "@/hooks/usePageTitle";

export function CrmKanbanPage() {
  usePageTitle("Funil de vendas");
  const [open, setOpen] = useState(false);

  return (
    <div className="space-y-6">
      <SectionHeader
        eyebrow="Comercial"
        title="Funil de vendas"
        description="Acompanhe oportunidades por etapa. Arraste para atualizar o status."
        action={
          <Button className="gap-2" onClick={() => setOpen(true)}>
            <Plus className="h-4 w-4" /> Nova oportunidade
          </Button>
        }
      />
      <KanbanBoard />
      <OpportunityFormDialog open={open} onOpenChange={setOpen} />
    </div>
  );
}
