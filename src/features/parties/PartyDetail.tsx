import { Pencil, ShieldAlert, Trash2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { toast } from "sonner";

import { useCompanyZone } from "@/contexts/company-zone";
import { DemoBadge } from "@/components/ds/DemoBadge";
import { MetricValue } from "@/components/ds/MetricValue";
import { RecordHistory } from "@/components/ds/RecordHistory";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useAccess } from "@/features/access/useAccess";
import { PartyPrivacyTab } from "@/features/privacy/PartyPrivacyTab";
import { PartyReceivablesList } from "@/features/sales-reports/PartyReceivablesList";
import { ApiError } from "@/lib/http/ApiError";

import { BUYER_TYPE_LABELS, looksLikePublicBuyer, needsBuyerType } from "../../../backend/shared/src/public-buyer";

import { resourceOfRole, serverCodeOf, type Party, type PartySummary } from "./api";
import { CreditCheckCard } from "./CreditCheckCard";
import {
  ROLE_LABELS,
  SALES_KIND_LABELS,
  formatCents,
  formatDateBR,
  formatPartyDocument,
  partyCity,
  salesStatusLabel,
} from "./format";
import { useDeleteParty, useParty, usePartySales, usePartySummary, useSaveParty } from "./hooks";

export interface PartyDetailProps {
  partyId: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onEdit: (party: Party) => void;
  onDeleted?: () => void;
}

type SummaryQuery = ReturnType<typeof usePartySummary>;

function MetricCard({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  return (
    <div role="group" aria-labelledby={id} className="space-y-1 rounded-lg border border-border bg-card p-3">
      <p id={id} className="text-sm text-muted-foreground">{label}</p>
      {children}
    </div>
  );
}

function RestrictedNote() {
  return (
    <div className="space-y-1">
      <p className="text-base font-medium text-foreground">Sem acesso</p>
      <p className="text-xs text-muted-foreground">Seu perfil não inclui esta informação.</p>
    </div>
  );
}

/** Valor em centavos de uma parte do resumo, respeitando carregando, erro e "sem acesso". */
function MoneyMetric({ query, section, cents, source, zeroNote }: {
  query: SummaryQuery;
  section: "sales" | "receivables";
  cents: (summary: PartySummary) => number | null;
  source: string;
  zeroNote?: string;
}) {
  if (query.isPending) return <p className="text-sm text-muted-foreground">Carregando…</p>;
  if (query.isError) {
    return <MetricValue status="indisponivel" format="brl" source={source} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }
  if (query.data.restricted.includes(section)) return <RestrictedNote />;
  const value = cents(query.data);
  if (value === null) {
    return <MetricValue status="indisponivel" format="brl" source={source} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />;
  }
  return (
    <>
      <MetricValue status="ok" value={value / 100} format="brl" source={source} />
      {value === 0 && zeroNote ? <p className="text-sm text-muted-foreground">{zeroNote}</p> : null}
    </>
  );
}

function SummaryTab({ query }: { query: SummaryQuery }) {
  const companyZone = useCompanyZone();
  const data = query.data;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <MetricCard label="Total vendido">
        <MoneyMetric
          query={query}
          section="sales"
          source="Vendas confirmadas deste cadastro"
          cents={(summary) => summary.totalSoldCents}
          zeroNote={data?.salesCount === 0 ? "Nenhuma venda" : undefined}
        />
      </MetricCard>
      <MetricCard label="Em aberto">
        <MoneyMetric query={query} section="receivables" source="Contas a receber em aberto hoje deste cadastro" cents={(summary) => summary.openReceivablesCents} />
      </MetricCard>
      <MetricCard label="Atrasado">
        <MoneyMetric query={query} section="receivables" source="Contas a receber vencidas hoje deste cadastro" cents={(summary) => summary.overdueReceivablesCents} />
      </MetricCard>
      <MetricCard label="Última compra">
        {query.isPending ? <p className="text-sm text-muted-foreground">Carregando…</p> : null}
        {query.isError ? (
          <MetricValue status="indisponivel" format="int" source="Vendas confirmadas deste cadastro" action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
        ) : null}
        {data && data.restricted.includes("sales") ? <RestrictedNote /> : null}
        {data && !data.restricted.includes("sales") ? (
          <p className="text-2xl font-semibold tabular-nums text-foreground">
            {data.lastSaleAt ? formatDateBR(data.lastSaleAt, companyZone) : <span className="text-base font-medium">Nenhuma compra ainda</span>}
          </p>
        ) : null}
      </MetricCard>
      {data && !data.restricted.includes("sales") && data.quotesOpen !== null ? (
        <MetricCard label="Orçamentos em aberto">
          <MetricValue status="ok" value={data.quotesOpen} format="int" source="Orçamentos em rascunho, enviados ou aprovados" />
        </MetricCard>
      ) : null}
    </div>
  );
}

function SalesTab({ partyId, allowed }: { partyId: string; allowed: boolean }) {
  const companyZone = useCompanyZone();
  const sales = usePartySales(partyId, allowed);
  if (!allowed) {
    return <p className="text-sm text-muted-foreground">Seu perfil não inclui vendas. Peça a quem administra a empresa para liberar.</p>;
  }
  if (sales.isPending) return <ScreenState kind="loading" title="Carregando as vendas…" />;
  if (sales.isError) {
    return (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar as vendas"
        description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void sales.refetch() }} />
    );
  }
  if (sales.data.length === 0) {
    return <p className="text-sm text-muted-foreground">Nenhum orçamento, pedido ou venda para este cadastro ainda.</p>;
  }
  return (
    <ul aria-label="Vendas deste cadastro" className="space-y-2">
      {sales.data.map((doc) => (
        <li key={doc.id} className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border p-3 text-sm">
          <span className="font-medium text-foreground">{SALES_KIND_LABELS[doc.kind] ?? "Documento"} nº {doc.number}</span>
          <span className="tabular-nums text-foreground">{formatCents(doc.totals.totalCents)}</span>
          <span className="w-full text-muted-foreground">{formatDateBR(doc.issueDate, companyZone)} · {salesStatusLabel(doc.status)}</span>
        </li>
      ))}
    </ul>
  );
}

/** F2-G8: títulos a receber pela rota da pessoa (F2-FIX7), com "Venda nº N" ligando à venda. */
function FinanceTab({ partyId, allowed }: { partyId: string; allowed: boolean }) {
  return <PartyReceivablesList partyId={partyId} allowed={allowed} />;
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError && error.message ? error.message : fallback;
}

/**
 * F2-G1 — ficha 360° da pessoa num painel lateral: Resumo (cartões `MetricValue` do F2-C8),
 * Vendas, Financeiro, Crédito (`CreditCheckCard`) e Histórico (`RecordHistory`). Cada aba
 * respeita o próprio acesso; sem acesso, explica — nunca mostra zero no lugar.
 */
export function PartyDetail({ partyId, open, onOpenChange, onEdit, onDeleted }: PartyDetailProps) {
  const companyZone = useCompanyZone();
  const { can } = useAccess();
  const partyQuery = useParty(open ? partyId : null);
  const party = partyQuery.data;
  const summary = usePartySummary(party?.id ?? "", Boolean(open && party));
  const remove = useDeleteParty();
  const save = useSaveParty();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [inUse, setInUse] = useState<string | null>(null);
  const [tab, setTab] = useState("resumo");
  // F2-FIX14: a lista reaproveita o painel ao trocar de pessoa; o aviso "em uso" e a confirmação de
  // exclusão são da pessoa anterior e não podem aparecer na nova.
  const [shownPartyId, setShownPartyId] = useState(partyId);
  if (shownPartyId !== partyId) {
    setShownPartyId(partyId);
    setInUse(null);
    setConfirmDelete(false);
  }

  const title = party ? party.name : partyQuery.isError ? "Cadastro" : "Carregando cadastro…";
  let body: ReactNode;

  if (!partyId || partyQuery.isPending) {
    body = <ScreenState kind="loading" title="Carregando o cadastro…" />;
  } else if (partyQuery.isError || !party) {
    const status = partyQuery.error instanceof ApiError ? partyQuery.error.httpStatus : undefined;
    body = status === 403 ? (
      <ScreenState kind="forbidden" headingLevel="h2" title="Sem permissão para ver este cadastro" />
    ) : status === 404 ? (
      <ScreenState kind="empty" headingLevel="h2" title="Não encontramos este cadastro"
        description="Ele pode ter sido excluído ou ser de outra empresa. Volte à lista e busque de novo." />
    ) : (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar o cadastro"
        description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void partyQuery.refetch() }} />
    );
  } else {
    const anonymized = Boolean(party.anonymizedAt) || summary.data?.anonymized === true;
    const canEdit = !anonymized && party.roles.every((role) => can(resourceOfRole(role), "edit"));
    // F2-FIX7: cadastro anonimizado não é alterado nem excluído (o servidor responde 409 PARTY_ANONYMIZED).
    const canDelete = !anonymized && party.roles.every((role) => can(resourceOfRole(role), "delete"));
    // F2-H4: a aba Privacidade aparece para quem tem alguma ação em privacy_requests.
    const showPrivacy = can("privacy_requests", "view") || can("privacy_requests", "create") || can("privacy_requests", "approve");
    const creditStatus = anonymized ? null : summary.data?.creditStatus ?? party.creditStatus;

    body = (
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {party.roles.map((role) => <Badge key={role} variant="secondary">{ROLE_LABELS[role]}</Badge>)}
          {!party.active ? <Badge variant="outline">Inativo</Badge> : null}
          {party.isDemo ? <DemoBadge /> : null}
        </div>

        {anonymized ? (
          <div role="note" className="flex gap-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>
              Cadastro anonimizado a pedido do titular (LGPD). Os dados pessoais foram apagados; o mínimo que a lei manda
              guardar fica nas vendas e títulos{party.retentionUntil ? ` até ${formatDateBR(party.retentionUntil, companyZone)}` : ""}.
            </p>
          </div>
        ) : null}

        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-muted-foreground">Documento</dt><dd className="break-words text-foreground">{formatPartyDocument(party.document)}</dd></div>
          <div><dt className="text-muted-foreground">Cidade</dt><dd className="text-foreground">{partyCity(party)}</dd></div>
          <div><dt className="text-muted-foreground">E-mail</dt><dd className="break-words text-foreground">{party.email ?? "—"}</dd></div>
          <div><dt className="text-muted-foreground">Telefone</dt><dd className="text-foreground">{party.phone ?? party.mobile ?? "—"}</dd></div>
          {party.buyerType || (party.roles.includes("customer") && needsBuyerType(party)) ? (
            <div><dt className="text-muted-foreground">Tipo de comprador</dt><dd className="text-foreground">{party.buyerType ? BUYER_TYPE_LABELS[party.buyerType] : `Falta responder${looksLikePublicBuyer(party.name) ? ": parece um órgão público" : ""}. Edite o cadastro, na parte Fiscal, antes da primeira venda de 2027.`}</dd></div>
          ) : null}
        </dl>

        {canEdit || canDelete ? (
          <div className="flex flex-wrap gap-2">
            {canEdit ? (
              <Button type="button" size="sm" onClick={() => onEdit(party)}>
                <Pencil className="mr-1.5 size-4" aria-hidden="true" />
                Editar
              </Button>
            ) : null}
            {canDelete ? (
              <Button type="button" size="sm" variant="outline" onClick={() => { setInUse(null); setConfirmDelete(true); }}>
                <Trash2 className="mr-1.5 size-4" aria-hidden="true" />
                Excluir
              </Button>
            ) : null}
          </div>
        ) : null}

        {inUse ? (
          <div role="alert" className="space-y-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground">
            <p>{inUse}</p>
            {canEdit && party.active ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={save.isPending}
                onClick={() => save.mutate(
                  { id: party.id, body: { active: false } },
                  {
                    onSuccess: () => { setInUse(null); toast.success("Cadastro inativado"); },
                    onError: (error) => toast.error("Não foi possível inativar", { description: messageOf(error, "Tente de novo.") }),
                  },
                )}
              >
                Inativar cadastro
              </Button>
            ) : null}
          </div>
        ) : null}

        <Tabs value={tab} onValueChange={setTab}>
          <TabsList className="flex h-auto w-full flex-wrap justify-start">
            <TabsTrigger value="resumo">Resumo</TabsTrigger>
            <TabsTrigger value="vendas">Vendas</TabsTrigger>
            <TabsTrigger value="financeiro">Financeiro</TabsTrigger>
            <TabsTrigger value="credito">Crédito</TabsTrigger>
            {showPrivacy ? <TabsTrigger value="privacidade">Privacidade</TabsTrigger> : null}
            <TabsTrigger value="historico">Histórico</TabsTrigger>
          </TabsList>
          <TabsContent value="resumo" className="pt-3"><SummaryTab query={summary} /></TabsContent>
          <TabsContent value="vendas" className="pt-3"><SalesTab partyId={party.id} allowed={can("sales", "view")} /></TabsContent>
          <TabsContent value="financeiro" className="pt-3"><FinanceTab partyId={party.id} allowed={can("finance_receivables", "view")} /></TabsContent>
          <TabsContent value="credito" className="pt-3">
            <CreditCheckCard party={party} creditStatus={creditStatus} anonymized={anonymized} />
          </TabsContent>
          {showPrivacy ? (
            <TabsContent value="privacidade" className="pt-3"><PartyPrivacyTab party={party} anonymized={anonymized} /></TabsContent>
          ) : null}
          <TabsContent value="historico" className="pt-3"><RecordHistory resource="parties" recordId={party.id} /></TabsContent>
        </Tabs>

        <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Excluir {party.name}?</AlertDialogTitle>
              <AlertDialogDescription>
                O cadastro sai das listas e da busca. Quem tem vendas não pode ser excluído: nesse caso, inative.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Cancelar</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => remove.mutate(party.id, {
                  onSuccess: () => {
                    toast.success("Cadastro excluído");
                    onDeleted?.();
                    onOpenChange(false);
                  },
                  onError: (error) => {
                    const code = serverCodeOf(error);
                    if (code === "PARTY_IN_USE") setInUse(messageOf(error, "Esta pessoa tem vendas. Inative em vez de excluir."));
                    else if (code === "PARTY_ANONYMIZED") {
                      // F2-FIX7: anonimizado em outra tela; a ficha é relida e mostra o aviso da LGPD.
                      toast.error("Este cadastro foi anonimizado", { description: messageOf(error, "Ele não pode mais ser alterado nem excluído.") });
                      void partyQuery.refetch();
                      void summary.refetch();
                    }
                    else toast.error("Não foi possível excluir", { description: messageOf(error, "Tente de novo em instantes.") });
                  },
                })}
              >
                Excluir cadastro
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    );
  }

  return (
    <SidePanel open={open} onOpenChange={onOpenChange} title={title}>
      {body}
    </SidePanel>
  );
}
