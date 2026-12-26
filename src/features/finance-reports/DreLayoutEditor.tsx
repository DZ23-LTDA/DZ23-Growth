import { ArrowDown, ArrowUp, GripVertical, Loader2, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { DiscardChangesDialog } from "@/components/ds/DiscardChangesDialog";
import { SidePanel } from "@/components/ds/SidePanel";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { buttonVariants } from "@/components/ui/button.variants";
import { Input } from "@/components/ui/input";
import { useAccess } from "@/features/access/useAccess";
import { useCategories } from "@/features/finance/hooks";
import { NativeSelect } from "@/features/reconciliation/fields";
import { makeIdempotencyKey } from "@/lib/idempotency";

import { reportsErrorInfo, type DreGroup, type DreLayout, type DreLineDraft, type DreLineKind } from "./api";
import { moveLine, reorderLine, uniqueKey, validateDraftLayout, type LayoutProblem } from "./dre-layout";
import { useDeleteDreLayout, useDuplicateDreLayout, useUpdateDreLayout } from "./hooks";

const GROUP_LABELS: Readonly<Record<DreGroup, string>> = {
  receita_bruta: "Receita bruta",
  deducoes: "Deduções",
  custos: "Custos",
  despesas_operacionais: "Despesas operacionais",
  receitas_financeiras: "Receitas financeiras",
  despesas_financeiras: "Despesas financeiras",
  outras_receitas: "Outras receitas",
  outras_despesas: "Outras despesas",
  impostos_sobre_lucro: "IRPJ e CSLL",
  investimentos: "Investimentos (fora do resultado)",
  retiradas: "Retiradas (fora do resultado)",
  tributos_cobrados: "Impostos cobrados do cliente (fora do resultado)",
};
const GROUPS = Object.keys(GROUP_LABELS) as DreGroup[];

const KIND_LABELS: Readonly<Record<DreLineKind, string>> = {
  grupos: "Grupos do DRE",
  categorias: "Categorias",
  formula: "Fórmula (soma de linhas)",
  titulo: "Título (sem valor)",
};

/** Linha em edição: `uid` não muda quando o nome (e a chave de uma linha nova) muda, para o campo não perder o foco. */
type Row = DreLineDraft & { uid: string };

const toDraft = ({ uid: _uid, ...draft }: Row): DreLineDraft => draft;

function fromLayout(layout: DreLayout): Row[] {
  return layout.lines.map((line) => ({
    uid: line.key, key: line.key, label: line.label, kind: line.kind, dreGroups: line.dreGroups, categoryIds: line.categoryIds, formula: line.formula, showPercent: line.showPercent,
  }));
}

const clean = (line: DreLineDraft): DreLineDraft => ({
  key: line.key, label: line.label.trim(), kind: line.kind,
  dreGroups: line.kind === "grupos" ? line.dreGroups ?? [] : null,
  categoryIds: line.kind === "categorias" ? line.categoryIds ?? [] : null,
  formula: line.kind === "formula" ? line.formula ?? { op: "soma", terms: [] } : null,
  showPercent: line.kind === "titulo" ? false : line.showPercent,
});

function describe(line: DreLineDraft, labelOf: (key: string) => string, categoryName: (id: string) => string): string {
  if (line.kind === "titulo") return "Título, sem valor";
  if (line.kind === "grupos") return `Soma dos grupos: ${(line.dreGroups ?? []).map((group) => GROUP_LABELS[group]).join(", ")}`;
  if (line.kind === "categorias") return `Soma das categorias: ${(line.categoryIds ?? []).map(categoryName).join(", ")}`;
  const terms = (line.formula?.terms ?? []).map((term, index) => `${index === 0 ? (term.sign === -1 ? "−" : "") : term.sign === -1 ? " − " : " + "}${labelOf(term.key)}`);
  return `Fórmula: ${terms.join("")}`;
}

function toggleIn<T>(list: readonly T[] | null, item: T): T[] {
  const current = list ?? [];
  return current.includes(item) ? current.filter((value) => value !== item) : [...current, item];
}

type Part = "handle" | "up" | "down";

export interface DreLayoutEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  layout: DreLayout;
  /** Gravou (salvar, usar como padrão ou duplicar): quem chamou passa a mostrar este modelo. */
  onSaved?: (layout: DreLayout) => void;
  onDeleted?: () => void;
}

/**
 * F3-I5 — editor do DRE gerencial (painel lateral). O modelo padrão não muda: "Duplicar para editar" cria a cópia. Na cópia
 * dá para renomear, reordenar (arrastando, com os botões ou com as setas do teclado no cabo da linha), escolher grupos,
 * categorias ou fórmula de cada linha, usar como padrão e apagar. A tela recusa antes de enviar o que o servidor também
 * recusaria (fórmula circular, linha que não existe, categoria em duas linhas) e mostra a mensagem do servidor quando ele recusa.
 * Quem monta usa `key` para recomeçar o rascunho a cada abertura.
 */
export function DreLayoutEditor({ open, onOpenChange, layout, onSaved, onDeleted }: DreLayoutEditorProps) {
  const { can } = useAccess();
  const categories = useCategories();
  const update = useUpdateDreLayout();
  const duplicate = useDuplicateDreLayout();
  const remove = useDeleteDreLayout();
  const canEdit = can("finance_setup", "edit");
  const editable = canEdit && !layout.isDefault;

  const initial = useMemo(() => JSON.stringify({ name: layout.name, lines: fromLayout(layout).map(toDraft) }), [layout]);
  const [name, setName] = useState(layout.name);
  const [lines, setLines] = useState<Row[]>(() => fromLayout(layout));
  const [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
  const counter = useRef(0);
  const [problems, setProblems] = useState<LayoutProblem[]>([]);
  const [nameProblem, setNameProblem] = useState(false);
  const [serverError, setServerError] = useState<{ message: string; problems: LayoutProblem[] } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [askDiscard, setAskDiscard] = useState(false);
  const [askDelete, setAskDelete] = useState(false);

  const dragFrom = useRef<number | null>(null);
  const focusTarget = useRef<{ key: string; part: Part } | null>(null);
  const controls = useRef(new Map<string, HTMLButtonElement>());
  const alertRef = useRef<HTMLDivElement | null>(null);
  const duplicateKey = useRef(makeIdempotencyKey("dre-dup"));

  const dirty = JSON.stringify({ name, lines: lines.map(toDraft) }) !== initial;
  const busy = update.isPending || duplicate.isPending || remove.isPending;
  const labelOf = (key: string) => lines.find((line) => line.key === key)?.label || key;
  const categoryName = (id: string) => (categories.data ?? []).find((item) => item.id === id)?.name ?? "categoria removida";
  const activeCategories = (categories.data ?? []).filter((item) => item.active);

  useEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = null;
    const button = controls.current.get(`${target.key}:${target.part}`);
    const fallback = controls.current.get(`${target.key}:handle`);
    if (button && !button.disabled) button.focus();
    else fallback?.focus();
  }, [lines]);

  const showAlert = problems.length > 0 || nameProblem || serverError !== null;
  useEffect(() => {
    if (showAlert) alertRef.current?.focus();
  }, [showAlert, problems, serverError]);

  const requestClose = () => (dirty ? setAskDiscard(true) : onOpenChange(false));

  const patchLine = (index: number, patch: Partial<DreLineDraft>) =>
    setLines((current) => current.map((line, i) => (i === index ? { ...line, ...patch } : line)));

  /** Linha nova: a chave acompanha o nome (e as fórmulas que já a citam acompanham a chave). Linha que já existe mantém a chave. */
  const rename = (index: number, label: string) => {
    const line = lines[index]!;
    if (!fresh.has(line.uid)) return patchLine(index, { label });
    const newKey = uniqueKey(label, lines.filter((_, i) => i !== index).map((item) => item.key));
    setLines((current) => current.map((item, i) => {
      if (i === index) return { ...item, label, key: newKey };
      if (item.kind !== "formula" || !item.formula) return item;
      return { ...item, formula: { ...item.formula, terms: item.formula.terms.map((term) => (term.key === line.key ? { ...term, key: newKey } : term)) } };
    }));
  };

  const changeKind = (index: number, kind: DreLineKind) => patchLine(index, {
    kind,
    dreGroups: kind === "grupos" ? [] : null,
    categoryIds: kind === "categorias" ? [] : null,
    formula: kind === "formula" ? { op: "soma", terms: [] } : null,
    showPercent: kind === "titulo" ? false : lines[index]!.showPercent,
  });

  const move = (index: number, delta: -1 | 1, part: Part) => {
    const next = moveLine(lines, index, delta);
    const line = lines[index]!;
    if (next === lines) return;
    focusTarget.current = { key: line.uid, part };
    setLines(next);
    setAnnouncement(`“${line.label}” agora é a linha ${index + delta + 1} de ${lines.length}.`);
  };

  const addLine = () => {
    const key = uniqueKey("Nova linha", lines.map((line) => line.key));
    const uid = `nova-${counter.current += 1}`;
    setLines((current) => [...current, { uid, key, label: "", kind: "grupos", dreGroups: [], categoryIds: null, formula: null, showPercent: true }]);
    setFresh((current) => new Set([...current, uid]));
  };

  const removeLine = (index: number) => setLines((current) => current.filter((_, i) => i !== index));

  const save = async () => {
    setServerError(null);
    const found = validateDraftLayout(lines.map(toDraft));
    const badName = name.trim() === "";
    setProblems(found);
    setNameProblem(badName);
    if (found.length > 0 || badName) return;
    try {
      const saved = await update.mutateAsync({ id: layout.id, patch: { name: name.trim(), lines: lines.map(toDraft).map(clean) } });
      toast.success("Modelo de DRE salvo.");
      onSaved?.(saved);
      onOpenChange(false);
    } catch (error) {
      const info = reportsErrorInfo(error);
      setServerError({ message: info.message, problems: info.problems ?? [] });
    }
  };

  const makeDefault = async () => {
    setServerError(null);
    try {
      const saved = await update.mutateAsync({ id: layout.id, patch: { isDefault: true } });
      toast.success(`“${layout.name}” agora é o modelo padrão.`);
      onSaved?.(saved);
    } catch (error) {
      setServerError({ message: reportsErrorInfo(error).message, problems: [] });
    }
  };

  const copy = async () => {
    setServerError(null);
    try {
      const created = await duplicate.mutateAsync({ id: layout.id, name: `Cópia de ${layout.name}`, idempotencyKey: duplicateKey.current });
      duplicateKey.current = makeIdempotencyKey("dre-dup");
      toast.success("Cópia criada. Agora você pode editar as linhas.");
      onSaved?.(created);
    } catch (error) {
      setServerError({ message: reportsErrorInfo(error).message, problems: [] });
    }
  };

  const confirmDelete = async () => {
    setServerError(null);
    try {
      await remove.mutateAsync(layout.id);
      setAskDelete(false);
      toast.success("Modelo apagado.");
      onDeleted?.();
      onOpenChange(false);
    } catch (error) {
      setAskDelete(false);
      setServerError({ message: reportsErrorInfo(error).message, problems: [] });
    }
  };

  const listed = [...problems, ...(serverError?.problems ?? [])];
  const problemsOf = (key: string) => listed.filter((problem) => problem.key === key);

  const footer = editable ? (
    <>
      <Button type="button" onClick={() => void save()} disabled={busy}>
        {update.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
        Salvar modelo
      </Button>
      <Button type="button" variant="outline" onClick={() => void makeDefault()} disabled={busy}>Usar como padrão</Button>
      <Button type="button" variant="outline" className="text-danger" onClick={() => setAskDelete(true)} disabled={busy}>
        <Trash2 aria-hidden="true" />
        Apagar modelo
      </Button>
    </>
  ) : canEdit && layout.isDefault ? (
    <Button type="button" onClick={() => void copy()} disabled={busy}>
      {duplicate.isPending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
      Duplicar para editar
    </Button>
  ) : null;

  return (
    <>
      <SidePanel open={open} onOpenChange={(next) => (next ? onOpenChange(true) : requestClose())} title="Modelo de DRE" footer={footer}>
        <div className="space-y-4">
          {layout.isDefault ? (
            <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">
              Este é o modelo padrão da empresa. Ele não muda: faça uma cópia para ajustar as linhas ao seu jeito.
            </p>
          ) : !canEdit ? (
            <p className="rounded-md border border-border bg-muted/40 p-3 text-sm text-foreground">Você pode ver o modelo, mas não alterar. Peça a quem administra a empresa.</p>
          ) : (
            <p className="text-sm text-muted-foreground">O que você mudar vale para os meses abertos. Mês já fechado no financeiro continua com o modelo de antes.</p>
          )}

          {showAlert ? (
            <div ref={alertRef} tabIndex={-1} role="alert" className="space-y-2 rounded-md border border-danger/50 bg-danger/10 p-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {serverError ? <p className="font-medium">{serverError.message}</p> : <p className="font-medium">Corrija antes de salvar:</p>}
              {nameProblem ? <p>Dê um nome ao modelo.</p> : null}
              {listed.length > 0 ? (
                <ul className="list-disc space-y-1 pl-5">
                  {listed.map((problem, index) => <li key={`${problem.key}-${problem.code}-${index}`}>{`“${labelOf(problem.key)}”: ${problem.message}`}</li>)}
                </ul>
              ) : null}
            </div>
          ) : null}

          <div className="space-y-1.5">
            <label htmlFor="dre-nome" className="text-sm font-medium text-foreground">Nome do modelo</label>
            <Input id="dre-nome" value={name} disabled={!editable} maxLength={120} onChange={(event) => setName(event.target.value)} />
          </div>

          <p role="status" className="sr-only">{announcement}</p>

          {editable ? (
            <>
              <ol aria-label="Linhas do modelo" className="space-y-3">
                {lines.map((line, index) => {
                  const own = problemsOf(line.key);
                  const set = (part: Part) => (node: HTMLButtonElement | null) => {
                    if (node) controls.current.set(`${line.uid}:${part}`, node);
                    else controls.current.delete(`${line.uid}:${part}`);
                  };
                  const number = index + 1;
                  const shown = line.label || "linha nova";
                  return (
                    <li
                      key={line.uid}
                      draggable
                      onDragStart={(event) => { dragFrom.current = index; if (event.dataTransfer) event.dataTransfer.effectAllowed = "move"; }}
                      onDragOver={(event) => { if (dragFrom.current !== null) event.preventDefault(); }}
                      onDrop={(event) => {
                        event.preventDefault();
                        const from = dragFrom.current;
                        dragFrom.current = null;
                        if (from === null) return;
                        setLines((current) => reorderLine(current, from, index));
                        setAnnouncement(`“${lines[from]!.label}” agora é a linha ${index + 1} de ${lines.length}.`);
                      }}
                      className="space-y-3 rounded-lg border border-border bg-card p-3"
                    >
                      <div className="flex items-center gap-2">
                        <button
                          ref={set("handle")}
                          type="button"
                          aria-label={`Mover “${shown}”. Use as setas para cima e para baixo.`}
                          className="inline-flex size-9 shrink-0 cursor-grab items-center justify-center rounded-md border border-input text-muted-foreground hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onKeyDown={(event) => {
                            if (event.key === "ArrowUp") { event.preventDefault(); move(index, -1, "handle"); }
                            if (event.key === "ArrowDown") { event.preventDefault(); move(index, 1, "handle"); }
                          }}
                        >
                          <GripVertical className="size-4" aria-hidden="true" />
                        </button>
                        <Input aria-label={`Nome da linha ${number}`} placeholder="Nome da linha" value={line.label} maxLength={120} onChange={(event) => rename(index, event.target.value)} />
                        <button ref={set("up")} type="button" aria-label={`Subir “${shown}”`} disabled={index === 0} onClick={() => move(index, -1, "up")} className={buttonVariants({ variant: "outline", size: "icon" })}>
                          <ArrowUp aria-hidden="true" />
                        </button>
                        <button ref={set("down")} type="button" aria-label={`Descer “${shown}”`} disabled={index === lines.length - 1} onClick={() => move(index, 1, "down")} className={buttonVariants({ variant: "outline", size: "icon" })}>
                          <ArrowDown aria-hidden="true" />
                        </button>
                        <Button type="button" variant="ghost" size="icon" aria-label={`Remover “${shown}”`} onClick={() => removeLine(index)}>
                          <X aria-hidden="true" />
                        </Button>
                      </div>

                      <div className="flex flex-wrap items-center gap-3">
                        <NativeSelect aria-label={`Tipo da linha ${number}`} className="w-auto min-w-0 flex-1" value={line.kind} onChange={(event) => changeKind(index, event.target.value as DreLineKind)}>
                          {(Object.keys(KIND_LABELS) as DreLineKind[]).map((kind) => <option key={kind} value={kind}>{KIND_LABELS[kind]}</option>)}
                        </NativeSelect>
                        {line.kind !== "titulo" ? (
                          <label className="flex cursor-pointer items-center gap-2 text-sm">
                            <input type="checkbox" className="size-4 accent-primary" checked={line.showPercent} onChange={(event) => patchLine(index, { showPercent: event.target.checked })} />
                            Mostrar % da receita
                          </label>
                        ) : null}
                      </div>

                      {line.kind === "grupos" ? (
                        <fieldset className="min-w-0">
                          <legend className="sr-only">{`Grupos da linha ${number}`}</legend>
                          <div className="flex flex-wrap gap-x-4 gap-y-2">
                            {GROUPS.map((group) => (
                              <label key={group} className="flex cursor-pointer items-center gap-2 text-sm">
                                <input type="checkbox" className="size-4 accent-primary" checked={(line.dreGroups ?? []).includes(group)} onChange={() => patchLine(index, { dreGroups: toggleIn(line.dreGroups, group) })} />
                                {GROUP_LABELS[group]}
                              </label>
                            ))}
                          </div>
                        </fieldset>
                      ) : null}

                      {line.kind === "categorias" ? (
                        <fieldset className="min-w-0">
                          <legend className="sr-only">{`Categorias da linha ${number}`}</legend>
                          {categories.isPending ? <p className="text-sm text-muted-foreground">Carregando as categorias…</p> : activeCategories.length === 0 ? (
                            <p className="text-sm text-muted-foreground">Nenhuma categoria cadastrada. Cadastre em Configurações do financeiro.</p>
                          ) : (
                            <div className="flex flex-wrap gap-x-4 gap-y-2">
                              {activeCategories.map((category) => (
                                <label key={category.id} className="flex cursor-pointer items-center gap-2 text-sm">
                                  <input type="checkbox" className="size-4 accent-primary" checked={(line.categoryIds ?? []).includes(category.id)} onChange={() => patchLine(index, { categoryIds: toggleIn(line.categoryIds, category.id) })} />
                                  {`${category.name} (${category.kind})`}
                                </label>
                              ))}
                            </div>
                          )}
                        </fieldset>
                      ) : null}

                      {line.kind === "formula" ? (
                        <div className="space-y-2">
                          {(line.formula?.terms ?? []).map((term, termIndex) => {
                            const terms = line.formula!.terms;
                            const setTerm = (patch: Partial<typeof term>) => patchLine(index, { formula: { op: "soma", terms: terms.map((item, i) => (i === termIndex ? { ...item, ...patch } : item)) } });
                            return (
                              <div key={termIndex} className="flex items-center gap-2">
                                <NativeSelect aria-label={`Sinal da linha ${termIndex + 1} da fórmula de “${line.label}”`} className="w-28 shrink-0" value={String(term.sign)} onChange={(event) => setTerm({ sign: event.target.value === "-1" ? -1 : 1 })}>
                                  <option value="1">+ soma</option>
                                  <option value="-1">− subtrai</option>
                                </NativeSelect>
                                <NativeSelect aria-label={`Linha ${termIndex + 1} da fórmula de “${line.label}”`} className="min-w-0 flex-1" value={term.key} onChange={(event) => setTerm({ key: event.target.value })}>
                                  {!lines.some((item) => item.key === term.key) ? <option value={term.key}>{`${term.key} (não existe)`}</option> : null}
                                  {lines.map((item) => <option key={item.key} value={item.key}>{item.label || item.key}</option>)}
                                </NativeSelect>
                                <Button type="button" variant="ghost" size="icon" aria-label={`Tirar a linha ${termIndex + 1} da fórmula de “${line.label}”`} onClick={() => patchLine(index, { formula: { op: "soma", terms: terms.filter((_, i) => i !== termIndex) } })}>
                                  <X aria-hidden="true" />
                                </Button>
                              </div>
                            );
                          })}
                          <Button
                            type="button" variant="outline" size="sm" aria-label={`Adicionar linha à fórmula de “${line.label}”`}
                            onClick={() => patchLine(index, { formula: { op: "soma", terms: [...(line.formula?.terms ?? []), { key: (lines.find((item) => item.key !== line.key) ?? line).key, sign: 1 }] } })}
                          >
                            <Plus aria-hidden="true" />
                            Linha na fórmula
                          </Button>
                        </div>
                      ) : null}

                      {own.length > 0 ? <p className="text-sm font-medium text-danger">{own.map((problem) => problem.message).join(" ")}</p> : null}
                    </li>
                  );
                })}
              </ol>
              <Button type="button" variant="outline" onClick={addLine}>
                <Plus aria-hidden="true" />
                Adicionar linha
              </Button>
            </>
          ) : (
            <ol aria-label="Linhas do modelo" tabIndex={0} className="space-y-2 rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              {layout.lines.map((line, index) => (
                <li key={line.key} className="rounded-md border border-border p-2 text-sm">
                  <p className="font-medium text-foreground">{`${index + 1}. ${line.label}`}</p>
                  <p className="text-muted-foreground">{describe(line, (key) => layout.lines.find((item) => item.key === key)?.label ?? key, categoryName)}</p>
                </li>
              ))}
            </ol>
          )}
        </div>
      </SidePanel>

      <DiscardChangesDialog open={askDiscard} onKeepEditing={() => setAskDiscard(false)} onDiscard={() => { setAskDiscard(false); onOpenChange(false); }} />

      <AlertDialog open={askDelete} onOpenChange={(next) => (remove.isPending ? undefined : setAskDelete(next))}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Apagar este modelo?</AlertDialogTitle>
            <AlertDialogDescription>{`O modelo “${layout.name}” será apagado. Os lançamentos não mudam: só some esta forma de montar o DRE.`}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancelar</AlertDialogCancel>
            <AlertDialogAction className={buttonVariants({ variant: "destructive" })} disabled={remove.isPending} onClick={(event) => { event.preventDefault(); void confirmDelete(); }}>
              Apagar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
