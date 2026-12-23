import { useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { makeIdempotencyKey } from "@/lib/idempotency";

import type { FiscalDocument } from "../api";
import { getFiscalDocumentDetail } from "../detail/api";
import { noteHeading } from "../detail/labels";
import { FiscalEnvironmentSeal, FiscalStatusBadge } from "../FiscalStatusBadge";
import { brl } from "../format";
import { useFiscalCompanyId, useFiscalModels } from "../hooks";
import { isPendingIssueStatus } from "../issue/hooks";
import { documentPath, percentFromPpm, taxLabel } from "../issue/issue-labels";

import { transportErrorInfo, type ManifestIssuePreview, type TransportErrorInfo, type TransportModel, type TransportTaxLine, type TransportTaxPreview } from "./api";
import { useIssueTransport, useManifestIssuePreview, useTransportTaxPreview } from "./hooks";
import { sourceText } from "./labels";
import { SummaryRow, TransportProblemAlert } from "./shared";

export type TransportIssueTarget =
  | { kind: "prestacao_transporte"; id: string; model: TransportModel; label: string }
  | { kind: "manifesto"; id: string; label: string };

export interface IssueTransportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: TransportIssueTarget;
}

const MODEL_NAME: Record<TransportModel | "mdfe", string> = { cte: "CT-e", cteos: "CT-e OS", cte_simplificado: "CT-e Simplificado", mdfe: "MDF-e" };
const modelOf = (target: TransportIssueTarget): TransportModel | "mdfe" => (target.kind === "manifesto" ? "mdfe" : target.model);

/**
 * F4-M8a — prévia e confirmação da emissão do CT-e (ICMS, IBS e CBS calculados no servidor) e do MDF-e (sem tributo). O navegador
 * nunca calcula imposto nem monta XML: a prévia traz tudo, e a confirmação manda de volta só o `previewHash` e a chave de
 * idempotência. A chave nasce com a prévia e vale para toda tentativa dela (clique duplo, rede que caiu); prévia nova = chave nova.
 * Prévia vencida refaz e pede a confirmação de novo. Lacuna de cálculo (inclusive "aguardando o ato oficial") bloqueia emitir.
 */
export function IssueTransportDialog({ open, onOpenChange, target }: IssueTransportDialogProps) {
  const [nonce, setNonce] = useState(0);
  const [issued, setIssued] = useState<FiscalDocument | null>(null);
  const models = useFiscalModels();
  if (!open) return null;
  const name = MODEL_NAME[modelOf(target)];
  const simulated = models.data?.provider.simulated === true;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Emitir {name}</DialogTitle>
          <DialogDescription>
            {target.kind === "manifesto"
              ? "Confira o manifesto. O MDF-e não tem imposto. Nada é enviado até você confirmar."
              : "Confira os impostos calculados pelo servidor. Nada é enviado até você confirmar."}
          </DialogDescription>
        </DialogHeader>
        {simulated ? <p className="rounded-md border border-warning/40 bg-warning/10 px-2 py-1 text-xs font-medium text-foreground">Simulação — sem valor fiscal</p> : null}
        <PreviewBody key={nonce} target={target} nonce={nonce} issued={issued} onClose={() => onOpenChange(false)} onRefresh={() => setNonce((value) => value + 1)} onIssued={setIssued} />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  target: TransportIssueTarget;
  nonce: number;
  issued: FiscalDocument | null;
  onClose: () => void;
  onRefresh: () => void;
  onIssued: (document: FiscalDocument) => void;
}

function PreviewBody({ target, nonce, issued, onClose, onRefresh, onIssued }: BodyProps) {
  const cte = useTransportTaxPreview(target.kind === "prestacao_transporte" ? target.id : "", nonce);
  const mdfe = useManifestIssuePreview(target.kind === "manifesto" ? target.id : "", nonce);
  const preview = target.kind === "manifesto" ? mdfe : cte;
  const issue = useIssueTransport();
  // A chave nasce com a prévia e vale para toda tentativa dela; prévia nova (`nonce` novo, componente novo) = chave nova.
  const keyRef = useRef(makeIdempotencyKey("emitir-transporte"));
  const busyRef = useRef(false);
  const [problem, setProblem] = useState<TransportErrorInfo | null>(null);

  const confirm = async (data: { previewHash: string; establishmentId: string }) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      const type = modelOf(target);
      onIssued(await issue.mutateAsync({
        origin: { kind: target.kind, id: target.id }, type, establishmentId: data.establishmentId, previewHash: data.previewHash,
        idempotencyKey: keyRef.current,
      }));
    } catch (error) {
      setProblem(transportErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (issued) {
    return (
      <>
        <TransportIssueProgress initial={issued} />
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) return <p role="status" className="text-sm text-muted-foreground">Calculando no servidor…</p>;

  if (preview.isError) {
    const info = transportErrorInfo(preview.error);
    return (
      <>
        <TransportProblemAlert info={info} />
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {info.gaps.length === 0 ? <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button> : null}
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  return (
    <>
      <div className="space-y-4 text-sm">
        <p className="break-words font-medium">{target.label}</p>
        {target.kind === "manifesto" ? <ManifestSummary data={data as ManifestIssuePreview} /> : <TaxPreview data={data as TransportTaxPreview} />}
        <Warnings items={data.warnings ?? []} />
        <p className="rounded-md border border-border bg-muted/40 p-3">
          Ao confirmar, o documento é enviado ao emissor. Depois de autorizado, só se desfaz cancelando, dentro do prazo legal.
        </p>
        {problem ? (
          <TransportProblemAlert info={problem}>
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Abrir a prévia de novo</Button> : null}
            {problem.serverCode === "FISCAL_DOCUMENT_ALREADY_ISSUED" ? <p className="text-foreground">Feche esta janela: a nota existente aparece na lista.</p> : null}
          </TransportProblemAlert>
        ) : null}
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>Voltar</Button>
        <Button type="button" disabled={issue.isPending || data.blocked === true} aria-busy={issue.isPending} onClick={() => void confirm(data)}>
          {issue.isPending ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          Confirmar e emitir
        </Button>
      </DialogFooter>
    </>
  );
}

function TaxLine({ line }: { line: TransportTaxLine }) {
  return (
    <li className="space-y-0.5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium">{taxLabel(line.taxKind)}{line.cst ? ` · CST ${line.cst}` : ""}</span>
        <span className="tabular-nums text-muted-foreground">{percentFromPpm(line.ratePpm)} sobre {brl(line.baseCents)}</span>
        <span className="tabular-nums font-medium">{brl(line.amountCents)}</span>
      </div>
      {line.informative ? <p className="text-xs text-muted-foreground">Só informativo: não é cobrado nesta nota.</p> : null}
      {line.withheld ? <p className="text-xs text-muted-foreground">Retido pelo tomador: reduz o líquido a receber.</p> : null}
    </li>
  );
}

/** ICMS da prestação, IBS/CBS e o que decidiu cada um — tudo como o servidor devolveu; a tela só formata. */
function TaxPreview({ data }: { data: TransportTaxPreview }) {
  const { icms } = data;
  const reform = data.ibsCbs.parts.flatMap((part) => part.lines);
  return (
    <>
      <section className="space-y-1">
        <h3 className="font-semibold">Impostos da prestação</h3>
        <ul aria-label="Impostos do CT-e" className="space-y-2 rounded-md border border-border p-3">
          <li className="space-y-0.5">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="font-medium">ICMS · CST {icms.cst}</span>
              <span className="tabular-nums text-muted-foreground">{icms.pICMS_ppm === null ? "sem alíquota" : percentFromPpm(icms.pICMS_ppm)} sobre {brl(icms.vBC_cents)}</span>
              <span className="tabular-nums font-medium">{brl(icms.vICMS_cents)}</span>
            </div>
            <p className="text-xs text-muted-foreground">
              Devido a {icms.ufDue}, prestação {icms.scope}{icms.pRedBC_ppm ? `, com base reduzida em ${percentFromPpm(icms.pRedBC_ppm)}` : ""}.
            </p>
          </li>
          {data.pisCofins.map((line, index) => <TaxLine key={`pc-${line.taxKind}-${index}`} line={line} />)}
          {reform.map((line, index) => <TaxLine key={`rf-${line.taxKind}-${index}`} line={line} />)}
        </ul>
      </section>
      <dl role="group" aria-label="Totais da prestação" className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 tabular-nums">
        <dt className="font-semibold">Valor da prestação</dt>
        <dd className="text-right font-semibold">{brl(data.totals.vTPrest_cents)}</dd>
        {data.totals.vTotTrib_cents !== null ? (
          <>
            <dt className="text-muted-foreground">Tributos na nota</dt>
            <dd className="text-right">{brl(data.totals.vTotTrib_cents)}</dd>
          </>
        ) : null}
        {data.totals.withheldCents > 0 ? (
          <>
            <dt className="text-muted-foreground">Retenções</dt>
            <dd className="text-right">{brl(data.totals.withheldCents)}</dd>
          </>
        ) : null}
        <dt className="font-semibold">Líquido esperado</dt>
        <dd className="text-right font-semibold">{brl(data.totals.expectedNetCents)}</dd>
      </dl>
      <section className="space-y-1">
        <h3 className="font-semibold">Regras e fontes</h3>
        <ul aria-label="Fontes das regras" className="space-y-1 text-xs text-muted-foreground">
          {data.rules.map((rule) => <li key={`${rule.id}-${rule.version}`} className="break-words">{sourceText(rule)}</li>)}
        </ul>
      </section>
    </>
  );
}

function Warnings({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <ul aria-label="Avisos" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
      {items.map((warning) => <li key={warning}>{warning}</li>)}
    </ul>
  );
}

function ManifestSummary({ data }: { data: ManifestIssuePreview }) {
  const { summary } = data;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      <SummaryRow label="Percurso">{summary.startUf} → {summary.endUf}{summary.route && summary.route.length > 0 ? ` (via ${summary.route.join(", ")})` : ""}</SummaryRow>
      <SummaryRow label="Carregamento">{(summary.loadingCities ?? []).map((city) => city.name ?? city.cityIbge).join(", ")}</SummaryRow>
      <SummaryRow label="Descarga">
        <ul className="space-y-0.5">
          {(summary.unloading ?? []).map((unit) => (
            <li key={unit.cityIbge}>{unit.name ?? unit.cityIbge}: {unit.nfes} NF-e, {unit.ctes} CT-e</li>
          ))}
        </ul>
      </SummaryRow>
      <SummaryRow label="Veículo">{summary.vehicle ? `${summary.vehicle.plate} (${summary.vehicle.ownership === "proprio" ? "próprio" : "de terceiro"})` : "—"}</SummaryRow>
      {summary.trailers && summary.trailers.length > 0 ? <SummaryRow label="Reboques">{summary.trailers.join(", ")}</SummaryRow> : null}
      <SummaryRow label="Condutores">
        <ul className="space-y-0.5">
          {(summary.drivers ?? []).map((driver) => <li key={driver.id}>{driver.name} · {driver.cpfMasked}</li>)}
        </ul>
      </SummaryRow>
      {summary.cargo ? <SummaryRow label="Carga">{brl(summary.cargo.valueCents)} · {summary.cargo.quantityDec} {summary.cargo.unit}</SummaryRow> : null}
      <SummaryRow label="Tributos">{summary.taxes ?? "sem tributo (MDF-e)"}</SummaryRow>
    </dl>
  );
}

/**
 * Acompanha a nota depois de emitir: consulta de 2 em 2 s (e de 10 em 10 s depois de 60 s) até o emissor dar a resposta final.
 * Só afirma "autorizada" quando o servidor devolve a nota autorizada; chave e protocolo só aparecem quando existem.
 */
export function TransportIssueProgress({ initial }: { initial: FiscalDocument }) {
  const companyId = useFiscalCompanyId();
  const [slow, setSlow] = useState(false);
  const query = useQuery<FiscalDocument>({
    queryKey: ["fiscal", companyId, "transport", "issued", initial.id] as const,
    queryFn: () => getFiscalDocumentDetail(initial.id),
    initialData: initial,
    enabled: isPendingIssueStatus(initial.status),
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    retry: false,
    refetchInterval: (state) => {
      const status = state.state.data?.status;
      return status && isPendingIssueStatus(status) ? (slow ? 10_000 : 2_000) : false;
    },
  });
  const document: FiscalDocument = query.data ?? initial;
  const pending = isPendingIssueStatus(document.status);

  useEffect(() => {
    if (!pending) return undefined;
    const timer = setTimeout(() => setSlow(true), 60_000);
    return () => clearTimeout(timer);
  }, [pending]);

  return (
    <section role="status" aria-label="Situação da nota" className="space-y-2 rounded-md border border-border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{noteHeading(document.type, document.number, document.series)}</span>
        <FiscalStatusBadge status={document.status} />
        <FiscalEnvironmentSeal environment={document.environment} />
      </div>
      {pending ? (
        <p className="text-muted-foreground">
          {slow ? "Está levando mais do que o normal; continuamos consultando: a situação atualiza aqui e na lista assim que o emissor responder." : "Enviada ao emissor. Aguarde: a situação atualiza sozinha."}
        </p>
      ) : null}
      {document.status === "autorizada" ? (
        <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
          {document.accessKey ? <SummaryRow label="Chave de acesso"><span className="break-all tabular-nums">{document.accessKey}</span></SummaryRow> : null}
          {document.protocol ? <SummaryRow label="Protocolo"><span className="break-all tabular-nums">{document.protocol}</span></SummaryRow> : null}
        </dl>
      ) : null}
      {document.rejection && (document.status === "rejeitada" || document.status === "denegada" || document.status === "erro_envio") ? (
        <p className="break-words text-danger">{document.rejection.message}</p>
      ) : null}
      <Link to={documentPath(document.id)} className="inline-block font-medium text-foreground underline underline-offset-2">Abrir a nota</Link>
    </section>
  );
}
