import { useQuery } from "@tanstack/react-query";
import { FileText, Pencil, ThumbsDown, Trophy, Trash2 } from "lucide-react";
import { useId, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import { formatInstant } from "@/lib/instante";
import { Field } from "@/components/ds/Field";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/features/catalog/fields";

import { getOpportunity, type CrmOpportunity, type CrmPipeline, type CrmStage } from "./api";
import { formatDateBR, formatMoneyCents } from "./format";
import { useCrmCompanyId } from "./hooks";
import { crmKeys } from "./keys";

export interface OpportunityPanelProps {
  opportunity: CrmOpportunity;
  pipeline: CrmPipeline;
  partyName: (id: string | undefined) => string | undefined;
  salespersonName: (id: string | undefined) => string | undefined;
  /** Mexer nesta oportunidade (vendas: editar e, no "só os seus", só a própria). */
  canChange: boolean;
  canCreateQuote: boolean;
  canDelete: boolean;
  busy: boolean;
  onClose: () => void;
  onEdit: () => void;
  onQuote: () => void;
  onOpenQuote: (quoteId: string) => void;
  onWin: () => void;
  onLose: () => void;
  /** Mover sem arrastar (WCAG 2.5.7); etapa de perda pede motivo antes. */
  onMove: (stage: CrmStage) => void;
  onDelete: () => void;
}

const STATUS_LABEL = { aberta: "Aberta", ganha: "Ganha", perdida: "Perdida" } as const;

/**
 * F2-G10 — painel da oportunidade: dados, histórico de etapas e as ações (gerar/abrir orçamento,
 * ganhou, perdeu, mover para outra etapa sem arrastar, editar e excluir).
 */
export function OpportunityPanel(props: OpportunityPanelProps) {
  const companyZone = useCompanyZone();
  const { opportunity, pipeline, partyName, salespersonName, canChange, canCreateQuote, canDelete, busy } = props;
  const baseId = useId();
  const companyId = useCrmCompanyId();
  const [needsCustomer, setNeedsCustomer] = useState(false);
  const stages = [...pipeline.stages].sort((a, b) => a.position - b.position);
  const others = stages.filter((stage) => stage.id !== opportunity.stageId);
  const [target, setTarget] = useState(others[0]?.id ?? "");
  const detail = useQuery({
    queryKey: crmKeys.opportunity(companyId, opportunity.id),
    queryFn: () => getOpportunity(opportunity.id),
    retry: false,
  });
  const stageName = (id: string | undefined) => stages.find((stage) => stage.id === id)?.name ?? "etapa excluída";
  const customer = opportunity.partyId ? partyName(opportunity.partyId) ?? "Cliente vinculado" : undefined;

  const quoteAction = () => {
    if (!opportunity.partyId) {
      setNeedsCustomer(true);
      return;
    }
    props.onQuote();
  };

  const footer = (
    <Button type="button" variant="ghost" onClick={props.onClose}>Fechar</Button>
  );

  return (
    <SidePanel open onOpenChange={(next) => (next ? undefined : props.onClose())} title={opportunity.title} footer={footer}>
      <div className="space-y-5">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
          <dt className="text-muted-foreground">Situação</dt>
          <dd className="font-medium text-foreground">{`${STATUS_LABEL[opportunity.status]} · ${stageName(opportunity.stageId)}`}</dd>
          <dt className="text-muted-foreground">Cliente</dt>
          <dd className="text-foreground">{customer ?? "Sem cliente do cadastro"}</dd>
          {opportunity.contactName ? (
            <>
              <dt className="text-muted-foreground">Contato</dt>
              <dd className="text-foreground">{opportunity.contactName}</dd>
            </>
          ) : null}
          <dt className="text-muted-foreground">Valor</dt>
          <dd className="font-semibold tabular-nums text-foreground">{formatMoneyCents(opportunity.valueCents)}</dd>
          <dt className="text-muted-foreground">Vendedor</dt>
          <dd className="text-foreground">{salespersonName(opportunity.salespersonId) ?? "Sem vendedor"}</dd>
          <dt className="text-muted-foreground">Previsão</dt>
          <dd className="text-foreground">{opportunity.expectedCloseDate ? formatDateBR(opportunity.expectedCloseDate) : "Sem data"}</dd>
          {opportunity.lostReason ? (
            <>
              <dt className="text-muted-foreground">Motivo da perda</dt>
              <dd className="text-foreground">{opportunity.lostReason}</dd>
            </>
          ) : null}
        </dl>
        {opportunity.notes ? <p className="whitespace-pre-line rounded-md bg-muted/40 p-3 text-sm text-foreground">{opportunity.notes}</p> : null}

        <section aria-labelledby={`${baseId}-acoes`} className="space-y-3">
          <h3 id={`${baseId}-acoes`} className="text-sm font-semibold text-foreground">Ações</h3>
          <div className="flex flex-wrap gap-2">
            {opportunity.quoteId ? (
              <Button type="button" onClick={() => props.onOpenQuote(opportunity.quoteId!)}>
                <FileText className="mr-1 size-4" aria-hidden="true" />
                Abrir orçamento
              </Button>
            ) : canCreateQuote && canChange && opportunity.status === "aberta" ? (
              <Button type="button" disabled={busy} onClick={quoteAction}>
                <FileText className="mr-1 size-4" aria-hidden="true" />
                Gerar orçamento
              </Button>
            ) : null}
            {canChange && opportunity.status !== "ganha" ? (
              <Button type="button" variant="outline" disabled={busy} onClick={props.onWin}>
                <Trophy className="mr-1 size-4" aria-hidden="true" />
                Ganhou
              </Button>
            ) : null}
            {canChange && opportunity.status !== "perdida" ? (
              <Button type="button" variant="outline" disabled={busy} onClick={props.onLose}>
                <ThumbsDown className="mr-1 size-4" aria-hidden="true" />
                Perdeu
              </Button>
            ) : null}
            {canChange ? (
              <Button type="button" variant="ghost" disabled={busy} onClick={props.onEdit}>
                <Pencil className="mr-1 size-4" aria-hidden="true" />
                Editar
              </Button>
            ) : null}
            {canDelete && canChange ? (
              <Button type="button" variant="ghost" disabled={busy} onClick={props.onDelete}>
                <Trash2 className="mr-1 size-4" aria-hidden="true" />
                Excluir
              </Button>
            ) : null}
          </div>
          {needsCustomer ? (
            <div role="alert" className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-foreground">
              <p>Vincule um cliente à oportunidade antes de gerar o orçamento.</p>
              <Button type="button" size="sm" variant="outline" onClick={props.onEdit}>Editar oportunidade</Button>
            </div>
          ) : null}
          {canChange && others.length > 0 ? (
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
              <Field label="Mover para a etapa" id={`${baseId}-mover`} className="flex-1">
                <NativeSelect id={`${baseId}-mover`} value={target} onChange={(event) => setTarget(event.target.value)}>
                  {others.map((stage) => (
                    <option key={stage.id} value={stage.id}>{stage.name}</option>
                  ))}
                </NativeSelect>
              </Field>
              <Button
                type="button"
                variant="outline"
                disabled={busy || !target}
                onClick={() => {
                  const stage = stages.find((candidate) => candidate.id === target);
                  if (stage) props.onMove(stage);
                }}
              >
                Mover
              </Button>
            </div>
          ) : null}
          {!canChange ? <p className="text-xs text-muted-foreground">Só quem é dono desta oportunidade (ou tem acesso a todas as vendas) pode mexer nela.</p> : null}
        </section>

        <section aria-labelledby={`${baseId}-historico`} className="space-y-2">
          <h3 id={`${baseId}-historico`} className="text-sm font-semibold text-foreground">Histórico de etapas</h3>
          {detail.isPending ? <p className="text-sm text-muted-foreground" role="status">Carregando o histórico…</p> : null}
          {detail.isError ? <p className="text-sm text-muted-foreground">Não foi possível carregar o histórico agora.</p> : null}
          {detail.data && detail.data.history.length === 0 ? <p className="text-sm text-muted-foreground">Ainda não mudou de etapa.</p> : null}
          {detail.data && detail.data.history.length > 0 ? (
            <ol className="space-y-2 text-sm">
              {detail.data.history.map((entry) => (
                <li key={entry.id} className="border-l-2 border-border pl-3">
                  <span className="block text-foreground">
                    {entry.fromStageId ? `${stageName(entry.fromStageId)} → ${stageName(entry.toStageId)}` : `Entrou em ${stageName(entry.toStageId)}`}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {formatInstant(entry.createdAt, companyZone, "curto")}
                    {entry.reason ? ` · ${entry.reason}` : ""}
                  </span>
                </li>
              ))}
            </ol>
          ) : null}
        </section>
      </div>
    </SidePanel>
  );
}
