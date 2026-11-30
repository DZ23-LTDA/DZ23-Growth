import { Link } from "react-router";
import { XCircle, MessageSquare } from "lucide-react";
import { usePageTitle } from "@/hooks/usePageTitle";
import { Button } from "@/components/ui/button";
import { buildWhatsappLink } from "@/config/company";

export function CheckoutCancelPage() {
  usePageTitle("Checkout cancelado");
  return (
    <div className="mx-auto flex min-h-[60vh] max-w-xl flex-col items-center justify-center px-6 py-16 text-center">
      <XCircle className="h-14 w-14 text-muted-foreground" />
      <h1 className="mt-6 text-3xl font-black">Checkout cancelado</h1>
      <p className="mt-2 text-muted-foreground">
        Nenhuma cobrança foi feita. Você pode retomar quando quiser.
      </p>
      <div className="mt-8 flex flex-wrap justify-center gap-3">
        <Button asChild>
          <Link to="/#precos">Voltar aos planos</Link>
        </Button>
        <Button asChild variant="outline">
          <a href={buildWhatsappLink("Olá, tive dúvidas no checkout DZ23")} target="_blank" rel="noreferrer">
            <MessageSquare className="mr-2 h-4 w-4" /> Tirar dúvida
          </a>
        </Button>
      </div>
    </div>
  );
}
