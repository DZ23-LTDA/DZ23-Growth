import { CircleAlert, CircleCheck, CreditCard, Link2Off, Loader2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { buttonVariants } from "@/components/ui/button.variants";
import { Button } from "@/components/ui/button";
import { CopyField, type Notify } from "@/features/charges/CopyField";
import { PixQrCode } from "@/features/charges/PixQrCode";
import { dateBrPublic, moneyBr } from "@/features/charges/public-format";
import { chargeTokenFromPath } from "@/features/charges/public-path";
import { safeCheckoutUrl } from "@/features/charges/safe-url";
import { PublicChargeError, fetchPublicCharge, type PublicChargeView } from "@/features/charges/public-api";
import { cn } from "@/lib/utils";

/**
 * F3-I4 — página pública de pagamento (`/cobranca/:token`).
 *
 * O cliente abre o link sem conta e vê: nome da empresa, o primeiro nome dele, o que está pagando, valor e
 * vencimento, e os meios de pagar (QR e Pix copia e cola, linha digitável, botão do cartão). Paga → "Pagamento
 * recebido. Obrigado!". NUNCA mostra CPF, CNPJ, e-mail, telefone nem endereço (a API também não manda). Não usa
 * nada do app autenticado: nenhum provedor (sessão, empresa, React Query, roteador), nenhum toast, nenhuma
 * chamada além da rota pública (`features/charges/public-api.ts`). Montada pela raiz própria
 * `features/charges/ChargePublicRoot.tsx`.
 */

type LoadState =
  | { kind: "loading" }
  | { kind: "ready"; view: PublicChargeView }
  | { kind: "gone" }
  | { kind: "error"; message: string };

/** Enquanto espera o pagamento, confere sozinha de tempos em tempos (a rota aceita 30 pedidos por minuto). */
const POLL_MS = 30_000;

export interface ChargePublicPageProps {
  /** Sem ele, lê do endereço (`/cobranca/<token>`). */
  token?: string;
}

export function ChargePublicPage({ token: given }: ChargePublicPageProps) {
  const token = given ?? chargeTokenFromPath(window.location.pathname) ?? "";
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [checking, setChecking] = useState(false);
  const [notice, setNotice] = useState<{ message: string; tone: "success" | "error" } | null>(null);
  // Falha passageira ao reconferir (rede, 5xx) com a tela já pronta: mantém a última tela boa e só avisa.
  const [checkFailed, setCheckFailed] = useState(false);
  const alive = useRef(true);
  const readyRef = useRef(false);

  const load = useCallback(async (): Promise<PublicChargeView | null> => {
    try {
      const view = await fetchPublicCharge(token);
      if (alive.current) {
        setState({ kind: "ready", view });
        setCheckFailed(false);
      }
      return view;
    } catch (error) {
      if (!alive.current) return null;
      if (error instanceof PublicChargeError && error.status === 404) setState({ kind: "gone" });
      else if (readyRef.current) setCheckFailed(true);
      else setState({ kind: "error", message: error instanceof PublicChargeError ? error.message : "Não foi possível abrir a cobrança. Tente de novo em instantes." });
      return null;
    }
  }, [token]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  // O link não deve ser indexado nem vazar o endereço (o token está nele).
  useEffect(() => {
    const ensureMeta = (name: string, content: string) => {
      const existing = document.head.querySelector<HTMLMetaElement>(`meta[name="${name}"]`);
      const meta = existing ?? document.createElement("meta");
      meta.name = name;
      meta.content = content;
      if (!existing) document.head.prepend(meta);
    };
    ensureMeta("referrer", "no-referrer");
    ensureMeta("robots", "noindex, nofollow, noarchive");
  }, []);

  useEffect(() => {
    if (state.kind === "ready") document.title = `Pagamento — ${state.view.companyName}`;
    else if (state.kind === "gone") document.title = "Link de pagamento indisponível";
  }, [state]);

  useEffect(() => {
    readyRef.current = state.kind === "ready";
  }, [state.kind]);

  const waiting = state.kind === "ready" && state.view.status === "ativa";
  useEffect(() => {
    if (!waiting) return undefined;
    const id = window.setInterval(() => {
      if (document.visibilityState !== "hidden") void load();
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [waiting, load]);

  const notify: Notify = (message, tone) => setNotice({ message, tone });

  const confirmPaid = async () => {
    setChecking(true);
    setNotice(null);
    const view = await load();
    setChecking(false);
    if (view && view.status === "ativa") setNotice({ message: "Ainda não recebemos o pagamento. Pode levar alguns minutos depois de pagar.", tone: "success" });
  };

  return (
    <div className="min-h-dvh bg-muted/50 text-foreground">
      <main id="conteudo" className="mx-auto w-full max-w-lg px-4 py-6 sm:py-10">
        {state.kind === "loading" ? <LoadingCard /> : null}
        {state.kind === "gone" ? (
          <MessageCard icon={<Link2Off className="size-6" aria-hidden="true" />} title="Este link não está disponível" text="O link pode ter sido digitado errado, trocado por um novo ou cancelado. Peça um link novo para quem enviou a cobrança." />
        ) : null}
        {state.kind === "error" ? (
          <MessageCard
            icon={<CircleAlert className="size-6" aria-hidden="true" />}
            title="Não foi possível abrir a cobrança"
            text={state.message}
            action={<Button type="button" variant="outline" onClick={() => { setState({ kind: "loading" }); void load(); }}><RefreshCw aria-hidden="true" /> Tentar de novo</Button>}
          />
        ) : null}
        {state.kind === "ready" ? (
          <ChargeCard view={state.view} checking={checking} onConfirm={() => void confirmPaid()} notify={notify} notice={notice} checkFailed={checkFailed} />
        ) : null}
      </main>
      <footer className="mx-auto max-w-lg px-4 pb-8 text-center text-xs text-muted-foreground">
        Este link é só seu: não encaminhe. Página segura gerada pelo DZ23.
      </footer>
    </div>
  );
}

function LoadingCard() {
  return (
    <div aria-busy="true" className="rounded-2xl border bg-card p-6 shadow-sm">
      <p className="sr-only" role="status">Carregando a cobrança…</p>
      <div className="space-y-4 motion-safe:animate-pulse" aria-hidden="true">
        <div className="h-4 w-1/3 rounded bg-muted" />
        <div className="h-7 w-2/3 rounded bg-muted" />
        <div className="h-10 w-1/2 rounded bg-muted" />
        <div className="h-44 rounded bg-muted" />
      </div>
    </div>
  );
}

function MessageCard({ icon, title, text, action }: { icon: ReactNode; title: string; text: string; action?: ReactNode }) {
  return (
    <section className="rounded-2xl border bg-card p-8 text-center shadow-sm">
      <div className="mx-auto mb-4 grid size-12 place-items-center rounded-full bg-muted text-muted-foreground">{icon}</div>
      <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
      <p className="mt-2 text-sm text-muted-foreground">{text}</p>
      {action ? <div className="mt-6 flex justify-center">{action}</div> : null}
    </section>
  );
}

interface ChargeCardProps {
  view: PublicChargeView;
  checking: boolean;
  onConfirm: () => void;
  notify: Notify;
  notice: { message: string; tone: "success" | "error" } | null;
  checkFailed: boolean;
}

function ChargeCard({ view, checking, onConfirm, notify, notice, checkFailed }: ChargeCardProps) {
  const open = view.status === "ativa";
  const checkoutUrl = safeCheckoutUrl(view.checkoutUrl);
  const hasMeans = Boolean(view.pixCopiaECola || view.linhaDigitavel || checkoutUrl);
  return (
    <article className="space-y-5 rounded-2xl border bg-card p-5 shadow-sm sm:p-8">
      <header className="space-y-1">
        <p className="text-sm font-medium text-muted-foreground">{view.companyName}</p>
        <h1 className="text-2xl font-semibold tracking-tight">{view.payerFirstName ? `Olá, ${view.payerFirstName}` : "Olá"}</h1>
        <p>{view.description}</p>
      </header>

      <div className="rounded-xl bg-muted/60 p-4">
        <p className="text-sm text-muted-foreground">Valor</p>
        <p className="text-3xl font-semibold tracking-tight">{moneyBr(view.amountCents)}</p>
        {view.dueDate ? <p className="mt-1 text-sm text-muted-foreground">Vence em {dateBrPublic(view.dueDate)}</p> : null}
      </div>

      {view.status === "paga" ? (
        <p role="status" className="flex items-start gap-3 rounded-xl border border-success/40 bg-success/10 p-4 text-base font-medium">
          <CircleCheck className="mt-0.5 size-5 shrink-0" aria-hidden="true" />
          <span>Pagamento recebido. Obrigado!</span>
        </p>
      ) : null}
      {view.status === "expirada" ? <p role="status" className="rounded-xl border border-warning/40 bg-warning/10 p-4 text-sm">Esta cobrança venceu e o link de pagamento expirou. Peça um novo link para quem enviou a cobrança.</p> : null}
      {view.status === "cancelada" ? <p role="status" className="rounded-xl border border-border bg-muted p-4 text-sm">Esta cobrança foi cancelada. Se você ainda precisa pagar, peça um link novo para quem enviou.</p> : null}

      {open ? (
        <section className="space-y-4" aria-label="Como pagar">
          {open && !hasMeans ? <p className="text-sm text-muted-foreground">Os meios de pagamento ainda não estão prontos. Atualize a página em alguns instantes.</p> : null}
          {view.pixCopiaECola ? (
            <div className="space-y-3">
              <h2 className="text-sm font-semibold">Pagar com Pix</h2>
              <div className="flex justify-center rounded-md bg-muted/40 p-3"><PixQrCode value={view.pixCopiaECola} /></div>
              <CopyField label="Pix copia e cola" value={view.pixCopiaECola} copyName="Copiar Pix copia e cola" copiedMessage="Pix copia e cola copiado." notify={notify} rows={4} />
            </div>
          ) : null}
          {view.linhaDigitavel ? (
            <div className="space-y-3">
              <h2 className="text-sm font-semibold">Pagar com boleto</h2>
              <CopyField label="Linha digitável" value={view.linhaDigitavel} copyName="Copiar linha digitável" copiedMessage="Linha digitável copiada." notify={notify} rows={2} />
            </div>
          ) : null}
          {checkoutUrl ? (
            <div className="space-y-2">
              <h2 className="text-sm font-semibold">Pagar no cartão</h2>
              <a href={checkoutUrl} target="_blank" rel="noopener noreferrer" className={cn(buttonVariants({ size: "lg" }), "w-full justify-center")}>
                <CreditCard aria-hidden="true" />
                Pagar com cartão
              </a>
            </div>
          ) : null}
          {checkFailed ? <p role="status" className="text-xs text-muted-foreground">Não deu para conferir agora. Tente de novo em instantes.</p> : null}
          {notice ? <p role="status" className={cn("text-sm", notice.tone === "error" ? "text-danger" : "text-foreground")}>{notice.message}</p> : null}
          <Button type="button" variant="outline" className="w-full" disabled={checking} onClick={onConfirm}>
            {checking ? <Loader2 className="mr-2 size-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}
            Já paguei: conferir
          </Button>
        </section>
      ) : null}
    </article>
  );
}

export default ChargePublicPage;
