import { Ban, Copy, Download, FileText, Mail, PencilLine, PlusCircle, RefreshCw, Send, Undo2 } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { useEstablishmentZone } from "../establishment-zone";
import { PageHeader } from "@/components/ds/PageHeader";
import { ScreenState } from "@/components/ds/ScreenState";
import { Button } from "@/components/ui/button";
import { useAccess } from "@/features/access/useAccess";
import { usePartyClients } from "@/features/parties/lookups";

import { fiscalErrorInfo, type FiscalFileKind, type FiscalFileMeta } from "../api";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "../FiscalStatusBadge";
import { brl, dateBr } from "../format";
import { useFiscalEstablishments } from "../hooks";
import { IssuePreviewDialog } from "../issue/IssuePreviewDialog";
import { FISCAL_PATH } from "../paths";

import { detailErrorInfo, type FiscalDocumentDetailData } from "./api";
import { AuthorityValues } from "./AuthorityValues";
import { CancelDialog } from "./CancelDialog";
import { ComplementaryDialog } from "./ComplementaryDialog";
import { CorrectionLetterDialog } from "./CorrectionLetterDialog";
import { DocumentTaxes } from "./DocumentTaxes";
import {
  HAS_FILES,
  isSettling,
  useCancellationDeadline,
  useDocumentDeliveries,
  useDocumentFiles,
  useDownloadFile,
  useFiscalDocumentDetail,
  useModelActions,
  useModelContingency,
  useRefreshDocument,
  useRefreshFiscalViews,
} from "./hooks";
import { FiscalTimeline } from "./FiscalTimeline";
import { HeldReturns } from "./HeldReturns";
import { dateTimeBr, noteHeading, originSummary, reissueTarget, remainingText } from "./labels";
import { ReturnDialog } from "./ReturnDialog";
import { useRelatedReturns } from "./returns-hooks";
import { SendEmailDialog } from "./SendEmailDialog";
import { SettlementLinks } from "./SettlementLinks";

/** Situações em que a nota pode ser corrigida e reenviada (o servidor aceita a tentativa nova só nestas). */
const CAN_REISSUE: readonly FiscalDocumentDetailData["status"][] = ["rejeitada", "denegada", "erro_envio"];

type OpenDialog = "cancelar" | "carta" | "email" | "reemitir" | "devolver" | "complementar" | null;

/** F4-E5: situações em que a nota espera a autoridade — onde faz diferença saber se o emissor tem contingência. */
const AWAITING_AUTHORITY: readonly FiscalDocumentDetailData["status"][] = ["enviando", "processando", "situacao_incerta"];

/** F4-E4: modelos que têm devolução (a devolução de NFC-e sai em NF-e); o servidor confirma pela capacidade do emissor. */
const RETURNABLE: readonly string[] = ["nfe", "nfce"];

const FORBIDDEN_TEXT = "O seu perfil de acesso não inclui as notas fiscais. Peça acesso a quem administra a empresa.";

/** Chave de acesso em grupos de 4 dígitos, só para ler; o que se copia são os 44 dígitos. */
const groupKey = (key: string): string => key.replace(/(\d{4})(?=\d)/gu, "$1 ");

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </>
  );
}

/**
 * F4-I2 — detalhe da nota fiscal: estado, número, série, chave, protocolo e data de autorização (só quando existem), valores
 * do servidor, linha do tempo e as ações que o estado e a permissão deixam: baixar XML e PDF, reenviar por e-mail,
 * reconsultar, carta de correção (só onde o servidor diz que o modelo tem, pelo emissor do estabelecimento), cancelar (com o
 * prazo restante) e corrigir e reenviar uma nota rejeitada; impostos por item com a fonte (snapshot do cálculo) e quem fez
 * cada evento. F4-E4: Devolver (NF-e e NFC-e) e Complementar (NF-e) na nota autorizada de finalidade normal, para quem emite
 * notas e só onde o servidor diz que o emissor faz; as devoluções e complementares entram na linha do tempo.
 */
export function FiscalDocumentDetail({ id }: { id: string }) {
  const { can } = useAccess();
  const canView = can("fiscal", "view");
  const query = useFiscalDocumentDetail(id, canView);

  if (!canView) {
    return <PageSkeleton><ScreenState kind="forbidden" headingLevel="h2" description={FORBIDDEN_TEXT} /></PageSkeleton>;
  }
  if (query.isPending) {
    return <PageSkeleton><ScreenState kind="loading" title="Carregando a nota fiscal…" /></PageSkeleton>;
  }
  if (query.isError) {
    const info = detailErrorInfo(query.error);
    if (info.forbidden) return <PageSkeleton><ScreenState kind="forbidden" headingLevel="h2" description={FORBIDDEN_TEXT} /></PageSkeleton>;
    if (info.notFound) {
      return (
        <PageSkeleton>
          <ScreenState
            kind="empty"
            headingLevel="h2"
            title="Nota fiscal não encontrada"
            description="Ela pode ser de outra empresa ou ter sido removida. Confira a lista de notas."
            action={{ label: "Voltar para as notas fiscais", to: FISCAL_PATH }}
          />
        </PageSkeleton>
      );
    }
    return (
      <PageSkeleton>
        <ScreenState kind="error" headingLevel="h2" title="Não foi possível carregar a nota fiscal" description={fiscalErrorInfo(query.error).message} action={{ label: "Tentar de novo", onClick: () => void query.refetch() }} />
      </PageSkeleton>
    );
  }
  return <Loaded note={query.data} />;
}

function PageSkeleton({ children }: { children: React.ReactNode }) {
  return (
    <div className="space-y-6">
      <PageHeader title="Nota fiscal" />
      {children}
    </div>
  );
}

function Loaded({ note }: { note: FiscalDocumentDetailData }) {
  const noteZone = useEstablishmentZone(note);
  const { can } = useAccess();
  const canEdit = can("fiscal", "edit");
  const canDelete = can("fiscal", "delete");
  const canCreate = can("fiscal", "create");
  const canSetup = can("fiscal_setup", "view");
  const authorized = note.status === "autorizada";

  const establishments = useFiscalEstablishments(canSetup);
  const customers = usePartyClients("customer", { enabled: can("customers") });
  const files = useDocumentFiles(note.id, HAS_FILES.includes(note.status));
  const deliveries = useDocumentDeliveries(note.id, true);
  const actions = useModelActions(note.type, note.establishmentId, (canEdit || canCreate) && authorized);
  const returnable = RETURNABLE.includes(note.type) && note.purpose === "normal";
  const related = useRelatedReturns(note.id, returnable);
  // Quem acompanha a nota pendente (reconsultar = notas fiscais: editar) vê se o emissor tem contingência neste modelo.
  const contingency = useModelContingency(note.type, note.establishmentId, canEdit && AWAITING_AUTHORITY.includes(note.status));
  const deadline = useCancellationDeadline(note.id, canDelete && authorized);
  const refresh = useRefreshDocument(note.id);
  const refreshViews = useRefreshFiscalViews();
  const download = useDownloadFile();
  const [dialog, setDialog] = useState<OpenDialog>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const establishmentName = (establishments.data ?? []).find((item) => item.id === note.establishmentId)?.name ?? null;
  const customerNames = useMemo(() => new Map((customers.data ?? []).map((client) => [client.id, client.name])), [customers.data]);
  const recipientName = note.recipientPartyId === null ? "Consumidor não identificado" : (customerNames.get(note.recipientPartyId) ?? "Cliente cadastrado");
  const origin = originSummary(note.origin);
  const target = reissueTarget(note);
  const title = noteHeading(note.type, note.number, note.series);
  const fileName = note.accessKey ?? note.reference;

  const kindFile = (kind: FiscalFileKind): FiscalFileMeta | undefined => files.data?.find((item) => item.kind === kind);
  const downloadButton = (kind: FiscalFileKind, label: string, icon: React.ReactNode) => {
    const file = kindFile(kind);
    if (!file) return null;
    return (
      <Button type="button" variant="outline" disabled={download.isPending} onClick={() => download.mutate({ fileId: file.id, kind, name: fileName }, { onError: () => setNotice("Não foi possível baixar o arquivo. Tente de novo.") })}>
        {icon}
        {label}
      </Button>
    );
  };

  const copyKey = async () => {
    if (!note.accessKey) return;
    try {
      await navigator.clipboard.writeText(note.accessKey);
      setNotice("Chave copiada.");
    } catch {
      setNotice("Não foi possível copiar. Selecione a chave e copie com o teclado.");
    }
  };

  const doRefresh = () => {
    setNotice(null);
    refresh.mutate(undefined, {
      onSuccess: () => setNotice("Situação conferida com o emissor."),
      onError: (error) => setNotice(detailErrorInfo(error).message),
    });
  };

  const hasFilesNow = HAS_FILES.includes(note.status);
  const filesMissing = hasFilesNow && files.isSuccess && !kindFile("xml_autorizado") && !kindFile("pdf");
  const showCancel = canDelete && authorized && deadline.data?.allowed !== false;
  const showReissue = canCreate && CAN_REISSUE.includes(note.status) && note.lateReceipt?.canReissue !== false;
  const showReturn = canCreate && authorized && returnable && actions.data?.returnNote === true;
  const showComplementary = canCreate && authorized && returnable && note.type === "nfe" && actions.data?.complementary === true;

  return (
    <div className="space-y-6">
      <nav aria-label="Caminho"><Link to={FISCAL_PATH} className="text-sm font-medium underline underline-offset-4">Notas fiscais</Link></nav>
      <PageHeader title={title} description="Dados, eventos e ações desta nota fiscal." />

      <section aria-labelledby="dados-da-nota" className="space-y-3">
        <h2 id="dados-da-nota" className="text-lg font-semibold">Dados da nota</h2>
        <div className="flex flex-wrap items-center gap-2">
          <FiscalStatusBadge status={note.status} />
          <FiscalEnvironmentSeal environment={note.environment} />
        </div>
        {note.rejection ? (
          <div role="alert" className="space-y-1 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm">
            <p className="font-medium text-danger">Motivo informado pelo emissor</p>
            <p className="break-words">{note.rejection.message}</p>
            <p className="text-xs text-muted-foreground">Código {note.rejection.code}</p>
          </div>
        ) : null}
        {note.lateReceipt ? (
          <section aria-label={note.lateReceipt.title} className="space-y-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <p className="font-medium">{note.lateReceipt.title}</p>
            <ol className="list-decimal space-y-1 break-words pl-5">{note.lateReceipt.steps.map((step) => <li key={step}>{step}</li>)}</ol>
            <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              {note.lateReceipt.sources.map((source) => (
                <a key={source.url} href={source.url} target="_blank" rel="noreferrer" className="inline-flex min-h-6 items-center underline underline-offset-2">{source.label}</a>
              ))}
            </p>
          </section>
        ) : null}
        <EmissionSituation note={note} contingency={contingency.data ?? null} />
        {note.status === "cancelamento_pendente" ? (
          <div role="status" aria-label="Situação do cancelamento" className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            O cancelamento foi pedido e o DZ23 confirma com a autoridade. A nota segue como está até a confirmação; a tela se atualiza sozinha.
          </div>
        ) : null}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 text-sm">
          {note.accessKey ? (
            <Row label="Chave de acesso">
              <span className="tabular-nums">{groupKey(note.accessKey)}</span>
              <Button type="button" variant="ghost" size="icon" aria-label="Copiar a chave de acesso" className="ml-1 align-middle" onClick={() => void copyKey()}>
                <Copy aria-hidden="true" />
              </Button>
            </Row>
          ) : null}
          {note.protocol ? <Row label="Protocolo de autorização"><span className="tabular-nums">{note.protocol}</span></Row> : null}
          {note.authorizedAt ? <Row label="Autorizada em"><span className="tabular-nums">{dateTimeBr(note.authorizedAt, noteZone)}</span></Row> : null}
          {note.cancelledAt ? <Row label="Cancelada em"><span className="tabular-nums">{dateTimeBr(note.cancelledAt, noteZone)}</span></Row> : null}
          {note.cancellationProtocol ? <Row label="Protocolo do cancelamento"><span className="tabular-nums">{note.cancellationProtocol}</span></Row> : null}
          {note.verificationCode ? <Row label="Código de verificação">{note.verificationCode}</Row> : null}
          <Row label="Data do fato"><span className="tabular-nums">{dateBr(note.factDate)}</span></Row>
          <Row label="Cliente">{recipientName}</Row>
          {establishmentName ? <Row label="Estabelecimento">{establishmentName}</Row> : null}
          <Row label="Origem">
            {origin.href ? (
              <Link to={origin.href} aria-label="Abrir a venda de origem" className="font-medium underline underline-offset-4">{origin.label}</Link>
            ) : origin.label}
          </Row>
          <Row label="Referência"><span className="tabular-nums">{note.reference}</span></Row>
          {note.attempt > 1 ? (
            <Row label="Tentativa">
              <span>Tentativa nº {note.attempt}{note.replacesReference ? `, no lugar da referência ${note.replacesReference}` : ""}</span>
            </Row>
          ) : null}
        </dl>
      </section>

      <section aria-labelledby="valores-da-nota" className="space-y-3">
        <h2 id="valores-da-nota" className="text-lg font-semibold">Valores</h2>
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 text-sm tabular-nums">
          <dt className="font-medium">{note.totals.payableCents === undefined ? "Valor da nota" : "Valor sem CBS e IBS"}</dt>
          <dd className="text-right font-medium">{brl(note.totals.documentCents)}</dd>
          {note.totals.payableCents === undefined ? null : (
            <>
              <dt className="font-medium">Total que o cliente paga</dt>
              <dd className="text-right font-medium">{brl(note.totals.payableCents)}</dd>
            </>
          )}
          {note.totals.withheldCents > 0 ? (
            <>
              <dt className="text-muted-foreground">Retenções</dt>
              <dd className="text-right">{brl(note.totals.withheldCents)}</dd>
            </>
          ) : null}
          <dt className="font-medium">Líquido esperado</dt>
          <dd className="text-right font-medium">{brl(note.totals.expectedNetCents)}</dd>
        </dl>
      </section>

      <AuthorityValues note={note} canEdit={canEdit} timeZone={noteZone} />

      <DocumentTaxes documentId={note.id} />

      {/* F4-I4: o que o financeiro recebeu contra a nota (só a nota que já foi autorizada tem título). */}
      {hasFilesNow ? <SettlementLinks documentId={note.id} /> : null}

      <section aria-labelledby="acoes-da-nota" className="space-y-3">
        <h2 id="acoes-da-nota" className="text-lg font-semibold">Ações</h2>
        <div role="group" aria-label="Ações da nota" className="flex flex-wrap items-center gap-2">
          {downloadButton("xml_autorizado", "Baixar XML", <FileText aria-hidden="true" />)}
          {downloadButton("pdf", "Baixar PDF", <Download aria-hidden="true" />)}
          {canEdit && authorized ? (
            <Button type="button" variant="outline" onClick={() => setDialog("email")}><Mail aria-hidden="true" />Reenviar por e-mail</Button>
          ) : null}
          {canEdit && isSettling(note.status) ? (
            <Button type="button" variant="outline" disabled={refresh.isPending} aria-busy={refresh.isPending} onClick={doRefresh}><RefreshCw aria-hidden="true" />Reconsultar</Button>
          ) : null}
          {canEdit && authorized && actions.data?.correctionLetter === true ? (
            <Button type="button" variant="outline" onClick={() => setDialog("carta")}><PencilLine aria-hidden="true" />Carta de correção</Button>
          ) : null}
          {showReturn ? (
            <Button type="button" variant="outline" onClick={() => setDialog("devolver")}><Undo2 aria-hidden="true" />Devolver</Button>
          ) : null}
          {showComplementary ? (
            <Button type="button" variant="outline" onClick={() => setDialog("complementar")}><PlusCircle aria-hidden="true" />Complementar</Button>
          ) : null}
          {showCancel ? (
            <Button type="button" variant="destructive" onClick={() => setDialog("cancelar")}><Ban aria-hidden="true" />Cancelar nota</Button>
          ) : null}
          {showReissue && target ? (
            <Button type="button" onClick={() => setDialog("reemitir")}>
              <Send aria-hidden="true" />{note.sameReferenceResend ? "Reenviar a mesma nota" : "Corrigir e reenviar"}
            </Button>
          ) : null}
        </div>
        {filesMissing ? <p className="text-sm text-muted-foreground">Os arquivos desta nota ainda estão sendo guardados. Volte em instantes.</p> : null}
        {showCancel && deadline.data ? <DeadlineLine data={deadline.data} /> : null}
        {canDelete && authorized && deadline.data?.allowed === false ? (
          <p className="text-sm">{deadline.data.reason ?? "Esta nota não pode ser cancelada agora."}</p>
        ) : null}
        {showReissue && !target ? (
          <p className="text-sm text-muted-foreground">Corrija o que o emissor recusou na operação de origem e emita a nota de novo.</p>
        ) : null}
        {notice ? <p role="status" className="text-sm font-medium">{notice}</p> : null}
      </section>

      <HeldReturns documentId={note.id} returns={related.data?.items ?? []} canIssue={canCreate} canUndo={canDelete} timeZone={noteZone} />

      <FiscalTimeline timeZone={noteZone} events={note.timeline} deliveries={deliveries.data ?? []} returns={related.data?.items ?? []} />

      <CancelDialog open={dialog === "cancelar"} onOpenChange={(open) => setDialog(open ? "cancelar" : null)} document={note} recipientName={recipientName} establishmentName={establishmentName ?? "Estabelecimento da nota"} />
      <CorrectionLetterDialog open={dialog === "carta"} onOpenChange={(open) => setDialog(open ? "carta" : null)} document={note} recipientName={recipientName} establishmentName={establishmentName ?? "Estabelecimento da nota"} />
      <ReturnDialog open={dialog === "devolver"} onOpenChange={(open) => setDialog(open ? "devolver" : null)} document={note} recipientName={recipientName} establishmentName={establishmentName ?? "Estabelecimento da nota"} />
      <ComplementaryDialog open={dialog === "complementar"} onOpenChange={(open) => setDialog(open ? "complementar" : null)} document={note} recipientName={recipientName} establishmentName={establishmentName ?? "Estabelecimento da nota"} />
      <SendEmailDialog open={dialog === "email"} onOpenChange={(open) => setDialog(open ? "email" : null)} document={note} recipientName={recipientName} establishmentName={establishmentName ?? "Estabelecimento da nota"} />
      {dialog === "reemitir" && target ? (
        <IssuePreviewDialog open onOpenChange={(open) => setDialog(open ? "reemitir" : null)} origin={target.origin} type={target.type} onIssued={refreshViews} />
      ) : null}
    </div>
  );
}

/**
 * F4-E5: o que a SEFAZ/o emissor informou e ainda não terminou — contingência, situação incerta e a nota que o emissor disse
 * não ter recebido. Só o servidor muda o estado (pela resposta do emissor); a tela só explica e não oferece emitir de novo.
 */
function EmissionSituation({ note, contingency }: {
  note: FiscalDocumentDetailData;
  contingency: { modelLabel: string; modes: readonly string[] } | null;
}) {
  let title: string | null = null;
  let text: string | null = null;
  // REQ-F4-119: o emissor não oferece contingência neste modelo — a nota espera a SEFAZ voltar (o motivo vem do servidor).
  const noContingency = contingency !== null && contingency.modes.length === 0 && AWAITING_AUTHORITY.includes(note.status)
    ? `Contingência indisponível: o emissor de notas não oferece emissão em contingência para ${contingency.modelLabel}. `
      + "Se a SEFAZ estiver fora do ar, a nota espera ela voltar e o DZ23 consulta até a autorização."
    : null;
  if (note.status === "em_contingencia") {
    title = note.type === "nfce" ? "Emitida em contingência — será enviada à SEFAZ" : "Emitida em contingência pelo emissor";
    text = note.type === "nfce"
      ? "O emissor emitiu a NFC-e offline porque a SEFAZ não respondeu e vai transmiti-la assim que ela voltar. Não emita de novo: a tela se atualiza sozinha."
      : "A nota ainda aguarda a autorização normal da SEFAZ. Não emita de novo: o DZ23 consulta o emissor automaticamente.";
  } else if (note.status === "situacao_incerta") {
    title = "O DZ23 está consultando o emissor";
    text = "O emissor não confirmou se a nota saiu. Não emita de novo: o DZ23 consulta até ter a resposta. Se o emissor disser que não "
      + "recebeu, a nota fica como não enviada e pode ser reenviada com a mesma referência, sem risco de nota em dobro.";
  } else if (note.status === "erro_envio" && note.sameReferenceResend) {
    title = "O emissor confirmou que não recebeu esta nota";
    text = "Ao reenviar, o DZ23 manda a mesma nota, com a mesma referência e o mesmo conteúdo da primeira vez: o emissor reconhece e não cria outra.";
  }
  if (title === null && noContingency === null) return null;
  return (
    <div role="status" aria-label="Situação da emissão" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
      {title !== null ? <p className="font-medium">{title}</p> : null}
      {text !== null ? <p>{text}</p> : null}
      {noContingency !== null ? <p>{noContingency}</p> : null}
    </div>
  );
}

function DeadlineLine({ data }: { data: { deadline: string | null; deadlineNote: string | null } }) {
  if (data.deadline) return <p className="text-sm text-muted-foreground">Prazo para cancelar: {remainingText(data.deadline, Date.now())}</p>;
  return <p className="text-sm text-muted-foreground">{data.deadlineNote ?? "O DZ23 não tem um prazo conferido para este modelo; o emissor decide."}</p>;
}
