import { AlertTriangle } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";

import { INVOICE_LIST_LIMIT } from "./invoice-view";

/**
 * F3-FIX12: a leitura resumida do financeiro para em 1.000 parcelas por tipo (a receber e a pagar), pela ordem de
 * vencimento. Quando a empresa tem mais que isso, os totais da tela cobrem só parte das contas: avisa em vez de
 * mostrar um número errado como se fosse o todo.
 */
export function InvoiceTruncatedNotice({ truncated }: { truncated: boolean }) {
  if (!truncated) return null;
  const limit = INVOICE_LIST_LIMIT.toLocaleString("pt-BR");
  return (
    <Alert role="status" data-testid="invoice-truncated-notice">
      <AlertTriangle className="h-4 w-4" />
      <AlertDescription>
        Mostrando só as primeiras {limit} contas a receber e {limit} a pagar (pela data de vencimento); os totais podem estar incompletos.
        Para os números completos, use a tela Financeiro.
      </AlertDescription>
    </Alert>
  );
}
