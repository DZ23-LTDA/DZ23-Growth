import { useId, useRef, useState, type FormEvent } from "react";

import { Field } from "@/components/ds/Field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";

import { serviceOrderErrorInfo, type ChecklistItemType, type ChecklistTemplate } from "./api";
import { ErrorNote } from "./ErrorNote";
import { useChecklistTemplates, useCreateChecklistTemplate, useUpdateChecklistTemplate } from "./hooks";

/** Um item do modelo na tela: a chave é a do servidor (ou nasce `item_N`) e nunca muda com o texto; é ela que liga as respostas já dadas. */
interface DraftItem {
  key: string;
  label: string;
  type: ChecklistItemType;
  required: boolean;
}

interface Draft {
  /** `null` = modelo novo. */
  id: string | null;
  name: string;
  items: DraftItem[];
}

const TYPE_LABELS: Record<ChecklistItemType, string> = { sim_nao: "Sim ou não", texto: "Texto", numero: "Número" };

const itemsLabel = (count: number): string => `${count} ${count === 1 ? "item" : "itens"}`;

/** FIX-O12D (T-O11-07): o servidor responde 404 quando o modelo do PATCH já não existe (outra pessoa mexeu, ou é de outra empresa). */
const MODEL_GONE = "Este modelo não existe mais nesta empresa. A lista foi atualizada.";

const draftOf = (template: ChecklistTemplate | null): Draft =>
  template
    ? { id: template.id, name: template.name, items: template.items.map((item) => ({ key: item.key, label: item.label, type: item.type, required: item.required === true })) }
    : { id: null, name: "", items: [{ key: "item_1", label: "", type: "sim_nao", required: false }] };

/** Próxima chave `item_N` que nenhum item do rascunho usa e que esta sessão ainda não gastou (uma chave removida não volta). */
function useItemKeys(initial: readonly DraftItem[]) {
  const spent = useRef(new Set(initial.map((item) => item.key)));
  return (): string => {
    let n = 1;
    while (spent.current.has(`item_${n}`)) n += 1;
    const key = `item_${n}`;
    spent.current.add(key);
    return key;
  };
}

/**
 * FIX-O11C (REQ-F5-081) — modelos de checklist da OS: criar, editar (texto, tipo, obrigatório), reordenar, remover item e
 * desativar/reativar o modelo. O navegador só monta o corpo (a ordem do vetor é a da tela) e mostra o que o servidor devolve ou
 * recusa; "obrigatório" é cumprido pelo servidor ao salvar o checklist da OS. Sem `service_orders: editar`, só lê.
 */
export function ChecklistTemplates() {
  const { can } = useAccess();
  const canEdit = can("service_orders", "edit");
  const templates = useChecklistTemplates(true);
  const update = useUpdateChecklistTemplate();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [listFailure, setListFailure] = useState<string | null>(null);

  const open = (template: ChecklistTemplate | null) => {
    setListFailure(null);
    setDraft(draftOf(template));
  };

  const toggle = async (template: ChecklistTemplate) => {
    if (update.isPending) return;
    setListFailure(null);
    try {
      await update.mutateAsync({ id: template.id, patch: { active: !template.active } });
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível mudar o modelo. Tente de novo.");
      if (info.notFound) void templates.refetch();
      setListFailure(info.notFound ? MODEL_GONE : info.message);
    }
  };

  /** O formulário de edição recebeu 404: fecha, avisa e recarrega a lista (o modelo pode ter sumido ou mudado). */
  const modelGone = () => {
    setDraft(null);
    setListFailure(MODEL_GONE);
    void templates.refetch();
  };

  if (templates.isPending) return <p role="status" className="text-sm text-muted-foreground">Carregando os modelos de checklist…</p>;
  if (templates.isError) return <p className="text-sm text-danger">Não foi possível carregar os modelos de checklist. Tente de novo em instantes.</p>;

  const rows = templates.data ?? [];

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          O modelo é a lista de perguntas que a equipe responde na OS. Modelo desativado some da escolha na OS; as respostas já dadas ficam.
        </p>
        {canEdit && !draft ? <Button type="button" onClick={() => open(null)}>Novo modelo</Button> : null}
      </div>

      {listFailure ? <ErrorNote key={listFailure}>{listFailure}</ErrorNote> : null}

      {draft ? <TemplateForm key={draft.id ?? "novo"} initial={draft} onClose={() => setDraft(null)} onModelGone={modelGone} /> : null}

      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nenhum modelo de checklist cadastrado.{canEdit ? " Use “Novo modelo” para criar o primeiro." : " Peça a quem administra a empresa para criar o primeiro."}
        </p>
      ) : (
        <ul aria-label="Modelos de checklist" className="space-y-2">
          {rows.map((template) => (
            <li key={template.id} aria-label={template.name} className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 space-y-0.5">
                <p className="break-words font-medium">{template.name}</p>
                <p className="text-sm text-muted-foreground">
                  <span>{template.active ? "Ativo" : "Desativado"}</span> · <span>{itemsLabel(template.items.length)}</span>
                </p>
              </div>
              {canEdit ? (
                <div className="flex flex-wrap gap-2">
                  <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={update.isPending || draft !== null} onClick={() => open(template)} aria-label={`Editar ${template.name}`}>Editar</Button>
                  <Button
                    type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={update.isPending} aria-busy={update.isPending && update.variables?.id === template.id}
                    onClick={() => void toggle(template)} aria-label={`${template.active ? "Desativar" : "Reativar"} ${template.name}`}
                  >
                    {template.active ? "Desativar" : "Reativar"}
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TemplateForm({ initial, onClose, onModelGone }: { initial: Draft; onClose: () => void; onModelGone: () => void }) {
  const create = useCreateChecklistTemplate();
  const update = useUpdateChecklistTemplate();
  const [draft, setDraft] = useState<Draft>(initial);
  const [failure, setFailure] = useState<string | null>(null);
  const formId = useId();
  const nextKey = useItemKeys(initial.items);
  const pending = create.isPending || update.isPending;
  const editing = initial.id !== null;
  const title = editing ? "Editar modelo de checklist" : "Novo modelo de checklist";

  const changeItem = (index: number, patch: Partial<DraftItem>) =>
    setDraft((current) => ({ ...current, items: current.items.map((item, at) => (at === index ? { ...item, ...patch } : item)) }));
  const move = (index: number, by: -1 | 1) =>
    setDraft((current) => {
      const items = [...current.items];
      const [moved] = items.splice(index, 1);
      items.splice(index + by, 0, moved!);
      return { ...current, items };
    });
  const remove = (index: number) => setDraft((current) => ({ ...current, items: current.items.filter((_, at) => at !== index) }));
  const add = () => setDraft((current) => ({ ...current, items: [...current.items, { key: nextKey(), label: "", type: "sim_nao", required: false }] }));

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (pending) return;
    if (draft.name.trim() === "") return setFailure("Informe o nome do modelo.");
    if (draft.items.some((item) => item.label.trim() === "")) return setFailure("Escreva o texto de todos os itens.");
    setFailure(null);
    const body = { name: draft.name.trim(), items: draft.items.map((item) => ({ key: item.key, label: item.label.trim(), type: item.type, required: item.required })) };
    try {
      if (editing) await update.mutateAsync({ id: initial.id!, patch: body });
      else await create.mutateAsync(body);
      onClose();
    } catch (error) {
      const info = serviceOrderErrorInfo(error, "Não foi possível salvar o modelo. Tente de novo.");
      if (editing && info.notFound) return onModelGone();
      setFailure(info.message);
    }
  };

  return (
    <form aria-label={title} noValidate onSubmit={(event) => void submit(event)} className="space-y-4 rounded-lg border border-border p-4">
      <h2 className="text-base font-semibold">{title}</h2>
      <Field label="Nome do modelo">
        <Input maxLength={120} autoFocus value={draft.name} onChange={(event) => setDraft((current) => ({ ...current, name: event.target.value }))} />
      </Field>

      <ol aria-label="Itens do modelo" className="space-y-3">
        {draft.items.map((item, index) => {
          const n = index + 1;
          return (
            <li key={item.key} className="space-y-3 rounded-md border border-border p-3">
              <Field label={`Texto do item ${n}`}>
                <Input maxLength={200} value={item.label} onChange={(event) => changeItem(index, { label: event.target.value })} />
              </Field>
              <div className="flex flex-wrap items-end gap-3">
                <Field label={`Tipo do item ${n}`} id={`${formId}-tipo-${item.key}`} className="min-w-40 flex-1">
                  <select
                    id={`${formId}-tipo-${item.key}`} className="h-11 w-full rounded-md border border-input bg-background px-3 text-sm" value={item.type}
                    onChange={(event) => changeItem(index, { type: event.target.value as ChecklistItemType })}
                  >
                    {(Object.keys(TYPE_LABELS) as ChecklistItemType[]).map((type) => <option key={type} value={type}>{TYPE_LABELS[type]}</option>)}
                  </select>
                </Field>
                <label className="flex min-h-11 items-center gap-2 text-sm">
                  <input type="checkbox" className="size-5 accent-primary" aria-label={`Item ${n} é obrigatório`} checked={item.required} onChange={(event) => changeItem(index, { required: event.target.checked })} />
                  Obrigatório
                </label>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" aria-label={`Subir o item ${n}`} disabled={index === 0} onClick={() => move(index, -1)}>Subir</Button>
                <Button type="button" size="sm" variant="outline" className="min-h-11 sm:min-h-9" aria-label={`Descer o item ${n}`} disabled={index === draft.items.length - 1} onClick={() => move(index, 1)}>Descer</Button>
                <Button type="button" size="sm" variant="ghost" className="min-h-11 sm:min-h-9" aria-label={`Remover o item ${n}`} disabled={draft.items.length === 1} onClick={() => remove(index)}>Remover</Button>
              </div>
            </li>
          );
        })}
      </ol>
      <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={draft.items.length >= 100} onClick={add}>Adicionar item</Button>

      {failure ? <ErrorNote key={failure}>{failure}</ErrorNote> : null}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11 sm:min-h-9" disabled={pending} aria-busy={pending}>Salvar modelo</Button>
        <Button type="button" variant="ghost" className="min-h-11 sm:min-h-9" disabled={pending} onClick={onClose}>Cancelar</Button>
      </div>
    </form>
  );
}
