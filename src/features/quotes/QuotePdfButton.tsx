import { FileDown, Loader2 } from "lucide-react";
import { useRef, useState } from "react";

import { Button, type ButtonProps } from "@/components/ui/button";
import { RestrictedNote } from "@/features/access/Restricted";
import { useAccess } from "@/features/access/useAccess";
import { useTenant } from "@/hooks/useTenant";
import { cn } from "@/lib/utils";

import { loadQuotePdfData } from "./api";

export interface QuotePdfButtonProps {
  /** Id do orçamento (`sales_documents.id`). */
  documentId: string;
  /** Texto do botão; o nome acessível é sempre "Baixar PDF do orçamento". */
  label?: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
  className?: string;
}

type Feedback = { kind: "idle" } | { kind: "done"; message: string } | { kind: "error"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.trim() ? error.message : "tente de novo em instantes.";
}

/**
 * F2-G9 — botão "PDF" do orçamento para a tela de vendas (G5). Gera o PDF no navegador a partir de
 * GET /api/sales/documents/:id (cabeçalho da empresa, cliente, itens, totais em reais, validade,
 * condições e rodapé das configurações) e baixa o arquivo. Nada vai para o servidor; clique duplo
 * gera um arquivo só. Uso: `<QuotePdfButton documentId={doc.id} />`.
 */
export function QuotePdfButton({ documentId, label = "PDF", variant = "outline", size = "sm", className }: QuotePdfButtonProps) {
  const { tenant } = useTenant();
  const { can } = useAccess();
  const canSeeParty = can("customers") || can("suppliers");
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>({ kind: "idle" });
  const running = useRef(false);

  const generate = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFeedback({ kind: "idle" });
    try {
      const { document, company } = await loadQuotePdfData(documentId, {
        companyId: tenant.company.id,
        companyName: tenant.company.name,
        canSeeParty,
        ...(tenant.company.branding?.logoUrl ? { logoUrl: tenant.company.branding.logoUrl } : {}),
      });
      const { buildQuotePdf, downloadPdfBytes, quotePdfFileName } = await import("./quote-pdf");
      const bytes = await buildQuotePdf(document, company);
      downloadPdfBytes(bytes, quotePdfFileName(document, company));
      setFeedback({ kind: "done", message: `PDF do orçamento nº ${document.number} baixado.` });
    } catch (error) {
      setFeedback({ kind: "error", message: `Não foi possível gerar o PDF: ${errorMessage(error)}` });
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  return (
    <span className={cn("inline-flex flex-col items-start gap-1", className)}>
      <Button
        type="button"
        variant={variant}
        size={size}
        aria-label="Baixar PDF do orçamento"
        aria-busy={busy}
        disabled={busy}
        onClick={() => void generate()}
      >
        {busy ? <Loader2 className="animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <FileDown aria-hidden="true" />}
        {busy ? "Gerando PDF…" : label}
      </Button>
      {canSeeParty ? null : <RestrictedNote what="você não vê os clientes, então o PDF sai sem o nome do cliente" />}
      <span role="status" className="sr-only">{feedback.kind === "done" ? feedback.message : ""}</span>
      {feedback.kind === "error" ? <span role="alert" className="text-xs text-destructive">{feedback.message}</span> : null}
    </span>
  );
}
