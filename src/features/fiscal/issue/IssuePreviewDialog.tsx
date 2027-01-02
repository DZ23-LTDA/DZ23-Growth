import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { brl } from "@/features/sales/sales-form.schema";
import { dateBr } from "@/features/sales/sales-status";
import { makeIdempotencyKey } from "@/lib/idempotency";

import { CertificateRemovalNext } from "../CertificateRemovalNext";

import { issueErrorInfo, type IssueDocumentType, type IssueErrorInfo, type IssueOrigin, type IssuedDocument, type OriginPreview, type PreviewTaxLine } from "./api";
import { useIssueFromOrigin, usePreviewIssue } from "./hooks";
import { IssueGapsList } from "./IssueGapsList";
import { IssueProgress } from "./IssueProgress";
import { IssueSeal } from "./IssueSeal";
import { MODEL_CHOICE, MODEL_NAME, formatCnpj, percentFromPpm, taxLabel } from "./issue-labels";

export interface IssuePreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  origin: IssueOrigin;
  /** Modelo com que a prévia abre. */
  type: IssueDocumentType;
  /** Modelos que a pessoa pode escolher na prévia (padrão: só o `type`). */
  allowedTypes?: IssueDocumentType[];
  /** Nome de cada linha da operação (`itemId` → descrição), só quando a prévia do servidor não trouxer a descrição. */
  itemLabels?: Record<string, string>;
  onIssued?: (document: IssuedDocument) => void;
}

const SELECT_CLASS =
  "flex h-9 w-full cursor-pointer rounded-md border border-input bg-background px-3 py-1 text-base shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring md:text-sm";

/**
 * F4-I3 — prévia dos impostos e confirmação da emissão. Tudo que aparece (impostos, base, alíquota, fonte, totais,
 * retenções, líquido, ambiente, emissor, estabelecimento e a descrição de cada item) vem da prévia do servidor; o
 * navegador só formata e não busca nada em outras rotas. A chave de idempotência nasce quando a prévia abre e é a
 * mesma em toda tentativa daquela prévia (clique duplo, rede que caiu); prévia nova (outro modelo, "abrir de novo") =
 * chave nova. Lacuna impede confirmar e leva ao cadastro certo.
 */
export function IssuePreviewDialog({ open, onOpenChange, origin, type: initialType, allowedTypes, itemLabels, onIssued }: IssuePreviewDialogProps) {
  const selectId = useId();
  const [type, setType] = useState(initialType);
  const [nonce, setNonce] = useState(0);
  const [issued, setIssued] = useState<IssuedDocument | null>(null);
  if (!open) return null;
  const choices = allowedTypes && allowedTypes.length > 1 ? allowedTypes : null;

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Emitir {MODEL_NAME[type]}</DialogTitle>
          <DialogDescription>Confira os impostos calculados pelo servidor. Nada é enviado até você confirmar.</DialogDescription>
        </DialogHeader>
        {choices && !issued ? (
          <div className="space-y-1.5">
            <Label htmlFor={selectId}>Modelo da nota</Label>
            <select
              id={selectId}
              className={SELECT_CLASS}
              value={type}
              onChange={(event) => {
                setType(event.target.value as IssueDocumentType);
                setNonce((value) => value + 1);
              }}
            >
              {choices.map((choice) => <option key={choice} value={choice}>{MODEL_CHOICE[choice]}</option>)}
            </select>
          </div>
        ) : null}
        <PreviewBody
          key={`${type}:${nonce}`}
          origin={origin}
          type={type}
          nonce={nonce}
          itemLabels={itemLabels ?? {}}
          issued={issued}
          onClose={() => onOpenChange(false)}
          onRefresh={() => setNonce((value) => value + 1)}
          onIssued={(document) => {
            setIssued(document);
            onIssued?.(document);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

interface BodyProps {
  origin: IssueOrigin;
  type: IssueDocumentType;
  nonce: number;
  itemLabels: Record<string, string>;
  issued: IssuedDocument | null;
  onClose: () => void;
  onRefresh: () => void;
  onIssued: (document: IssuedDocument) => void;
}

function PreviewBody({ origin, type, nonce, itemLabels, issued, onClose, onRefresh, onIssued }: BodyProps) {
  const preview = usePreviewIssue(origin, type, nonce);
  const issue = useIssueFromOrigin(origin);
  // A chave nasce quando a prévia abre e vale para toda tentativa dela.
  const keyRef = useRef(makeIdempotencyKey("emitir-nota"));
  const busyRef = useRef(false);
  const alertRef = useRef<HTMLDivElement>(null);
  const [problem, setProblem] = useState<IssueErrorInfo | null>(null);

  useEffect(() => {
    if (problem) alertRef.current?.focus();
  }, [problem]);

  const confirm = async (data: OriginPreview) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setProblem(null);
    try {
      onIssued(await issue.mutateAsync({ type, previewHash: data.previewHash, idempotencyKey: keyRef.current, establishmentId: data.establishmentId }));
    } catch (error) {
      setProblem(issueErrorInfo(error));
    } finally {
      busyRef.current = false;
    }
  };

  if (issued) {
    return (
      <>
        <IssueProgress initial={issued} />
        <DialogFooter><Button type="button" variant="outline" onClick={onClose}>Fechar</Button></DialogFooter>
      </>
    );
  }

  if (preview.isPending) {
    return <p role="status" className="text-sm text-muted-foreground">Calculando os impostos no servidor…</p>;
  }

  if (preview.isError) {
    const info = issueErrorInfo(preview.error);
    return (
      <>
        {info.gaps.length > 0 ? (
          <section className="space-y-2 text-sm">
            <h3 className="font-semibold">Faltam dados para emitir a nota</h3>
            <p className="text-muted-foreground">Complete o que está abaixo e abra a prévia de novo. Enquanto faltar, a emissão fica bloqueada.</p>
            <IssueGapsList gaps={info.gaps} onNavigate={onClose} itemLabels={itemLabels} />
          </section>
        ) : (
          <div role="alert" className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-sm text-danger">
            <p className="font-medium">{info.message}</p>
            {info.certificateRemovalPending ? <CertificateRemovalNext onNavigate={onClose} /> : null}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Fechar</Button>
          {info.gaps.length === 0 ? <Button type="button" onClick={() => void preview.refetch()}>Tentar de novo</Button> : null}
        </DialogFooter>
      </>
    );
  }

  const data = preview.data;
  const environment = data.environment ?? null;
  const production = environment === "producao";

  return (
    <>
      <div className="space-y-4 text-sm">
        <Summary data={data} />
        <SetupLine data={data} />
        <Items data={data} itemLabels={itemLabels} />
        <Totals data={data} />
        {data.installments.length > 0 ? (
          <section aria-label="Parcelas da operação" className="space-y-1">
            <h3 className="font-semibold">Parcelas</h3>
            <ul aria-label="Parcelas" className="divide-y divide-border rounded-md border border-border">
              {data.installments.map((installment) => (
                <li key={installment.number} className="flex flex-wrap items-baseline justify-between gap-x-3 p-2">
                  <span>Parcela {installment.number}/{data.installments.length} · vence {dateBr(installment.dueDate)}</span>
                  <span className="tabular-nums">{brl(installment.amountCents)}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        <Warnings data={data} />
        <p className="rounded-md border border-border bg-muted/40 p-3">
          {production
            ? "Ao confirmar, a nota é enviada ao emissor e tem valor fiscal. Depois de autorizada, só se desfaz cancelando a nota, dentro do prazo legal."
            : "Ao confirmar, a nota é enviada ao emissor. Depois de autorizada, só se desfaz cancelando a nota, dentro do prazo legal."}
        </p>
        {problem ? (
          <div ref={alertRef} role="alert" tabIndex={-1} className="space-y-2 rounded-md border border-danger/40 bg-danger/5 p-3 text-danger outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <p className="font-medium">{problem.message}</p>
            {problem.gaps.length > 0 ? <IssueGapsList gaps={problem.gaps} onNavigate={onClose} itemLabels={itemLabels} /> : null}
            {problem.stale ? <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Abrir a prévia de novo</Button> : null}
            {problem.alreadyIssued ? <p className="text-foreground">Feche esta janela: a nota existente aparece na operação.</p> : null}
            {problem.certificateRemovalPending ? <CertificateRemovalNext onNavigate={onClose} /> : null}
          </div>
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

function Summary({ data }: { data: OriginPreview }) {
  const establishment = data.establishment ?? null;
  return (
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
      <dt className="text-muted-foreground">Operação</dt>
      <dd className="break-words">{data.origin.label}</dd>
      <dt className="text-muted-foreground">Destinatário</dt>
      <dd className="break-words font-medium">{data.recipient.identified ? data.recipient.name ?? "Cliente" : "Consumidor não identificado"}</dd>
      <dt className="text-muted-foreground">Estabelecimento</dt>
      <dd className="break-words">{establishment ? `${establishment.name} · CNPJ ${formatCnpj(establishment.cnpj)}` : "será confirmado ao emitir"}</dd>
      <dt className="text-muted-foreground">Data do fato</dt>
      <dd className="tabular-nums">{dateBr(data.factDate)}</dd>
      {data.serviceCompetenceDate ? (
        <>
          <dt className="text-muted-foreground">Competência</dt>
          <dd className="tabular-nums">{dateBr(data.serviceCompetenceDate)}</dd>
        </>
      ) : null}
    </dl>
  );
}

function SetupLine({ data }: { data: OriginPreview }) {
  const environment = data.environment ?? null;
  const issuer = data.issuer ?? null;
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {environment ? <IssueSeal environment={environment} /> : <span className="text-muted-foreground">Ambiente: será confirmado ao emitir</span>}
        <span className="text-muted-foreground">{issuer ? `Emissor: ${issuer.label}` : "Emissor: será confirmado ao emitir"}</span>
      </div>
      {issuer && !issuer.available && issuer.message ? (
        <p role="note" className="rounded-md border border-warning/40 bg-warning/10 p-2">{issuer.message}</p>
      ) : null}
    </div>
  );
}

function sourceText(line: PreviewTaxLine): { text: string; url: string | null } {
  const { source } = line;
  if (source.status === "pendente_fonte") return { text: "Aguardando o ato oficial", url: null };
  const url = source.url && /^https?:\/\//u.test(source.url) ? source.url : null;
  if (source.status === "configurada_empresa") {
    return { text: `${source.label} · ${source.validatedBy ? "validada pelo contador" : "ainda não validada pelo contador"}`, url };
  }
  return { text: source.label, url };
}

function Items({ data, itemLabels }: { data: OriginPreview; itemLabels: Record<string, string> }) {
  return (
    <section className="space-y-1">
      <h3 className="font-semibold">Itens e impostos</h3>
      <ul aria-label="Itens da nota" className="space-y-2">
        {data.preview.items.map((item, index) => (
          <li key={item.itemId} className="space-y-1 rounded-md border border-border p-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <span className="break-words font-medium">{item.description ?? itemLabels[item.itemId] ?? `Item ${index + 1}`}</span>
              {item.cfop ? <span className="text-muted-foreground">CFOP {item.cfop}</span> : null}
            </div>
            <ul aria-label="Impostos do item" className="space-y-1">
              {item.taxes.map((line, lineIndex) => {
                const source = sourceText(line);
                return (
                  <li key={`${line.taxKind}-${lineIndex}`} className="space-y-0.5">
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                      <span className="font-medium">{taxLabel(line.taxKind)}{line.cst ? ` · CST ${line.cst}` : ""}</span>
                      <span className="tabular-nums text-muted-foreground">{percentFromPpm(line.ratePpm)} sobre {brl(line.baseCents)}</span>
                      <span className="tabular-nums font-medium">{brl(line.amountCents)}</span>
                    </div>
                    {line.informative || line.withheld ? (
                      <p className="text-xs text-muted-foreground">{line.informative ? "Só informativo: não é cobrado nesta nota." : "Retido pelo tomador: reduz o líquido a receber."}</p>
                    ) : null}
                    <p className="break-words text-xs text-muted-foreground">
                      Fonte: {source.url ? <a href={source.url} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{source.text}</a> : source.text}
                    </p>
                  </li>
                );
              })}
            </ul>
            {item.warnings.map((warning) => <p key={warning} className="text-xs text-muted-foreground">{warning}</p>)}
          </li>
        ))}
      </ul>
    </section>
  );
}

function Totals({ data }: { data: OriginPreview }) {
  const totals = data.preview.totals;
  const byTax = Object.entries(totals).filter((entry): entry is [string, { baseCents: number; amountCents: number }] => typeof entry[1] === "object" && entry[1].amountCents > 0);
  return (
    <div role="group" aria-label="Totais da nota" className="space-y-2">
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 tabular-nums">
        {byTax.map(([kind, value]) => (
          <div key={kind} className="contents">
            <dt className="text-muted-foreground">{taxLabel(kind)}</dt>
            <dd className="text-right">{brl(value.amountCents)}</dd>
          </div>
        ))}
        <div className="contents">
          <dt className="font-semibold">{totals.payableCents === undefined ? "Valor da nota" : "Valor sem CBS e IBS"}</dt>
          <dd className="text-right font-semibold">{brl(totals.documentCents)}</dd>
        </div>
        {totals.payableCents === undefined ? null : (
          <div className="contents">
            <dt className="font-semibold">Total que o cliente paga</dt>
            <dd className="text-right font-semibold">{brl(totals.payableCents)}</dd>
          </div>
        )}
        {totals.withheldCents > 0 ? (
          <div className="contents">
            <dt className="text-muted-foreground">Retenções</dt>
            <dd className="text-right">{brl(totals.withheldCents)}</dd>
          </div>
        ) : null}
        <div className="contents">
          <dt className="font-semibold">Líquido esperado</dt>
          <dd className="text-right font-semibold">{brl(totals.expectedNetCents)}</dd>
        </div>
      </dl>
    </div>
  );
}

function Warnings({ data }: { data: OriginPreview }) {
  if (data.preview.warnings.length === 0) return null;
  return (
    <ul aria-label="Avisos" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3">
      {data.preview.warnings.map((warning) => <li key={warning}>{warning}</li>)}
    </ul>
  );
}
