import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Settings2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { toast } from "sonner";

import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { isForbidden } from "@/components/ds/useScreenState";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/features/catalog/fields";
import {
  crmErrorInfo,
  deleteOpportunity,
  listOpportunities,
  listPipelines,
  loseOpportunity,
  moveOpportunity,
  placeOptimistically,
  winOpportunity,
  type CreatedQuote,
  type CrmOpportunity,
  type CrmStage,
  type OpportunityFilters,
  type OpportunityPage,
} from "@/features/crm/api";
import { FunnelBoard } from "@/features/crm/FunnelBoard";
import { formatMoneyCents } from "@/features/crm/format";
import { useCrmCompanyId, useCrmPermissions, usePartyNames, useSalespeopleOptions } from "@/features/crm/hooks";
import { crmKeys } from "@/features/crm/keys";
import { LoseDialog } from "@/features/crm/LoseDialog";
import { OpportunityForm } from "@/features/crm/OpportunityForm";
import { OpportunityPanel } from "@/features/crm/OpportunityPanel";
import { QuoteDialog } from "@/features/crm/QuoteDialog";
import { StagesEditor } from "@/features/crm/StagesEditor";
import { ConfirmDelete } from "@/features/pricing/pricing-ui";
import { useAccess } from "@/features/access/useAccess";
import { useRecordFromUrl } from "@/features/search/useRecordFromUrl";
import { usePageTitle } from "@/hooks/usePageTitle";

/** Tela de vendas que abre um documento (`?documento=<id>`, padrão do formulário único F2-G3). */
const SALES_DOCUMENT_PATH = "/dashboard/vendas";

type PendingLoss = { opportunity: CrmOpportunity; stage?: CrmStage; position?: number };
type FormTarget = { opportunity: CrmOpportunity | null; stageId?: string };

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    // F2-J1: sem mudança, sem timer (o timer à toa atualizava a tela 300 ms depois de abrir, à toa).
    if (Object.is(value, debounced)) return undefined;
    const timer = window.setTimeout(() => setDebounced(value), ms);
    return () => window.clearTimeout(timer);
  }, [value, ms, debounced]);
  return debounced;
}

/**
 * F2-G10 — Funil de vendas (Kanban) no domínio novo (`/api/crm/*`, F2-C7). Substitui o
 * Kanban antigo do recurso `deals`, que saiu na F2-I4.
 *
 * Colunas por etapa com soma e valor ponderado; mover arrastando (mouse, toque e teclado) ou pelo
 * painel; "Gerar orçamento" cria o orçamento pela C7 e abre na tela de vendas; "Ganhou" e
 * "Perdeu" (motivo obrigatório); etapas editáveis com configurações › editar. O vendedor "só os
 * seus" recebe do servidor só as próprias oportunidades.
 */
export function FunnelPage() {
  usePageTitle("Funil de vendas");
  const { status } = useAccess();
  const perms = useCrmPermissions();
  if (status === "loading") return <ScreenState kind="loading" title="Conferindo o seu acesso…" />;
  if (!perms.canView) {
    return (
      <div className="space-y-6">
        <PageHeader title="Funil de vendas" />
        <ScreenState kind="forbidden" headingLevel="h2" description="Seu perfil não permite ver o funil. Peça acesso a quem administra a empresa." />
      </div>
    );
  }
  return <FunnelScreen />;
}

function FunnelScreen() {
  const baseId = useId();
  const navigate = useNavigate();
  const companyId = useCrmCompanyId();
  const queryClient = useQueryClient();
  const perms = useCrmPermissions();
  const pipelines = useQuery({ queryKey: crmKeys.pipelines(companyId), queryFn: listPipelines, retry: false });
  const [pipelineId, setPipelineId] = useState<string | null>(null);
  const pipeline = useMemo(() => {
    const list = pipelines.data ?? [];
    return list.find((candidate) => candidate.id === pipelineId) ?? list.find((candidate) => candidate.isDefault) ?? list[0];
  }, [pipelines.data, pipelineId]);
  const [term, setTerm] = useState("");
  const q = useDebounced(term.trim(), 300);
  const [salespersonId, setSalespersonId] = useState("");
  const filters: OpportunityFilters | null = pipeline
    ? { pipelineId: pipeline.id, ...(q ? { q } : {}), ...(salespersonId ? { salespersonId } : {}) }
    : null;
  const listKey = filters ? crmKeys.opportunities(companyId, filters) : crmKeys.opportunityLists(companyId);
  const opportunities = useQuery({
    queryKey: listKey,
    queryFn: () => listOpportunities(filters!),
    enabled: filters !== null,
    retry: false,
  });
  const salespeople = useSalespeopleOptions();
  const items = useMemo(() => opportunities.data?.items ?? [], [opportunities.data]);
  const partyIds = useMemo(() => items.flatMap((item) => (item.partyId ? [item.partyId] : [])), [items]);
  const { can } = useAccess();
  const partyName = usePartyNames(partyIds, can("customers", "view"));
  const salespersonName = (id: string | undefined) => (id ? salespeople.data?.find((person) => person.id === id)?.name : undefined);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selected = selectedId ? items.find((item) => item.id === selectedId) ?? null : null;
  const [formTarget, setFormTarget] = useState<FormTarget | null>(null);
  const [pendingLoss, setPendingLoss] = useState<PendingLoss | null>(null);
  const [quoteFor, setQuoteFor] = useState<CrmOpportunity | null>(null);
  const [toDelete, setToDelete] = useState<CrmOpportunity | null>(null);
  const [editingStages, setEditingStages] = useState(false);

  useRecordFromUrl({
    records: items,
    ready: opportunities.isSuccess,
    onOpen: (record) => setSelectedId(record.id),
    onCreate: () => setFormTarget({ opportunity: null }),
    createResource: "sales",
  });

  const replaceItem = (updated: CrmOpportunity) => {
    queryClient.setQueryData<OpportunityPage>(listKey, (current) =>
      current ? { ...current, items: current.items.map((item) => (item.id === updated.id ? updated : item)) } : current);
    void queryClient.invalidateQueries({ queryKey: crmKeys.opportunity(companyId, updated.id) });
  };

  const refreshAll = () => void queryClient.invalidateQueries({ queryKey: crmKeys.all(companyId) });

  const move = useMutation({
    mutationFn: (input: { opportunity: CrmOpportunity; stage: CrmStage; position?: number; lostReason?: string }) =>
      moveOpportunity(input.opportunity.id, {
        stageId: input.stage.id,
        ...(input.position === undefined ? {} : { position: input.position }),
        ...(input.lostReason ? { lostReason: input.lostReason } : {}),
      }),
    onMutate: async (input) => {
      await queryClient.cancelQueries({ queryKey: listKey });
      const snapshot = queryClient.getQueryData<OpportunityPage>(listKey);
      if (snapshot) {
        const target = snapshot.items.filter((item) => item.stageId === input.stage.id && item.id !== input.opportunity.id).length;
        queryClient.setQueryData<OpportunityPage>(listKey, {
          ...snapshot,
          items: placeOptimistically(snapshot.items, input.opportunity.id, input.stage.id, input.position ?? target),
        });
      }
      return { snapshot };
    },
    onError: (_error, _input, context) => {
      if (context?.snapshot) queryClient.setQueryData(listKey, context.snapshot);
    },
    onSuccess: (updated) => replaceItem(updated),
  });

  const doMove = async (opportunity: CrmOpportunity, stage: CrmStage, position?: number, lostReason?: string) => {
    try {
      await move.mutateAsync({ opportunity, stage, ...(position === undefined ? {} : { position }), ...(lostReason ? { lostReason } : {}) });
      toast.success(`“${opportunity.title}” agora está em ${stage.name}.`);
    } catch (error) {
      const info = crmErrorInfo(error);
      if (info.field === "reason") throw error;
      toast.error(info.message);
      refreshAll();
    }
  };

  const requestMove = (opportunity: CrmOpportunity, stage: CrmStage, position?: number) => {
    if (stage.kind === "perdida") {
      setPendingLoss({ opportunity, stage, ...(position === undefined ? {} : { position }) });
      return;
    }
    void doMove(opportunity, stage, position);
  };

  const close = useMutation({
    mutationFn: (input: { id: string; reason?: string }) =>
      input.reason === undefined ? winOpportunity(input.id) : loseOpportunity(input.id, input.reason),
    onSuccess: (updated) => replaceItem(updated),
  });

  const win = async (opportunity: CrmOpportunity) => {
    try {
      await close.mutateAsync({ id: opportunity.id });
      toast.success("Oportunidade marcada como ganha.");
      setSelectedId(null);
    } catch (error) {
      toast.error(crmErrorInfo(error).message);
      refreshAll();
    }
  };

  /** Perda pelo diálogo: motivo recusado pelo servidor volta ao diálogo; outro erro fecha e avisa. */
  const confirmLoss = async (reason: string) => {
    if (!pendingLoss) return;
    const { opportunity, stage, position } = pendingLoss;
    try {
      if (stage) await move.mutateAsync({ opportunity, stage, ...(position === undefined ? {} : { position }), lostReason: reason });
      else await close.mutateAsync({ id: opportunity.id, reason });
      toast.success("Oportunidade marcada como perdida.");
    } catch (error) {
      const info = crmErrorInfo(error);
      if (info.field === "reason") throw error;
      toast.error(info.message);
      refreshAll();
    }
    setPendingLoss(null);
    setSelectedId(null);
  };

  const remove = useMutation({ mutationFn: (id: string) => deleteOpportunity(id) });
  const confirmDelete = async () => {
    if (!toDelete) return;
    try {
      await remove.mutateAsync(toDelete.id);
      toast.success("Oportunidade excluída.");
      setSelectedId(null);
    } catch (error) {
      toast.error(crmErrorInfo(error).message);
    } finally {
      setToDelete(null);
      refreshAll();
    }
  };

  const onQuoteCreated = (quote: CreatedQuote, opportunity: CrmOpportunity) => {
    replaceItem(opportunity);
    setQuoteFor(null);
    toast.success(`Orçamento nº ${quote.number} gerado.`);
    navigate(`${SALES_DOCUMENT_PATH}?documento=${encodeURIComponent(quote.id)}`);
  };

  const openQuote = (quoteId: string) => navigate(`${SALES_DOCUMENT_PATH}?documento=${encodeURIComponent(quoteId)}`);

  const headerActions = (
    <div className="flex flex-wrap gap-2">
      {perms.canEditStages && pipeline ? (
        <Button type="button" variant="outline" onClick={() => setEditingStages(true)}>
          <Settings2 className="mr-1 size-4" aria-hidden="true" />
          Editar etapas
        </Button>
      ) : null}
      {perms.canCreate && pipeline ? (
        <Button type="button" onClick={() => setFormTarget({ opportunity: null })}>
          <Plus className="mr-1 size-4" aria-hidden="true" />
          Nova oportunidade
        </Button>
      ) : null}
    </div>
  );

  let body;
  if (pipelines.isPending || (pipeline && opportunities.isPending)) {
    body = <ScreenState kind="loading" title="Carregando o funil…" />;
  } else if (isForbidden(pipelines.error) || isForbidden(opportunities.error)) {
    // F2-J1: 403 do servidor é falta de acesso, não falha: "Tentar de novo" não resolveria.
    body = (
      <ScreenState kind="forbidden" headingLevel="h2" title="Sem acesso ao funil"
        description="O seu perfil não permite ver o funil. Peça acesso a quem administra a empresa." />
    );
  } else if (pipelines.isError || opportunities.isError || !pipeline) {
    const info = crmErrorInfo(pipelines.error ?? opportunities.error);
    body = (
      <ScreenState
        kind="error"
        headingLevel="h2"
        description={pipelines.isError || opportunities.isError ? info.message : "Nenhum funil encontrado nesta empresa."}
        action={{ label: "Tentar de novo", onClick: () => { void pipelines.refetch(); void opportunities.refetch(); } }}
      />
    );
  } else {
    const total = opportunities.data?.total ?? items.length;
    const open = items.filter((item) => item.status === "aberta");
    const openCents = open.reduce((sum, item) => sum + item.valueCents, 0);
    const empty = items.length === 0;
    body = (
      <div className="space-y-4">
        {empty && !q && !salespersonId ? (
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nenhuma oportunidade no funil"
            description="Cadastre a primeira oportunidade para acompanhar a venda etapa por etapa e gerar o orçamento daqui."
            {...(perms.canCreate ? { action: { label: "Nova oportunidade", onClick: () => setFormTarget({ opportunity: null }) } } : {})}
          />
        ) : null}
        {empty && (q || salespersonId) ? <p role="status" className="text-sm text-muted-foreground">Nenhuma oportunidade com esses filtros.</p> : null}
        {!empty ? (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {`${open.length} em aberto · ${formatMoneyCents(openCents)}`}
            {total > items.length ? ` · mostrando ${items.length} de ${total}; use a busca para achar as demais` : ""}
          </p>
        ) : null}
        <FunnelBoard
          pipeline={pipeline}
          opportunities={items}
          partyName={partyName}
          salespersonName={salespersonName}
          canMove={perms.canMove}
          onMove={(opportunity, stage, position) => requestMove(opportunity, stage, position)}
          onOpen={(opportunity) => setSelectedId(opportunity.id)}
        />
      </div>
    );
  }

  const busy = move.isPending || close.isPending || remove.isPending;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Funil de vendas"
        description="Acompanhe as oportunidades por etapa. Arraste o cartão (ou use espaço e as setas) para mudar de etapa."
        actions={headerActions}
      />
      {perms.ownOnly ? (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-sm text-foreground">Você vê só as suas oportunidades.</p>
      ) : null}
      {pipeline ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
          {(pipelines.data ?? []).length > 1 ? (
            <Field label="Funil" id={`${baseId}-funil`} className="sm:w-56">
              <NativeSelect id={`${baseId}-funil`} value={pipeline.id} onChange={(event) => setPipelineId(event.target.value)}>
                {(pipelines.data ?? []).map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
          <Field label="Buscar" id={`${baseId}-busca`} className="sm:w-72">
            <Input id={`${baseId}-busca`} type="search" value={term} placeholder="Título, contato ou cliente" onChange={(event) => setTerm(event.target.value)} />
          </Field>
          {!perms.ownOnly && (salespeople.data ?? []).length > 0 ? (
            <Field label="Vendedor" id={`${baseId}-vendedor`} className="sm:w-56">
              <NativeSelect id={`${baseId}-vendedor`} value={salespersonId} onChange={(event) => setSalespersonId(event.target.value)}>
                <option value="">Todos</option>
                {(salespeople.data ?? []).map((person) => (
                  <option key={person.id} value={person.id}>{person.name}</option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
        </div>
      ) : null}
      {body}

      {selected && pipeline ? (
        <OpportunityPanel
          opportunity={selected}
          pipeline={pipeline}
          partyName={partyName}
          salespersonName={salespersonName}
          canChange={perms.canMove(selected)}
          canCreateQuote={perms.canCreate}
          canDelete={perms.canDelete}
          busy={busy}
          onClose={() => setSelectedId(null)}
          onEdit={() => {
            setSelectedId(null);
            setFormTarget({ opportunity: selected });
          }}
          onQuote={() => {
            setSelectedId(null);
            setQuoteFor(selected);
          }}
          onOpenQuote={openQuote}
          onWin={() => void win(selected)}
          onLose={() => setPendingLoss({ opportunity: selected })}
          onMove={(stage) => requestMove(selected, stage)}
          onDelete={() => setToDelete(selected)}
        />
      ) : null}
      {formTarget && pipeline ? (
        <OpportunityForm
          key={formTarget.opportunity?.id ?? "nova"}
          pipeline={pipeline}
          opportunity={formTarget.opportunity}
          {...(formTarget.stageId ? { defaultStageId: formTarget.stageId } : {})}
          onClose={() => setFormTarget(null)}
          onSaved={() => refreshAll()}
        />
      ) : null}
      {quoteFor ? <QuoteDialog opportunity={quoteFor} onClose={() => setQuoteFor(null)} onCreated={onQuoteCreated} /> : null}
      <LoseDialog
        open={pendingLoss !== null}
        title={pendingLoss?.opportunity.title ?? ""}
        onConfirm={confirmLoss}
        onCancel={() => setPendingLoss(null)}
      />
      {editingStages && pipeline ? (
        <StagesEditor
          pipeline={pipeline}
          onClose={() => setEditingStages(false)}
          onChanged={(created) => {
            refreshAll();
            if (created) setPipelineId(created.id);
          }}
        />
      ) : null}
      <ConfirmDelete
        open={toDelete !== null}
        title={`Excluir “${toDelete?.title ?? "oportunidade"}”?`}
        description="A oportunidade sai do funil. Orçamentos já gerados continuam na tela de vendas."
        pending={remove.isPending}
        onCancel={() => setToDelete(null)}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

export default FunnelPage;
