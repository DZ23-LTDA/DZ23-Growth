import { useMutation } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Loader2, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";

import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { bpToPercentText, parsePercentToBp } from "@/features/pricing/api";
import { ConfirmDelete, TextField } from "@/features/pricing/pricing-ui";

import {
  CRM_FORM_LIMITS,
  createPipeline,
  createStage,
  crmErrorInfo,
  deleteStage,
  reorderStages,
  updatePipeline,
  updateStage,
  type CrmPipeline,
  type CrmStage,
  type CrmStageKind,
} from "./api";

export interface StagesEditorProps {
  pipeline: CrmPipeline;
  onClose: () => void;
  /** Algo mudou no servidor: quem chama recarrega o funil. Funil novo vem junto para ser escolhido. */
  onChanged: (created?: CrmPipeline) => void;
}

const KIND_LABEL: Record<CrmStageKind, string> = { aberta: "Aberta", ganha: "Ganho", perdida: "Perda" };
const PERCENT = { min: 0, max: 10_000 };

/**
 * F2-G10 — funis e etapas (configurações › editar; o servidor confere de novo). Renomear funil,
 * criar outro funil (nasce com as 5 etapas padrão), renomear etapa, ajustar a chance, subir/descer
 * (a ordem vai inteira, como a C7 exige), criar etapa aberta antes das de fechamento e excluir
 * etapa vazia (409 do servidor explicado). Sem arrastar: botões funcionam com teclado e toque.
 */
export function StagesEditor({ pipeline, onClose, onChanged }: StagesEditorProps) {
  const baseId = useId();
  const stages = [...pipeline.stages].sort((a, b) => a.position - b.position);
  const [pipelineName, setPipelineName] = useState(pipeline.name);
  const [nameError, setNameError] = useState<string | undefined>();
  const [newName, setNewName] = useState("");
  const [newChance, setNewChance] = useState("");
  const [newErrors, setNewErrors] = useState<{ name?: string; chance?: string }>({});
  const [otherPipeline, setOtherPipeline] = useState("");
  const [otherError, setOtherError] = useState<string | undefined>();
  const [toDelete, setToDelete] = useState<CrmStage | null>(null);
  const run = useMutation({ mutationFn: (work: () => Promise<unknown>) => work() });

  const attempt = async (work: () => Promise<unknown>, success: string, after?: (result: unknown) => void) => {
    try {
      const result = await run.mutateAsync(work);
      toast.success(success);
      onChanged();
      after?.(result);
      return true;
    } catch (error) {
      toast.error(crmErrorInfo(error).message);
      onChanged();
      return false;
    }
  };

  const renamePipeline = async () => {
    const name = pipelineName.trim();
    if (!name) {
      setNameError("Digite o nome do funil.");
      return;
    }
    setNameError(undefined);
    await attempt(() => updatePipeline(pipeline.id, { name }), "Nome do funil salvo.");
  };

  const move = async (index: number, step: -1 | 1) => {
    const order = stages.map((stage) => stage.id);
    const target = index + step;
    if (target < 0 || target >= order.length) return;
    [order[index], order[target]] = [order[target]!, order[index]!];
    await attempt(() => reorderStages(pipeline.id, order), "Ordem das etapas salva.");
  };

  const addStage = async () => {
    const name = newName.trim();
    const found: { name?: string; chance?: string } = {};
    if (!name) found.name = "Digite o nome da etapa.";
    let probabilityBp: number | undefined;
    if (newChance.trim()) {
      const parsed = parsePercentToBp(newChance, PERCENT);
      if ("error" in parsed) found.chance = parsed.error;
      else probabilityBp = parsed.bp;
    }
    setNewErrors(found);
    if (found.name || found.chance) return;
    const firstClosing = stages.findIndex((stage) => stage.kind !== "aberta");
    const position = firstClosing < 0 ? stages.length : firstClosing;
    const ok = await attempt(
      () => createStage({ pipelineId: pipeline.id, name, kind: "aberta", ...(probabilityBp === undefined ? {} : { probabilityBp }), position }),
      "Etapa criada.",
    );
    if (ok) {
      setNewName("");
      setNewChance("");
    }
  };

  const createOther = async () => {
    const name = otherPipeline.trim();
    if (!name) {
      setOtherError("Digite o nome do novo funil.");
      return;
    }
    setOtherError(undefined);
    try {
      const created = await run.mutateAsync(() => createPipeline({ name }));
      toast.success("Funil criado com as etapas padrão.");
      setOtherPipeline("");
      onChanged(created as CrmPipeline);
    } catch (error) {
      setOtherError(crmErrorInfo(error).message);
    }
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    const stage = toDelete;
    setToDelete(null);
    await attempt(() => deleteStage(stage.id), `Etapa “${stage.name}” excluída.`);
  };

  return (
    <SidePanel open onOpenChange={(next) => (next ? undefined : onClose())} title="Etapas do funil" footer={<Button type="button" variant="ghost" onClick={onClose}>Fechar</Button>}>
      <div className="space-y-6">
        <section aria-labelledby={`${baseId}-funil`} className="space-y-2">
          <h3 id={`${baseId}-funil`} className="text-sm font-semibold text-foreground">Funil</h3>
          <TextField id={`${baseId}-nome-funil`} label="Nome do funil" value={pipelineName} maxLength={CRM_FORM_LIMITS.maxName} error={nameError} onChange={setPipelineName} />
          <Button type="button" size="sm" variant="outline" disabled={run.isPending} onClick={() => void renamePipeline()}>Salvar nome do funil</Button>
        </section>

        <section aria-labelledby={`${baseId}-etapas`} className="space-y-2">
          <h3 id={`${baseId}-etapas`} className="text-sm font-semibold text-foreground">Etapas</h3>
          <p className="text-xs text-muted-foreground">A chance é a probabilidade de fechar a partir da etapa; o quadro mostra o valor ponderado.</p>
          <ol aria-label="Etapas" className="space-y-3">
            {stages.map((stage, index) => (
              <StageRow
                key={`${stage.id}:${stage.name}:${stage.probabilityBp}`}
                stage={stage}
                index={index}
                last={index === stages.length - 1}
                busy={run.isPending}
                onSave={(change) => attempt(() => updateStage(stage.id, change), "Etapa salva.")}
                onMove={(step) => void move(index, step)}
                onDelete={() => setToDelete(stage)}
              />
            ))}
          </ol>
        </section>

        <section aria-labelledby={`${baseId}-nova`} className="space-y-2 rounded-md border border-border p-3">
          <h3 id={`${baseId}-nova`} className="text-sm font-semibold text-foreground">Nova etapa aberta</h3>
          <TextField id={`${baseId}-nova-nome`} label="Nome da nova etapa" value={newName} maxLength={CRM_FORM_LIMITS.maxName} error={newErrors.name} onChange={setNewName} />
          <TextField id={`${baseId}-nova-chance`} label="Chance (%) da nova etapa" value={newChance} inputMode="decimal" placeholder="Ex.: 40" error={newErrors.chance} onChange={setNewChance} />
          <Button type="button" size="sm" disabled={run.isPending} onClick={() => void addStage()}>
            {run.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
            Adicionar etapa
          </Button>
          <p className="text-xs text-muted-foreground">Entra antes das etapas de ganho e de perda; depois você ajusta a ordem.</p>
        </section>

        <section aria-labelledby={`${baseId}-outro`} className="space-y-2">
          <h3 id={`${baseId}-outro`} className="text-sm font-semibold text-foreground">Outro funil</h3>
          <TextField id={`${baseId}-outro-nome`} label="Nome do novo funil" value={otherPipeline} maxLength={CRM_FORM_LIMITS.maxName} error={otherError} onChange={setOtherPipeline} help="Ex.: Licitações, Revenda. Nasce com as 5 etapas padrão." />
          <Button type="button" size="sm" variant="outline" disabled={run.isPending} onClick={() => void createOther()}>Criar funil</Button>
        </section>
      </div>
      <ConfirmDelete
        open={toDelete !== null}
        title={`Excluir a etapa “${toDelete?.name ?? ""}”?`}
        description="Só dá para excluir etapa sem oportunidades. O funil precisa manter ao menos uma etapa aberta, uma de ganho e uma de perda."
        pending={run.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </SidePanel>
  );
}

interface StageRowProps {
  stage: CrmStage;
  index: number;
  last: boolean;
  busy: boolean;
  onSave: (change: { name?: string; probabilityBp?: number }) => Promise<boolean>;
  onMove: (step: -1 | 1) => void;
  onDelete: () => void;
}

function StageRow({ stage, index, last, busy, onSave, onMove, onDelete }: StageRowProps) {
  const baseId = useId();
  const number = index + 1;
  const [name, setName] = useState(stage.name);
  const [chance, setChance] = useState(bpToPercentText(stage.probabilityBp));
  const [errors, setErrors] = useState<{ name?: string; chance?: string }>({});

  const save = async () => {
    const found: { name?: string; chance?: string } = {};
    const clean = name.trim();
    if (!clean) found.name = "Digite o nome da etapa.";
    const parsed = parsePercentToBp(chance, PERCENT);
    if ("error" in parsed) found.chance = parsed.error;
    setErrors(found);
    if (found.name || found.chance || "error" in parsed) return;
    const change: { name?: string; probabilityBp?: number } = {};
    if (clean !== stage.name) change.name = clean;
    if (parsed.bp !== stage.probabilityBp) change.probabilityBp = parsed.bp;
    if (Object.keys(change).length === 0) return;
    await onSave(change);
  };

  return (
    <li className="space-y-2 rounded-md border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-muted-foreground">{`Etapa ${number}`}</span>
        <span className="rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-foreground">{KIND_LABEL[stage.kind]}</span>
      </div>
      <TextField id={`${baseId}-nome`} label={`Nome da etapa ${number}`} value={name} maxLength={CRM_FORM_LIMITS.maxName} error={errors.name} onChange={setName} />
      <TextField id={`${baseId}-chance`} label={`Chance (%) da etapa ${number}`} value={chance} inputMode="decimal" error={errors.chance} onChange={setChance} />
      <div className="flex flex-wrap gap-1">
        <Button type="button" size="sm" disabled={busy} aria-label={`Salvar etapa ${number}`} onClick={() => void save()}>
          Salvar
        </Button>
        <Button type="button" size="icon" variant="ghost" disabled={busy || index === 0} aria-label={`Subir ${stage.name}`} onClick={() => onMove(-1)}>
          <ArrowUp className="size-4" aria-hidden="true" />
        </Button>
        <Button type="button" size="icon" variant="ghost" disabled={busy || last} aria-label={`Descer ${stage.name}`} onClick={() => onMove(1)}>
          <ArrowDown className="size-4" aria-hidden="true" />
        </Button>
        <Button type="button" size="icon" variant="ghost" disabled={busy} aria-label={`Excluir ${stage.name}`} onClick={onDelete}>
          <Trash2 className="size-4" aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}
