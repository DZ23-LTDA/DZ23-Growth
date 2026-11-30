import { AlertTriangle, RefreshCw } from "lucide-react";
import { buildMailtoGeneral, buildWhatsappLink } from "@/config/company";

/**
 * Aviso único de contratação indisponível, usado na landing e no checkout.
 * Não mostra preço nenhum: sem a API, qualquer valor seria um palpite.
 */
export function BillingUnavailableNotice({
  onRetry,
  headingLevel = 2,
}: {
  onRetry: () => void;
  headingLevel?: 1 | 2;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  return (
    <div className="mx-auto flex max-w-xl flex-col items-center rounded-2xl border border-amber-300/60 bg-amber-50 p-6 text-center text-bolten-ink">
      <AlertTriangle aria-hidden="true" className="h-8 w-8 text-amber-600" />
      <Heading className="mt-4 text-xl font-semibold">Contratação online indisponível agora</Heading>
      <p role="status" className="mt-2 text-sm text-bolten-ink/70">
        Não conseguimos carregar os planos neste momento. Tente de novo em instantes ou fale com a nossa equipe.
      </p>
      <div className="mt-5 flex flex-wrap justify-center gap-3">
        <button
          type="button"
          onClick={onRetry}
          className="inline-flex items-center gap-2 rounded-full bg-bolten-ink px-5 py-2.5 text-sm font-semibold text-white transition hover:bg-bolten-ink/90"
        >
          <RefreshCw aria-hidden="true" className="h-4 w-4" />
          Tentar de novo
        </button>
        <a
          href={buildWhatsappLink("Olá, quero contratar o DZ23, mas a contratação online está indisponível.")}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center rounded-full border border-bolten-ink/20 px-5 py-2.5 text-sm font-semibold transition hover:bg-bolten-ink/5"
        >
          Falar pelo WhatsApp
        </a>
        <a
          href={buildMailtoGeneral("Contratação do DZ23")}
          className="inline-flex items-center rounded-full border border-bolten-ink/20 px-5 py-2.5 text-sm font-semibold transition hover:bg-bolten-ink/5"
        >
          Enviar e-mail
        </a>
      </div>
    </div>
  );
}
