import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { dateBr } from "@/features/finance/format";
import { createIdempotencyKeeper } from "@/lib/idempotency";

import { errorMessage, type CategoryBody, type CategoryKind, type DreGroup, type FinanceCategory } from "./api";
import { depthOf, MAX_CATEGORY_DEPTH } from "./category-depth";
import { InlineError, NativeSelect } from "./fields";
import { useCreateCategory, usePeriodLock, useUpdateCategory } from "./hooks";
import { DRE_GROUP_LABELS, GROUPS_BY_KIND, lockReason } from "./labels";

export interface CategoryPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Categoria sendo editada; `null` cria. */
  editing: FinanceCategory | null;
  /** Ao criar: categoria de cima já escolhida (botão "Nova subcategoria") e o tipo da aba aberta. */
  presetParentId: string | null;
  presetKind: CategoryKind;
  categories: readonly FinanceCategory[];
}

/** Painel de criar e editar categoria. Categoria do sistema só muda nome e ordem (o resto fica travado, com o porquê). */
export function CategoryPanel({ open, onOpenChange, editing, presetParentId, presetKind, categories }: CategoryPanelProps) {
  const create = useCreateCategory();
  const update = useUpdateCategory();
  const keeper = useRef(createIdempotencyKeeper("categoria")).current;
  const byId = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const system = Boolean(editing?.systemKey);

  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [kind, setKind] = useState<CategoryKind>("despesa");
  const [dreGroup, setDreGroup] = useState<DreGroup>("despesas_operacionais");
  const [position, setPosition] = useState("0");
  const [formError, setFormError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setFormError(null);
    setNameError(null);
    if (editing) {
      setName(editing.name);
      setParentId(editing.parentId ?? "");
      setKind(editing.kind);
      setDreGroup(editing.dreGroup);
      setPosition(String(editing.position));
      return;
    }
    const parent = presetParentId ? byId.get(presetParentId) : undefined;
    const nextKind = parent?.kind ?? presetKind;
    setName("");
    setParentId(parent?.id ?? "");
    setKind(nextKind);
    setDreGroup(parent?.dreGroup ?? GROUPS_BY_KIND[nextKind][0]!);
    setPosition("0");
    // Só reinicia quando o painel abre ou muda o alvo; a lista muda sozinha depois de gravar.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id, presetParentId, presetKind]);

  const parent = parentId ? byId.get(parentId) : undefined;
  const kindLocked = system || Boolean(parent);
  const effectiveKind = parent ? parent.kind : kind;

  /** Categorias que podem ficar acima: do mesmo tipo, ativas, sem passar de 3 níveis e sem ser ela mesma nem uma filha dela. */
  const parentOptions = useMemo(() => {
    const blocked = new Set<string>();
    if (editing) {
      blocked.add(editing.id);
      let grew = true;
      while (grew) {
        grew = false;
        for (const c of categories) if (c.parentId && blocked.has(c.parentId) && !blocked.has(c.id)) { blocked.add(c.id); grew = true; }
      }
    }
    return categories.filter((c) => c.active && c.kind === effectiveKind && !blocked.has(c.id) && depthOf(c, byId) < MAX_CATEGORY_DEPTH);
  }, [categories, byId, editing, effectiveKind]);

  const pending = create.isPending || update.isPending;

  /** R-DIN-05: o mês fechado guarda o grupo que tinha; a pessoa sabe disso antes de gravar. */
  const groupChanged = editing !== null && !system && dreGroup !== editing.dreGroup;
  const period = usePeriodLock(open && groupChanged);
  const closedThrough = period.data?.closedThrough;
  const groupNotice = closedThrough === undefined ? "Os meses fechados continuam como estavam. A mudança vale para os meses abertos."
    : closedThrough === null ? "Nenhum mês está fechado: a mudança vale também para os meses que já passaram."
    : `Os meses fechados até ${dateBr(closedThrough)} continuam como estavam. A mudança vale só para os meses seguintes.`;

  const submit = async () => {
    const trimmed = name.trim();
    if (!trimmed) { setNameError("Dê um nome para a categoria."); return; }
    setNameError(null);
    setFormError(null);
    const pos = Number(position);
    if (!Number.isInteger(pos) || pos < 0 || pos > 100_000) { setFormError("A ordem é um número inteiro de 0 a 100.000."); return; }
    try {
      if (editing) {
        const body: CategoryBody = {};
        if (trimmed !== editing.name) body.name = trimmed;
        if (pos !== editing.position) body.position = pos;
        if (!system) {
          if ((parentId || null) !== editing.parentId) body.parentId = parentId || null;
          if (effectiveKind !== editing.kind) body.kind = effectiveKind;
          if (dreGroup !== editing.dreGroup) body.dreGroup = dreGroup;
        }
        if (Object.keys(body).length === 0) { onOpenChange(false); return; }
        await update.mutateAsync({ id: editing.id, body });
        toast.success("Categoria salva.");
      } else {
        const body = { name: trimmed, kind: effectiveKind, dreGroup, position: pos, ...(parentId ? { parentId } : {}) };
        await create.mutateAsync({ ...body, idempotencyKey: keeper.keyFor(JSON.stringify(body)) });
        keeper.reset();
        toast.success("Categoria criada.");
      }
      onOpenChange(false);
    } catch (error) {
      setFormError(errorMessage(error));
    }
  };

  return (
    <SidePanel
      open={open}
      onOpenChange={onOpenChange}
      title={editing ? "Editar categoria" : parent ? `Nova subcategoria de ${parent.name}` : "Nova categoria"}
      initialFocusId="categoria-nome"
      footer={
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Cancelar</Button>
          <Button type="button" onClick={() => void submit()} disabled={pending}>{pending ? "Salvando…" : "Salvar"}</Button>
        </div>
      }
    >
      <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void submit(); }} noValidate>
        {system && editing?.systemKey ? (
          <p className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm" data-testid="categoria-cadeado">
            <strong>Categoria do sistema.</strong> {lockReason(editing.systemKey)}
          </p>
        ) : null}
        <Field label="Nome">
          <Input id="categoria-nome" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} aria-invalid={Boolean(nameError)} aria-describedby={nameError ? "categoria-nome-erro" : undefined} />
        </Field>
        <InlineError id="categoria-nome-erro">{nameError}</InlineError>
        <Field label="Fica dentro de">
          <NativeSelect value={parentId} disabled={system} onChange={(e) => setParentId(e.target.value)}>
            <option value="">Nenhuma (categoria principal)</option>
            {parentOptions.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Tipo">
          <NativeSelect value={effectiveKind} disabled={kindLocked} onChange={(e) => { const next = e.target.value as CategoryKind; setKind(next); setDreGroup(GROUPS_BY_KIND[next][0]!); setParentId(""); }}>
            <option value="receita">Receita (dinheiro que entra)</option>
            <option value="despesa">Despesa (dinheiro que sai)</option>
          </NativeSelect>
        </Field>
        {parent && !system ? <p className="-mt-2 text-xs text-muted-foreground">O tipo vem da categoria de cima.</p> : null}
        <Field label="Onde aparece no resultado (DRE)">
          <NativeSelect value={dreGroup} disabled={system} onChange={(e) => setDreGroup(e.target.value as DreGroup)}>
            {[...GROUPS_BY_KIND[effectiveKind], ...(GROUPS_BY_KIND[effectiveKind].includes(dreGroup) ? [] : [dreGroup])].map((group) => (
              <option key={group} value={group}>{DRE_GROUP_LABELS[group]}</option>
            ))}
          </NativeSelect>
        </Field>
        {groupChanged ? <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-sm">{groupNotice}</p> : null}
        <Field label="Ordem na lista">
          <Input inputMode="numeric" value={position} onChange={(e) => setPosition(e.target.value)} />
        </Field>
        <InlineError>{formError}</InlineError>
      </form>
    </SidePanel>
  );
}
