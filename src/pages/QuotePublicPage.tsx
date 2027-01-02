import { Check, CircleAlert, FileDown, Link2Off, Loader2, RefreshCw, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { documentLabel, formatDate, formatMoney, formatQuantity, installmentLabel, paymentMethodLabel, placeLabel } from "@/features/quotes/format";
import {
  PublicQuoteError,
  fetchPublicQuote,
  sendPublicQuoteDecision,
  type PublicQuoteView,
  type QuoteDecision,
} from "@/features/quotes/public-api";
import { cn } from "@/lib/utils";

import { totalDifferenceLabel } from "../../backend/shared/src/price-tax";

/**
 * F2-G9 — página pública do orçamento (`/orcamento/:token`, QUOTE_PUBLIC_PATH da C9).
 *
 * O cliente abre o link sem conta, confere empresa, itens, totais, validade e condições, baixa o
 * PDF e aprova ou recusa (nome obrigatório, comentário opcional). Não usa nada do app autenticado:
 * nenhum provedor (sessão, empresa, React Query, roteador), nenhuma chamada além das duas rotas
 * públicas (`features/quotes/public-api.ts`). Montada pela raiz própria `src/app/QuotePublicRoot.tsx`.
 */

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; view: PublicQuoteView }
  | { kind: "gone" }
  | { kind: "error"; message: string };

const NAME_MIN = 2;
const NAME_MAX = 200;
const COMMENT_MAX = 1000;

const DECISION_COPY: Record<QuoteDecision, { open: string; confirm: string; done: string; past: string }> = {
  aprovado: { open: "Aprovar orçamento", confirm: "Confirmar aprovação", done: "Obrigado! O orçamento foi aprovado.", past: "Aprovado" },
  recusado: { open: "Recusar orçamento", confirm: "Confirmar recusa", done: "Pronto. O orçamento foi recusado.", past: "Recusado" },
};

const STATUS_LABEL: Partial<Record<string, string>> = {
  enviado: "Aguardando sua resposta",
  aprovado: "Aprovado",
  recusado: "Recusado",
};

export interface QuotePublicPageProps {
  token: string;
}

export function QuotePublicPage({ token }: QuotePublicPageProps) {
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  const load = useCallback(async (): Promise<PublicQuoteView | null> => {
    try {
      const view = await fetchPublicQuote(token);
      setState({ kind: "ready", view });
      return view;
    } catch (error) {
      if (error instanceof PublicQuoteError && error.status === 404) setState({ kind: "gone" });
      else setState({ kind: "error", message: error instanceof Error ? error.message : "Tente de novo em instantes." });
      return null;
    }
  }, [token]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (state.kind === "ready") document.title = `Orçamento nº ${state.view.quote.number} — ${state.view.seller.name}`;
    else if (state.kind === "gone") document.title = "Link de orçamento indisponível";
  }, [state]);

  return (
    <div className="min-h-dvh bg-muted/50 text-foreground">
      <main id="conteudo" className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6 sm:py-10">
        {state.kind === "loading" ? <LoadingCard /> : null}
        {state.kind === "gone" ? <GoneCard /> : null}
        {state.kind === "error" ? (
          <MessageCard
            icon={<CircleAlert className="size-6" aria-hidden="true" />}
            title="Não foi possível abrir o orçamento"
            text={state.message}
            action={
              <Button type="button" variant="outline" onClick={() => { setState({ kind: "loading" }); void load(); }}>
                <RefreshCw aria-hidden="true" /> Tentar de novo
              </Button>
            }
          />
        ) : null}
        {state.kind === "ready" ? (
          <QuoteView
            token={token}
            view={state.view}
            onGone={() => setState({ kind: "gone" })}
            onReload={load}
            onDecided={(view) => setState({ kind: "ready", view })}
          />
        ) : null}
      </main>
      <footer className="mx-auto max-w-3xl px-4 pb-8 text-center text-xs text-muted-foreground sm:px-6">
        Este link é só seu: não encaminhe. Página segura gerada pelo DZ23.
      </footer>
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Estados de carregamento e erro
 * ---------------------------------------------------------------------------------------------- */

function LoadingCard() {
  return (
    <div aria-busy="true" className="rounded-2xl border bg-card p-6 shadow-sm sm:p-10">
      <p className="sr-only" role="status">Carregando orçamento…</p>
      <div className="space-y-4 motion-safe:animate-pulse" aria-hidden="true">
        <div className="h-6 w-1/2 rounded bg-muted" />
        <div className="h-4 w-1/3 rounded bg-muted" />
        <div className="h-32 rounded bg-muted" />
        <div className="ml-auto h-8 w-40 rounded bg-muted" />
      </div>
    </div>
  );
}

function MessageCard({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return (
    <section className="mx-auto max-w-md rounded-2xl border bg-card p-8 text-center shadow-sm">
      <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-muted text-muted-foreground">{icon}</div>
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{text}</p>
      {action ? <div className="mt-6 flex justify-center">{action}</div> : null}
    </section>
  );
}

function GoneCard() {
  return (
    <MessageCard
      icon={<Link2Off className="size-6" aria-hidden="true" />}
      title="Este link não vale mais"
      text="O link pode ter vencido, sido trocado por um novo, ou o orçamento pode estar em revisão. Peça um link novo para quem enviou o orçamento."
    />
  );
}

/* ------------------------------------------------------------------------------------------------
 * Orçamento
 * ---------------------------------------------------------------------------------------------- */

interface QuoteViewProps {
  token: string;
  view: PublicQuoteView;
  onGone: () => void;
  onReload: () => Promise<PublicQuoteView | null>;
  onDecided: (view: PublicQuoteView) => void;
}

function QuoteView({ token, view, onGone, onReload, onDecided }: QuoteViewProps) {
  const { seller, customer, quote } = view;
  // FUSO-3: quem abre o link lê os dias como a empresa que vende os lê.
  const sellerZone = view.timeZone ?? null;
  const contacts = [seller.email, seller.phone].filter(Boolean).join(" · ");
  const place = placeLabel(seller.city, seller.state);
  const totals: Array<[string, string]> = [["Itens", formatMoney(quote.totals.itemsCents)]];
  if (quote.totals.discountCents > 0) totals.push(["Desconto", `-${formatMoney(quote.totals.discountCents)}`]);
  if (quote.totals.freightCents > 0) totals.push(["Frete", formatMoney(quote.totals.freightCents)]);
  if (quote.totals.otherCostsCents > 0) totals.push(["Outros custos", formatMoney(quote.totals.otherCostsCents)]);
  if (quote.totals.taxesOnTopCents) totals.push([totalDifferenceLabel(quote.totals.taxesOnTopCents), formatMoney(quote.totals.taxesOnTopCents)]);
  const statusLabel = view.decision ? DECISION_COPY[view.decision.decision].past : STATUS_LABEL[quote.status] ?? "Em análise";
  const tone = view.decision?.decision ?? quote.status;
  const statusDot = tone === "aprovado" ? "bg-success" : tone === "recusado" ? "bg-destructive" : "bg-primary";

  return (
    <div className="space-y-6">
      <article aria-labelledby="orcamento-titulo" className="overflow-hidden rounded-2xl border bg-card shadow-sm">
        <div className="h-1.5 bg-primary" aria-hidden="true" />
        <header className="flex flex-col gap-6 border-b p-5 sm:flex-row sm:items-start sm:justify-between sm:p-8">
          <div className="flex min-w-0 items-start gap-3">
            <div aria-hidden="true" className="grid size-11 shrink-0 place-items-center rounded-xl bg-primary/10 text-lg font-semibold text-primary">
              {seller.name.trim().charAt(0).toUpperCase() || "E"}
            </div>
            <div className="min-w-0">
              <p className="text-base font-semibold leading-tight break-words">{seller.name}</p>
              {seller.document ? <p className="mt-1 text-xs text-muted-foreground">{documentLabel(seller.document)}</p> : null}
              {contacts ? <p className="text-xs text-muted-foreground break-words">{contacts}</p> : null}
              {place ? <p className="text-xs text-muted-foreground">{place}</p> : null}
            </div>
          </div>
          <div className="sm:text-right">
            <h1 id="orcamento-titulo" className="text-2xl font-semibold tracking-tight">Orçamento nº {quote.number}</h1>
            <p className="mt-2 inline-flex items-center gap-1.5 rounded-full border bg-background px-2.5 py-0.5 text-xs font-medium">
              <span aria-hidden="true" className={cn("size-2 rounded-full", statusDot)} />
              {statusLabel}
            </p>
          </div>
        </header>

        <dl className="grid gap-4 border-b p-5 text-sm sm:grid-cols-3 sm:p-8">
          <div>
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">Para</dt>
            <dd className="mt-1 font-medium break-words">{customer.name}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">Emissão</dt>
            <dd className="mt-1">{formatDate(quote.issueDate, sellerZone)}</dd>
          </div>
          <div>
            <dt className="text-xs uppercase tracking-wide text-muted-foreground">Válido até</dt>
            <dd className="mt-1 font-medium">{formatDate(quote.validUntil ?? quote.expiresAt, sellerZone)}</dd>
          </div>
        </dl>

        <section aria-labelledby="itens-titulo" className="p-5 sm:p-8">
          <h2 id="itens-titulo" className="text-sm font-semibold">Itens</h2>
          <table className="mt-3 block w-full text-sm sm:table">
            <thead className="sr-only sm:not-sr-only sm:table-header-group">
              <tr className="border-b text-xs text-muted-foreground">
                <th scope="col" className="py-2 pr-3 text-left font-medium">Descrição</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Qtd.</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Preço unit.</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Desconto</th>
                <th scope="col" className="py-2 pl-3 text-right font-medium">Total</th>
              </tr>
            </thead>
            <tbody className="block sm:table-row-group">
              {quote.items.map((item, index) => (
                <tr key={index} className="flex flex-wrap items-baseline gap-x-1.5 gap-y-1 border-b py-3 last:border-b-0 sm:table-row sm:py-0">
                  <td className="basis-full font-medium break-words sm:py-3 sm:pr-3 sm:font-normal">{item.description}</td>
                  <td className="text-muted-foreground tabular-nums sm:px-3 sm:py-3 sm:text-right sm:text-foreground">
                    {formatQuantity(item.quantity)}<span className="sm:hidden" aria-hidden="true"> ×</span>
                  </td>
                  <td className="text-muted-foreground tabular-nums sm:px-3 sm:py-3 sm:text-right sm:text-foreground">{formatMoney(item.unitPriceCents)}</td>
                  <td className={cn("order-last basis-full text-xs text-muted-foreground tabular-nums sm:order-none sm:table-cell sm:px-3 sm:py-3 sm:text-right sm:text-sm", item.discountCents > 0 ? "" : "hidden")}>
                    {item.discountCents > 0
                      ? <><span className="sm:hidden">Desconto de </span><span aria-hidden="true" className="hidden sm:inline">-</span>{formatMoney(item.discountCents)}</>
                      : <><span aria-hidden="true">—</span><span className="sr-only">sem desconto</span></>}
                  </td>
                  <td className="ml-auto font-semibold tabular-nums sm:py-3 sm:pl-3 sm:text-right">{formatMoney(item.totalCents)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <dl className="mt-6 ml-auto w-full max-w-xs space-y-1.5 text-sm">
            {totals.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-4">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="tabular-nums">{value}</dd>
              </div>
            ))}
            <div className="flex items-baseline justify-between gap-4 border-t pt-2">
              <dt className="font-semibold">Total</dt>
              <dd className="text-xl font-semibold text-primary tabular-nums">{formatMoney(quote.totals.totalCents)}</dd>
            </div>
          </dl>
        </section>

        {quote.installments.length > 0 ? (
          <section aria-labelledby="condicoes-titulo" className="border-t p-5 sm:p-8">
            <h2 id="condicoes-titulo" className="text-sm font-semibold">Condições de pagamento</h2>
            <ul className="mt-3 divide-y text-sm">
              {quote.installments.map((installment) => (
                <li key={installment.number} className="flex items-baseline justify-between gap-4 py-2">
                  <span className="min-w-0">
                    <span className="font-medium">{installmentLabel(installment.number, quote.installments.length)}</span>
                    <span className="text-muted-foreground"> · vence em {formatDate(installment.dueDate, sellerZone)} · </span>
                    <span className="text-muted-foreground">{paymentMethodLabel(installment.method)}</span>
                  </span>
                  <span className="shrink-0 font-medium tabular-nums">{formatMoney(installment.amountCents)}</span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {quote.notes ? (
          <section aria-labelledby="observacoes-titulo" className="border-t p-5 sm:p-8">
            <h2 id="observacoes-titulo" className="text-sm font-semibold">Observações</h2>
            <p className="mt-2 whitespace-pre-line text-sm break-words">{quote.notes}</p>
          </section>
        ) : null}

        {quote.terms ? (
          <p className="whitespace-pre-line border-t bg-muted/40 p-5 text-xs text-muted-foreground break-words sm:px-8">{quote.terms}</p>
        ) : null}
      </article>

      <DecisionPanel token={token} view={view} onGone={onGone} onReload={onReload} onDecided={onDecided} />
    </div>
  );
}

/* ------------------------------------------------------------------------------------------------
 * Resposta do cliente
 * ---------------------------------------------------------------------------------------------- */

function DecisionPanel({ token, view, onGone, onReload, onDecided }: QuoteViewProps) {
  const [open, setOpen] = useState<QuoteDecision | null>(null);
  const [done, setDone] = useState<QuoteDecision | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pdfState, setPdfState] = useState<"idle" | "busy" | "error">("idle");
  const approveRef = useRef<HTMLButtonElement>(null);
  const refuseRef = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<QuoteDecision | null>(null);
  // FIX-REV-E: se o orçamento mudou no meio, o cliente confere de novo sem redigitar o nome e o recado.
  const typed = useRef({ name: "", comment: "" });

  useEffect(() => {
    if (open !== null || returnFocus.current === null) return;
    (returnFocus.current === "aprovado" ? approveRef : refuseRef).current?.focus();
    returnFocus.current = null;
  }, [open]);

  const downloadPdf = async () => {
    if (pdfState === "busy") return;
    setPdfState("busy");
    try {
      const { buildQuotePdf, downloadPdfBytes, quotePdfFileName, quotePdfFromPublicView } = await import("@/features/quotes/quote-pdf");
      const { document: pdfDocument, company } = quotePdfFromPublicView(view);
      downloadPdfBytes(await buildQuotePdf(pdfDocument, company), quotePdfFileName(pdfDocument, company));
      setPdfState("idle");
    } catch {
      setPdfState("error");
    }
  };

  // F2-FIX14: só orçamento ENVIADO aceita a resposta do cliente (o servidor responde 409 QUOTE_DECISION_CLOSED).
  const canDecide = view.decision === null && view.quote.status === "enviado" && done === null;

  return (
    <section aria-labelledby="resposta-titulo" className="rounded-2xl border bg-card p-5 shadow-sm sm:p-8">
      <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h2 id="resposta-titulo" className="text-base font-semibold">Sua resposta</h2>
          {canDecide && open === null ? (
            <p className="mt-1 text-sm text-muted-foreground">Confira os itens e os valores. Se estiver tudo certo, aprove; se não, recuse e conte o motivo.</p>
          ) : null}
        </div>
        <Button type="button" variant="outline" size="sm" onClick={() => void downloadPdf()} disabled={pdfState === "busy"} aria-busy={pdfState === "busy"}>
          {pdfState === "busy" ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <FileDown aria-hidden="true" />}
          Baixar PDF
        </Button>
      </div>
      {pdfState === "error" ? <p role="alert" className="mt-2 text-sm text-destructive">Não foi possível gerar o PDF. Tente de novo.</p> : null}

      {notice ? <p role="alert" className="mt-4 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">{notice}</p> : null}

      <div role="status" className={cn(done ? "mt-4" : "sr-only")}>
        {done ? (
          <div className={cn("flex items-start gap-3 rounded-lg p-4 text-sm", done === "aprovado" ? "bg-success/10" : "bg-muted")}>
            {done === "aprovado" ? <Check className="mt-0.5 size-5 shrink-0 text-success" aria-hidden="true" /> : <X className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />}
            <div>
              <p className="font-semibold">{DECISION_COPY[done].done}</p>
              <p className="mt-1 text-muted-foreground">Sua resposta foi registrada e {view.seller.name} já pode vê-la.</p>
            </div>
          </div>
        ) : null}
      </div>

      {view.decision && done === null ? (
        <p className="mt-4 text-sm">
          <span className="font-medium">{DECISION_COPY[view.decision.decision].past} por {view.decision.name} em {formatDate(view.decision.decidedAt, view.timeZone ?? null)}.</span>{" "}
          <span className="text-muted-foreground">Para mudar a resposta, fale com {view.seller.name}.</span>
        </p>
      ) : null}
      {!view.decision && view.quote.status === "recusado" && done === null ? (
        <p className="mt-4 text-sm">Este orçamento foi recusado. Para mudar, fale com {view.seller.name}.</p>
      ) : null}
      {!view.decision && view.quote.status === "aprovado" && done === null ? (
        <p className="mt-4 text-sm">{`Este orçamento já foi aprovado. Para mudar alguma coisa, fale com ${view.seller.name}.`}</p>
      ) : null}

      {canDecide && open === null ? (
        <div className="mt-5 flex flex-col gap-3 sm:flex-row">
          <Button ref={approveRef} type="button" size="lg" className="bg-success text-success-foreground hover:bg-success/90" onClick={() => { setNotice(null); setOpen("aprovado"); }}>
            <Check aria-hidden="true" /> {DECISION_COPY.aprovado.open}
          </Button>
          <Button ref={refuseRef} type="button" size="lg" variant="outline" onClick={() => { setNotice(null); setOpen("recusado"); }}>
            <X aria-hidden="true" /> {DECISION_COPY.recusado.open}
          </Button>
        </div>
      ) : null}

      {canDecide && open !== null ? (
        <DecisionForm
          token={token}
          decision={open}
          version={view.quote.version}
          typed={typed}
          onCancel={() => { returnFocus.current = open; setOpen(null); }}
          onDone={(decision, decidedBy, decidedAt) => {
            setOpen(null);
            setDone(decision);
            onDecided({ ...view, quote: { ...view.quote, status: decision }, decision: { decision, name: decidedBy, decidedAt } });
          }}
          onAlreadyDecided={async (message) => {
            setOpen(null);
            setNotice(message);
            await onReload();
          }}
          onGone={onGone}
        />
      ) : null}
    </section>
  );
}

interface DecisionFormProps {
  token: string;
  decision: QuoteDecision;
  /** A versão do orçamento que está na tela do cliente. */
  version: string | undefined;
  typed: RefObject<{ name: string; comment: string }>;
  onCancel: () => void;
  onDone: (decision: QuoteDecision, decidedBy: string, decidedAt: string) => void;
  onAlreadyDecided: (message: string) => Promise<void>;
  onGone: () => void;
}

function DecisionForm({ token, decision, version, typed, onCancel, onDone, onAlreadyDecided, onGone }: DecisionFormProps) {
  const copy = DECISION_COPY[decision];
  const nameId = useId();
  const nameErrorId = useId();
  const commentId = useId();
  const [name, setName] = useState(() => typed.current.name);
  const [comment, setComment] = useState(() => typed.current.comment);
  const [nameError, setNameError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const sending = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending.current) return;
    const trimmed = name.trim();
    if (trimmed.length < NAME_MIN) {
      setNameError("Informe seu nome (pelo menos 2 letras).");
      nameRef.current?.focus();
      return;
    }
    setNameError(null);
    setSubmitError(null);
    sending.current = true;
    setPending(true);
    try {
      const result = await sendPublicQuoteDecision(token, { decision, name: trimmed, ...(comment.trim() ? { comment } : {}), ...(version ? { version } : {}) });
      onDone(result.decision, result.decidedBy, result.decidedAt);
    } catch (error) {
      if (error instanceof PublicQuoteError && error.status === 404) onGone();
      else if (error instanceof PublicQuoteError && ["QUOTE_ALREADY_DECIDED", "QUOTE_DECISION_CLOSED", "QUOTE_CHANGED"].includes(error.code)) {
        typed.current = { name, comment };
        await onAlreadyDecided(error.message);
      }
      else setSubmitError(error instanceof Error ? error.message : "Não foi possível enviar. Tente de novo.");
    } finally {
      sending.current = false;
      setPending(false);
    }
  };

  return (
    <form aria-label={copy.open} noValidate onSubmit={(event) => void submit(event)} className="mt-5 space-y-4 rounded-xl border bg-muted/30 p-4 sm:p-5">
      <div className="space-y-1.5">
        <label htmlFor={nameId} className="text-sm font-medium">Seu nome <span aria-hidden="true" className="text-destructive">*</span></label>
        <Input
          ref={nameRef}
          id={nameId}
          name="nome"
          autoComplete="name"
          required
          maxLength={NAME_MAX}
          value={name}
          onChange={(event) => setName(event.target.value)}
          aria-invalid={nameError ? true : undefined}
          aria-describedby={nameError ? nameErrorId : undefined}
          className="h-10 bg-background"
        />
        {nameError ? <p id={nameErrorId} className="text-sm text-destructive">{nameError}</p> : null}
      </div>
      <div className="space-y-1.5">
        <label htmlFor={commentId} className="text-sm font-medium">Comentário <span className="font-normal text-muted-foreground">(opcional)</span></label>
        <Textarea
          id={commentId}
          name="comentario"
          maxLength={COMMENT_MAX}
          rows={3}
          value={comment}
          onChange={(event) => setComment(event.target.value)}
          placeholder={decision === "recusado" ? "Conte o motivo, se quiser." : "Algum recado para quem enviou?"}
          className="bg-background"
        />
      </div>
      {submitError ? <p role="alert" className="text-sm text-destructive">{submitError}</p> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>Cancelar</Button>
        <Button
          type="submit"
          disabled={pending}
          aria-busy={pending}
          variant={decision === "recusado" ? "destructive" : "default"}
          className={decision === "aprovado" ? "bg-success text-success-foreground hover:bg-success/90" : undefined}
        >
          {pending ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : null}
          {copy.confirm}
        </Button>
      </div>
    </form>
  );
}
