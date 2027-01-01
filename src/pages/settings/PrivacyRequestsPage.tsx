import { AlertTriangle, FilePlus2 } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { useCompanyZone } from "@/contexts/company-zone";
import type { InstantZone } from "@/lib/instante";
import { DataTable, type DataTableColumn } from "@/components/ds/DataTable";
import { Field } from "@/components/ds/Field";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { SidePanel } from "@/components/ds/SidePanel";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { NativeSelect } from "@/features/catalog/fields";
import { formatDateBR } from "@/features/parties/format";
import {
  CHANNEL_LABELS,
  ERASE_PENDING_TEXT,
  STATUS_LABELS,
  SUBJECT_REQUEST_STATUSES,
  SUBJECT_REQUEST_TYPES,
  TYPE_LABELS,
  isAnonymizingRequest,
  isEraseRunning,
  isOpenRequest,
  statusLabel,
  type ResumedRequest,
  type SubjectRequest,
  type SubjectRequestStatus,
  type SubjectRequestType,
} from "@/features/privacy/api";
import { CloseRequestDialog, type CloseOutcome } from "@/features/privacy/CloseRequestDialog";
import { DueStatus } from "@/features/privacy/DueStatus";
import { EraseDoubts } from "@/features/privacy/EraseDoubts";
import { useSubjectRequests } from "@/features/privacy/hooks";
import { LegalHoldNotice } from "@/features/privacy/LegalHoldNotice";
import { SubjectRequestForm } from "@/features/privacy/SubjectRequestForm";
import { usePageTitle } from "@/hooks/usePageTitle";

const PAGE_SIZE = 50;
type StatusFilter = SubjectRequestStatus | "todos";
type TypeFilter = SubjectRequestType | "todos";

const columnsFor = (zone: InstantZone): DataTableColumn<SubjectRequest>[] => [
  { id: "protocolo", header: "Protocolo", cell: (row) => <span className="font-medium tabular-nums">{row.protocol}</span> },
  { id: "titular", header: "Quem pediu", cell: (row) => <span className="break-words">{row.requesterName}</span> },
  { id: "tipo", header: "Tipo", cell: (row) => TYPE_LABELS[row.type] },
  { id: "aberto", header: "Aberto em", cell: (row) => formatDateBR(row.openedAt, zone) },
  { id: "prazo", header: "Prazo", cell: (row) => <DueStatus request={row} /> },
  { id: "situacao", header: "Situação", cell: (row) => statusLabel(row) },
];

function Detail({ request, canApprove, onClose, onResumed, onChanged }: { request: SubjectRequest; canApprove: boolean; onClose: (outcome: CloseOutcome) => void; onResumed: () => void; onChanged: (request: SubjectRequest) => void }) {
  const companyZone = useCompanyZone();
  const [blockedBy, setBlockedBy] = useState<string | undefined>();
  // Decisão gravada: o detalhe só fecha se o pedido andou; senão mostra o pedido de agora e o que ainda segura.
  const afterDecision = (result: ResumedRequest) => {
    if (!result.blockedBy && !result.request.legalHold) return onResumed();
    setBlockedBy(result.blockedBy);
    onChanged(result.request);
  };
  return (
    <div className="space-y-4 text-sm">
      <dl className="grid gap-3 sm:grid-cols-2">
        <div><dt className="text-muted-foreground">Quem pediu</dt><dd className="break-words text-foreground">{request.requesterName}</dd></div>
        <div><dt className="text-muted-foreground">Tipo</dt><dd className="text-foreground">{TYPE_LABELS[request.type]}</dd></div>
        <div><dt className="text-muted-foreground">Canal</dt><dd className="text-foreground">{CHANNEL_LABELS[request.channel]}</dd></div>
        <div><dt className="text-muted-foreground">Situação</dt><dd className="text-foreground">{statusLabel(request)}</dd></div>
        <div><dt className="text-muted-foreground">Aberto em</dt><dd className="text-foreground">{formatDateBR(request.openedAt, companyZone)}</dd></div>
        <div><dt className="text-muted-foreground">Prazo</dt><dd className="text-foreground">{formatDateBR(request.dueAt, companyZone)} · <DueStatus request={request} /></dd></div>
        <div className="sm:col-span-2"><dt className="text-muted-foreground">Cadastro</dt><dd className="text-foreground">{request.partyId ? "Ligado a um cadastro de cliente ou fornecedor" : "Sem cadastro ligado"}</dd></div>
        {request.details ? <div className="sm:col-span-2"><dt className="text-muted-foreground">Detalhes</dt><dd className="whitespace-pre-wrap break-words text-foreground">{request.details}</dd></div> : null}
        {request.response ? <div className="sm:col-span-2"><dt className="text-muted-foreground">Resposta</dt><dd className="whitespace-pre-wrap break-words text-foreground">{request.response}</dd></div> : null}
        {request.legalBasis ? <div className="sm:col-span-2"><dt className="text-muted-foreground">Base legal</dt><dd className="break-words text-foreground">{request.legalBasis}</dd></div> : null}
      </dl>
      {blockedBy && isOpenRequest(request) ? (
        <p role="status" className="rounded-md border border-warning/50 bg-warning/10 p-3 text-foreground">
          <span className="font-medium">O pedido ainda não terminou.</span> <span>{blockedBy}</span>
        </p>
      ) : null}
      {request.legalHold ? <LegalHoldNotice request={request} canApprove={canApprove} onResumed={afterDecision} /> : request.erasePending ? (
        <p className="rounded-md border border-warning/50 bg-warning/10 p-3 text-foreground">
          {ERASE_PENDING_TEXT} Para tentar agora, abra o cadastro da pessoa e use a aba Privacidade.
        </p>
      ) : isAnonymizingRequest(request) && !request.pendingDoubts ? (
        <p className="rounded-md border border-border bg-muted p-3 text-foreground">
          Para anonimizar, abra o cadastro da pessoa (Clientes ou Fornecedores) e use a aba Privacidade: lá aparece o que será apagado e o que a lei manda guardar.
        </p>
      ) : null}
      {request.legalHold ? null : <EraseDoubts request={request} canApprove={canApprove} onChanged={onChanged} />}
      {canApprove && isOpenRequest(request) && !isEraseRunning(request) ? (
        <div className="flex flex-wrap gap-2">
          {request.legalHold ? null : <Button type="button" size="sm" aria-label={`Concluir ${request.protocol}`} onClick={() => onClose("complete")}>Concluir</Button>}
          <Button type="button" size="sm" variant="outline" aria-label={`Recusar ${request.protocol}`} onClick={() => onClose("refuse")}>Recusar</Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * F2-H4 — Configurações › Pedidos de titulares (LGPD): a fila de pedidos (LGPD art. 18) com o prazo
 * de 15 dias em dias corridos e destaque dos que vencem em até 3 dias (ou já venceram). Ver exige
 * `privacy_requests.view`; registrar, `create`; concluir e recusar, `approve` — como no servidor
 * (F2-H3). Quem tem "só os seus" recebe do servidor só os pedidos que registrou.
 */
export function PrivacyRequestsPage() {
  const companyZone = useCompanyZone();
  usePageTitle("Pedidos de titulares (LGPD)");
  const { can } = useAccess();
  const canView = can("privacy_requests", "view");
  const canCreate = can("privacy_requests", "create");
  const canApprove = can("privacy_requests", "approve");
  const statusId = useId();
  const typeId = useId();
  const dueSoonId = useId();
  const [status, setStatus] = useState<StatusFilter>("aberto");
  const [type, setType] = useState<TypeFilter>("todos");
  const [dueSoonOnly, setDueSoonOnly] = useState(false);
  const [incompleteOnly, setIncompleteOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<SubjectRequest | null>(null);
  const [closing, setClosing] = useState<{ request: SubjectRequest; outcome: CloseOutcome } | null>(null);
  const [registering, setRegistering] = useState(false);

  // SEG-13: a contagem dos apagamentos que não terminaram (falha ou item em dúvida) é a do servidor, não a da página; o aviso aparece em qualquer filtro.
  const running = useSubjectRequests({ erasePending: true, page: 1, pageSize: 1 }, canView);
  const incomplete = running.data?.total ?? 0;
  const query = useSubjectRequests({
    ...(status !== "todos" ? { status } : {}),
    ...(type !== "todos" ? { type } : {}),
    ...(dueSoonOnly ? { dueWithinDays: 3 } : {}),
    ...(incompleteOnly ? { erasePending: true } : {}),
    page,
    pageSize: PAGE_SIZE,
  }, canView);

  // O detalhe aberto relê o próprio pedido, não a lista: com um item em dúvida ele passa a "Em andamento" e sai do filtro da página.
  const fresh = useSubjectRequests({ id: selected?.id ?? "", page: 1, pageSize: 1 }, canView && selected !== null).data?.items;
  useEffect(() => {
    setSelected((current) => (current ? fresh?.find((item) => item.id === current.id) ?? current : current));
  }, [fresh]);

  if (!canView) {
    return (
      <ScreenState
        kind="forbidden"
        title="Sem permissão para ver os pedidos de titulares"
        description="Peça acesso a quem administra a empresa: a liberação fica em Configurações › Usuários e perfis (Pedidos de privacidade)."
        action={{ label: "Voltar ao Início", to: "/dashboard" }}
      />
    );
  }

  const data = query.data;
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const dueSoonCount = items.filter((item) => item.dueSoon).length;
  const changeFilter = (apply: () => void) => { setIncompleteOnly(false); apply(); setPage(1); };
  const showIncomplete = () => changeFilter(() => { setStatus("em_andamento"); setType("todos"); setDueSoonOnly(false); setIncompleteOnly(true); });

  let content;
  if (query.isError && !data) {
    content = (
      <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar os pedidos"
        description="Confira a internet e tente de novo." action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
    );
  } else {
    content = (
      <div className="space-y-3">
        {running.isError ? (
          <div role="alert" className="flex flex-wrap items-center gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
            <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>Não deu para conferir se há apagamentos incompletos.</span>
            <Button type="button" size="sm" variant="outline" disabled={running.isFetching} onClick={() => void running.refetch()}>Conferir de novo</Button>
          </div>
        ) : incomplete > 0 ? (
          <div role="note" className="flex flex-wrap items-center gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
            <AlertTriangle className="size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>{incomplete === 1 ? "1 apagamento está incompleto" : `${incomplete} apagamentos estão incompletos`}. O que falhou o sistema tenta de novo sozinho; o que está em dúvida espera a sua decisão.</span>
            {incompleteOnly ? null : <Button type="button" size="sm" variant="outline" onClick={showIncomplete}>Ver os incompletos</Button>}
          </div>
        ) : null}
        {incompleteOnly ? (
          <p className="flex flex-wrap items-center gap-2 text-sm text-foreground">
            Mostrando só os pedidos com apagamento incompleto.
            <Button type="button" size="sm" variant="outline" onClick={() => changeFilter(() => undefined)}>Mostrar todos em andamento</Button>
          </p>
        ) : null}
        {dueSoonCount > 0 ? (
          <p role="note" className="flex items-start gap-2 rounded-md border border-warning/50 bg-warning/10 p-3 text-sm text-foreground">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <span>
              {dueSoonCount === 1 ? "1 pedido vence" : `${dueSoonCount} pedidos vencem`} em até 3 dias (ou já venceram). A LGPD dá 15 dias para responder.
            </span>
          </p>
        ) : null}
        <DataTable
          label="Pedidos de titulares"
          columns={columnsFor(companyZone)}
          rows={items}
          getRowId={(row) => row.id}
          state={query.isPending ? "loading" : "ready"}
          emptyState={(
            <ScreenState
              kind="empty"
              headingLevel="h2"
              title={status === "aberto" && type === "todos" && !dueSoonOnly ? "Nenhum pedido em aberto" : "Nenhum pedido encontrado"}
              description="Quando um titular pedir algo sobre os dados dele, registre aqui ou na ficha da pessoa (aba Privacidade)."
            />
          )}
          onRowClick={(row) => setSelected(row)}
        />
        {total > 0 ? (
          <nav aria-label="Páginas" className="flex flex-wrap items-center justify-between gap-2 text-sm text-muted-foreground">
            <span>{total === 1 ? "1 pedido" : `${total} pedidos`} · página {page} de {pages}</span>
            <span className="flex gap-2">
              <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((current) => current - 1)}>Anterior</Button>
              <Button type="button" variant="outline" size="sm" disabled={page >= pages} onClick={() => setPage((current) => current + 1)}>Próxima</Button>
            </span>
          </nav>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <PageHeader
        title="Pedidos de titulares (LGPD)"
        description="Pedidos de clientes, fornecedores e transportadoras sobre os dados pessoais deles: acesso, correção, portabilidade, anonimização e outros. Prazo de resposta: 15 dias."
        actions={canCreate ? (
          <Button type="button" onClick={() => setRegistering(true)}>
            <FilePlus2 className="mr-1.5 size-4" aria-hidden="true" />
            Registrar pedido
          </Button>
        ) : undefined}
      />

      <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
        <Field label="Situação" id={statusId}>
          <NativeSelect value={status} onChange={(event) => changeFilter(() => setStatus(event.target.value as StatusFilter))}>
            {SUBJECT_REQUEST_STATUSES.map((value) => <option key={value} value={value}>{STATUS_LABELS[value]}</option>)}
            <option value="todos">Todas</option>
          </NativeSelect>
        </Field>
        <Field label="Tipo" id={typeId}>
          <NativeSelect value={type} onChange={(event) => changeFilter(() => setType(event.target.value as TypeFilter))}>
            <option value="todos">Todos</option>
            {SUBJECT_REQUEST_TYPES.map((value) => <option key={value} value={value}>{TYPE_LABELS[value]}</option>)}
          </NativeSelect>
        </Field>
        <div className="flex min-h-9 items-center gap-2">
          <input
            id={dueSoonId}
            type="checkbox"
            className="size-4 cursor-pointer accent-primary"
            checked={dueSoonOnly}
            onChange={(event) => changeFilter(() => setDueSoonOnly(event.target.checked))}
          />
          <label htmlFor={dueSoonId} className="inline-flex min-h-[24px] cursor-pointer items-center text-sm text-foreground">Só os que vencem em até 3 dias</label>
        </div>
      </div>

      <div aria-live="polite" className="sr-only">
        {data ? `${total} ${total === 1 ? "pedido encontrado" : "pedidos encontrados"}` : ""}
      </div>

      {content}

      <SidePanel open={selected !== null} onOpenChange={(next) => { if (!next) setSelected(null); }} title={selected ? `Pedido ${selected.protocol}` : "Pedido"}>
        {selected ? (
          <Detail key={selected.id} request={selected} canApprove={canApprove} onClose={(outcome) => setClosing({ request: selected, outcome })} onResumed={() => setSelected(null)} onChanged={setSelected} />
        ) : null}
      </SidePanel>

      <SidePanel open={registering} onOpenChange={setRegistering} title="Registrar pedido de titular">
        {registering ? <SubjectRequestForm onCancel={() => setRegistering(false)} /> : null}
      </SidePanel>

      {closing ? (
        <CloseRequestDialog
          open
          onOpenChange={(next) => { if (!next) setClosing(null); }}
          request={closing.request}
          outcome={closing.outcome}
          onClosed={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}
