import { Plus } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { ScreenBody } from "@/components/ds/ScreenBody";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { errorMessage, type FinanceCostCenter } from "./api";
import { InlineError, ReadOnlyNote } from "./fields";
import { useCostCenters, useCreateCostCenter, useToggleCostCenter, useUpdateCostCenter } from "./hooks";

function CostCenterForm({ open, onOpenChange, editing }: { open: boolean; onOpenChange: (open: boolean) => void; editing: FinanceCostCenter | null }) {
  const create = useCreateCostCenter();
  const update = useUpdateCostCenter();
  const keeper = useRef(createIdempotencyKeeper("centro-custo")).current;
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(editing?.name ?? "");
    setCode(editing?.code ?? "");
    setError(null);
    setNameError(null);
  }, [open, editing]);

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) { setNameError("Dê um nome para o centro de custo."); return; }
    setNameError(null);
    setError(null);
    const codeValue = code.trim() === "" ? null : code.trim();
    try {
      if (editing) {
        await update.mutateAsync({ id: editing.id, body: { name: trimmed, code: codeValue } });
      } else {
        await create.mutateAsync({ name: trimmed, code: codeValue, idempotencyKey: keeper.keyFor(`${trimmed}|${codeValue ?? ""}`) });
        keeper.reset();
      }
      toast.success("Centro de custo salvo.");
      onOpenChange(false);
    } catch (e) {
      setError(errorMessage(e));
    }
  };
  const pending = create.isPending || update.isPending;

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? "Editar centro de custo" : "Novo centro de custo"}
      initialFocusId="centro-nome"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="button" onClick={() => void submit()} disabled={pending}>{pending ? "Salvando…" : "Salvar"}</Button>
        </div>
      }
    >
      <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); void submit(); }} noValidate>
        <p className="text-sm text-muted-foreground">Centro de custo é “para onde foi o dinheiro”: uma loja, um projeto, um setor. Serve para ver o resultado de cada um.</p>
        <Field label="Nome">
          <Input id="centro-nome" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "centro-nome-erro" : undefined} />
        </Field>
        <InlineError id="centro-nome-erro">{nameError}</InlineError>
        <Field label="Código (opcional)">
          <Input value={code} maxLength={40} onChange={(e) => setCode(e.target.value)} />
        </Field>
        <InlineError>{error}</InlineError>
      </form>
    </SidePanel>
  );
}

/** Configurações › Centros de custo: lista, criar, renomear e desativar (nada é apagado; dá para reativar). */
export function CostCentersPanel() {
  const { can } = useAccess();
  const canEdit = can("finance_setup", "edit");
  const query = useCostCenters();
  const toggle = useToggleCostCenter();
  const [editing, setEditing] = useState<FinanceCostCenter | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const openForm = (center: FinanceCostCenter | null) => { setEditing(center); setOpen(true); };
  const flip = async (center: FinanceCostCenter) => {
    setError(null);
    try {
      await toggle.mutateAsync({ id: center.id, active: !center.active });
      toast.success(center.active ? "Centro de custo desativado." : "Centro de custo reativado.");
    } catch (e) {
      setError(errorMessage(e));
    }
  };

  return (
    <div className="space-y-4">
      {!canEdit ? <ReadOnlyNote /> : null}
      <ScreenBody
        query={query}
        isEmpty={(data) => (data as FinanceCostCenter[]).length === 0}
        empty={{ title: "Nenhum centro de custo ainda", description: "Crie um por loja, projeto ou setor para ver o resultado de cada um.", action: canEdit ? { label: "Novo centro de custo", onClick: () => openForm(null) } : undefined }}
        loadingTitle="Carregando os centros de custo…"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-muted-foreground">Você vê só os centros de custo que o seu perfil de acesso permite.</p>
          {canEdit ? <Button type="button" onClick={() => openForm(null)}><Plus className="size-4" aria-hidden="true" /> Novo centro de custo</Button> : null}
        </div>
        <ul className="divide-y divide-border rounded-lg border border-border bg-card">
          {(query.data ?? []).map((center) => (
            <li key={center.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
              <div className="min-w-0">
                <p className={`break-words font-medium ${center.active ? "" : "text-muted-foreground line-through"}`}>{center.name}</p>
                <p className="text-xs text-muted-foreground">{center.code ? `Código ${center.code} · ` : ""}{center.active ? "Ativo" : "Desativado"}</p>
              </div>
              {canEdit ? (
                <div className="flex gap-2">
                  <Button type="button" size="sm" variant="outline" aria-label={`Editar ${center.name}`} onClick={() => openForm(center)}>Editar</Button>
                  <Button type="button" size="sm" variant="outline" aria-label={`${center.active ? "Desativar" : "Reativar"} ${center.name}`} disabled={toggle.isPending} onClick={() => void flip(center)}>
                    {center.active ? "Desativar" : "Reativar"}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
        <InlineError>{error}</InlineError>
      </ScreenBody>
      <CostCenterForm open={open} onOpenChange={setOpen} editing={editing} />
    </div>
  );
}
