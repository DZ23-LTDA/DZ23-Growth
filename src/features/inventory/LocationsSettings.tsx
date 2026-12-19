import { useId, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";

import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { useAccess } from "@/features/access/useAccess";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

import { inventoryErrorInfo, type LocationRow } from "./api";
import { useBusinessUnits, useCreateLocation, useLocations, useUnitLabels, useUpdateLocation } from "./hooks";
import { useAttemptKey } from "./idempotency";
import { InlineError, NativeSelect, QueryProblem } from "./parts";

/**
 * F5-F2 — Configurações › Estoque: os depósitos da empresa (nome, código, unidade, padrão de venda, ativo). O padrão de
 * venda é o depósito de onde Vendas, Caixa e Ordens de serviço baixam; depósito com saldo não se desativa (o servidor recusa
 * e diz como seguir). Entra na tela de Configurações pela junção (ver o relatório da F5-F2).
 */
export function LocationsSettings() {
  const { can, access } = useAccess();
  const canEdit = can("inventory", "edit");
  const isOwner = access?.isOwner === true;
  const query = useLocations();
  const update = useUpdateLocation();
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<LocationRow | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const units = useMemo(() => [...new Set((query.data ?? []).map((location) => location.businessUnitId).filter((unit): unit is string => unit !== null))], [query.data]);
  const unitLabel = useUnitLabels(units);
  // FIX-O7 P-e: só o DONO vê todas as unidades; ele pode criar o primeiro depósito de uma unidade que ainda não tem depósito.
  // Os demais escolhem entre as unidades que já enxergam nos depósitos (nunca uma unidade que não veem).
  const allUnits = useBusinessUnits(isOwner && canEdit && creating);
  const unitChoices: Array<{ id: string; label: string }> = [
    ...units.map((id) => ({ id, label: unitLabel(id) })),
    ...(isOwner ? (allUnits.data ?? []).filter((unit) => !units.includes(unit.id)).map((unit) => ({ id: unit.id, label: unit.name })) : []),
  ];

  if (query.isPending || (query.isError && !query.data)) return <QueryProblem query={query} loading="Carregando os depósitos…" />;
  const rows = query.data ?? [];

  function patch(location: LocationRow, change: { active?: boolean; isDefaultForSales?: boolean }, done: string) {
    setProblem(null);
    update.mutate({ id: location.id, patch: change }, {
      onSuccess: () => toast.success(done),
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  const columns: Array<DataTableColumn<LocationRow>> = [
    { id: "nome", header: "Nome", cell: (row) => <span className="font-medium">{row.name}</span> },
    { id: "codigo", header: "Código", cell: (row) => <span className="font-mono text-xs">{row.code}</span> },
    { id: "unidade", header: "Unidade", cell: (row) => (row.businessUnitId === null ? "Da empresa" : unitLabel(row.businessUnitId)) },
    {
      id: "situacao", header: "Situação",
      cell: (row) => (
        <span className="flex flex-wrap gap-2">
          <Badge variant={row.active ? "default" : "outline"}>{row.active ? "Ativo" : "Desativado"}</Badge>
          {row.isDefaultForSales ? <Badge variant="secondary">Padrão de venda</Badge> : null}
        </span>
      ),
    },
    ...(canEdit ? [{
      id: "acoes", header: "Ações",
      cell: (row: LocationRow) => (
        <span className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" aria-label={`Renomear ${row.name}`} onClick={() => setRenaming(row)}>Renomear</Button>
          {row.active && !row.isDefaultForSales ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Tornar padrão de venda: ${row.name}`} disabled={update.isPending} onClick={() => patch(row, { isDefaultForSales: true }, "Padrão de venda trocado.")}>Tornar padrão de venda</Button>
          ) : null}
          {row.active ? (
            <Button type="button" variant="outline" size="sm" aria-label={`Desativar ${row.name}`} disabled={update.isPending} onClick={() => patch(row, { active: false }, "Depósito desativado.")}>Desativar</Button>
          ) : (
            <Button type="button" variant="outline" size="sm" aria-label={`Ativar ${row.name}`} disabled={update.isPending} onClick={() => patch(row, { active: true }, "Depósito ativado.")}>Ativar</Button>
          )}
        </span>
      ),
    } satisfies DataTableColumn<LocationRow>] : []),
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-prose text-sm text-muted-foreground">Cada depósito guarda o seu saldo. O padrão de venda é de onde as vendas, o caixa e as ordens de serviço baixam o estoque; só um por unidade.</p>
        {canEdit ? <Button type="button" onClick={() => setCreating(true)}>Novo depósito</Button> : null}
      </div>
      <InlineError>{problem}</InlineError>
      <DataTable
        label="Depósitos"
        columns={columns}
        rows={rows}
        getRowId={(row) => row.id}
        state="ready"
        emptyState={<ScreenState kind="empty" headingLevel="h2" title="Nenhum depósito cadastrado" description="Crie o primeiro depósito (por exemplo, “Depósito principal”) para guardar estoque e lançar entradas." {...(canEdit ? { action: { label: "Criar o primeiro depósito", onClick: () => setCreating(true) } } : {})} />}
      />
      {creating ? <LocationForm units={unitChoices} onClose={() => setCreating(false)} /> : null}
      {renaming ? <RenameForm location={renaming} onClose={() => setRenaming(null)} /> : null}
    </div>
  );
}

function LocationForm({ units, onClose }: { units: Array<{ id: string; label: string }>; onClose: () => void }) {
  const formId = useId();
  const create = useCreateLocation();
  const attempt = useAttemptKey("deposito");
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [unit, setUnit] = useState("");
  const [isDefault, setIsDefault] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (create.isPending) return;
    setProblem(null);
    if (name.trim() === "") return setProblem("Informe o nome do depósito.");
    if (code.trim() === "") return setProblem("Informe o código do depósito (letras, números, - e _).");
    const body = { businessUnitId: unit === "" ? null : unit, name: name.trim(), code: code.trim().toUpperCase(), isDefaultForSales: isDefault };
    create.mutate({ idempotencyKey: attempt.keyFor(JSON.stringify(body)), ...body }, {
      onSuccess: () => { attempt.reset(); toast.success("Depósito criado."); onClose(); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  return (
    <SidePanel
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Novo depósito"
      footer={(
        <>
          <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={create.isPending} aria-busy={create.isPending}>{create.isPending ? "Salvando…" : "Salvar depósito"}</Button>
        </>
      )}
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <Field label="Nome"><Input value={name} maxLength={300} onChange={(event) => setName(event.target.value)} /></Field>
        {/* FIX-O7 G-14: o código já aparece em maiúsculas enquanto a pessoa digita (é assim que ele fica gravado). */}
        <Field label="Código"><Input value={code} maxLength={40} autoCapitalize="characters" onChange={(event) => setCode(event.target.value.toUpperCase())} /></Field>
        <p className="text-xs text-muted-foreground">O código fica em maiúsculas, não muda depois e é único na empresa.</p>
        {units.length > 0 ? (
          <Field label="Unidade">
            <NativeSelect value={unit} onChange={(event) => setUnit(event.target.value)}>
              <option value="">Da empresa (sem unidade)</option>
              {units.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </NativeSelect>
          </Field>
        ) : null}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={isDefault} onChange={(event) => setIsDefault(event.target.checked)} />
          Padrão de venda desta unidade
        </label>
        <InlineError>{problem}</InlineError>
      </form>
    </SidePanel>
  );
}

function RenameForm({ location, onClose }: { location: LocationRow; onClose: () => void }) {
  const formId = useId();
  const update = useUpdateLocation();
  const [name, setName] = useState(location.name);
  const [problem, setProblem] = useState<string | null>(null);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (update.isPending) return;
    setProblem(null);
    if (name.trim() === "") return setProblem("Informe o nome do depósito.");
    update.mutate({ id: location.id, patch: { name: name.trim() } }, {
      onSuccess: () => { toast.success("Nome alterado."); onClose(); },
      onError: (error) => setProblem(inventoryErrorInfo(error).message),
    });
  }

  return (
    <SidePanel
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title="Renomear depósito"
      footer={(
        <>
          <Button type="button" variant="outline" onClick={onClose}>Cancelar</Button>
          <Button type="submit" form={formId} disabled={update.isPending} aria-busy={update.isPending}>{update.isPending ? "Salvando…" : "Salvar nome"}</Button>
        </>
      )}
    >
      <form id={formId} onSubmit={submit} noValidate className="space-y-4">
        <Field label="Nome"><Input value={name} maxLength={300} onChange={(event) => setName(event.target.value)} /></Field>
        <p className="text-xs text-muted-foreground">{`O código ${location.code} não muda.`}</p>
        <InlineError>{problem}</InlineError>
      </form>
    </SidePanel>
  );
}
